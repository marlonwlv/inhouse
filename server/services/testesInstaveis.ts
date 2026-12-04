/**
 * Testes instáveis fora do escopo da tarefa não podem travar a entrega.
 *
 * Quando o gate "Testes" falha, pegamos os arquivos de teste que falharam e
 * reexecutamos CADA UM sozinho (processo próprio). Projetos com mocks globais
 * (ex.: `vi.mock("next/navigation")` num worker compartilhado) falham de forma
 * intermitente na suíte inteira — a lista muda a cada rodada — mas passam
 * isolados. Regra:
 *  - todos os que falharam passam isolados → aprovado com ressalva;
 *  - os que ainda falham isolados também falham na base (sem as mudanças da
 *    tarefa) E nenhum deles foi criado/alterado pela tarefa → aprovado com ressalva;
 *  - qualquer outra coisa (falha real, teste tocado pela tarefa que falha
 *    isolado, não deu para extrair os arquivos, runner desconhecido, tempo
 *    acabou) → continua reprovado, exatamente como antes (fallback seguro).
 *
 * Genérico para vitest e jest, com ou sem monorepo (turbo/npm workspaces).
 */
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { claudeEnv } from "../config.js";
import { matarFilho, spawnOpcoes, spawnPortatil } from "../platform.js";
import { tryGit } from "./proc.js";

/** Texto mostrado à pessoa quando o gate passa com ressalva (sem jargão). */
export const RESSALVA_INSTAVEIS =
  "⚠ Alguns testes de outras partes do app oscilam sozinhos (falham às vezes, mesmo sem mudança nenhuma). Os testes da sua tarefa passaram.";

/** Separa, no output de um gate com ressalva, o resumo da saída original da suíte. */
export const MARCA_SAIDA_ORIGINAL = "— Saída da rodada completa (para conferência) —";

// ---------------------------------------------------------------------------
// 1) Extração dos arquivos que falharam (função pura, testável)
// ---------------------------------------------------------------------------

// eslint-disable-next-line no-control-regex
const RE_ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
/** Prefixo do turbo: "web:test:unit: " / "@leapy/web:test: ". */
const RE_TURBO = /^((?:@[\w.-]+\/)?[\w.-]+):[\w:.-]*?:\s/;
/** Caminho de arquivo de teste (POSIX ou Windows, com [id]/(grupo) do Next). */
const RE_ARQ_TESTE =
  /((?:[A-Za-z]:[\\/])?[^\s"'<>|*?:]*?(?:\.(?:test|spec)\.[cm]?[jt]sx?|__tests__[\\/][^\s"'<>|*?:]+\.[cm]?[jt]sx?))(?=$|[\s:>)\]])/;

export interface FalhaExtraida {
  /** Caminho como o runner imprimiu (relativo ao pacote ou absoluto), com "/" . */
  arquivo: string;
  /** Pacote do monorepo (prefixo do turbo), quando houver. */
  pacote?: string;
}

/** Normaliza para "/" e tira "./" do começo (comparações e args do runner). */
export function normalizarCaminho(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** Linha sem cores e sem o prefixo do turbo (+ o pacote do prefixo). */
function limparLinha(linhaBruta: string): { t: string; pacote?: string } {
  let linha = linhaBruta.replace(RE_ANSI, "").replace(/\r$/, "");
  let pacote: string | undefined;
  const turbo = RE_TURBO.exec(linha);
  if (turbo && !/^[A-Za-z]$/.test(turbo[1]!)) {
    pacote = turbo[1];
    linha = linha.slice(turbo[0].length);
  }
  return { t: linha.trim(), ...(pacote ? { pacote } : {}) };
}

/** A linha anuncia um arquivo que falhou (mesmo que não dê para ler o caminho)? */
export function ehLinhaDeFalha(linhaBruta: string): boolean {
  const { t } = limparLinha(linhaBruta);
  // vitest/jest: "FAIL  src/a.test.ts > grupo > caso" / "FAIL web src/a.test.ts"
  // vitest (lista): "❯ src/a.test.ts (5 tests | 2 failed)"
  return /^FAIL\s+\S/.test(t) || (/^[❯›>]\s/.test(t) && /\bfailed\)/.test(t));
}

/** Uma linha de saída de teste → arquivo que falhou (ou null). */
export function falhaDaLinha(linhaBruta: string): FalhaExtraida | null {
  if (!ehLinhaDeFalha(linhaBruta)) return null;
  const { t, pacote } = limparLinha(linhaBruta);
  const m = RE_ARQ_TESTE.exec(t.replace(/^FAIL\s+/, "").replace(/^[❯›>]\s+/, ""));
  if (!m) return null;
  return { arquivo: normalizarCaminho(m[1]!), ...(pacote ? { pacote } : {}) };
}

/** Coletor incremental (o output pode ter milhares de linhas; guardamos só os arquivos). */
export class ColetorFalhas {
  private resto = "";
  private readonly vistos = new Map<string, FalhaExtraida>();
  /** Pacotes que o turbo listou como falhos ("Failed: web#test"). */
  readonly pacotesFalhos = new Set<string>();
  /**
   * Motivo de falha que não dá para atribuir a um arquivo de teste reexecutável
   * (ex.: "Unhandled Errors", cobertura abaixo do mínimo, FAIL com caminho que
   * não sabemos ler). Com isso marcado, nada é liberado.
   */
  erroSolto: string | null = null;
  private static readonly MAX = 500;

  add(chunk: string): void {
    const texto = this.resto + chunk;
    const linhas = texto.split("\n");
    this.resto = linhas.pop() ?? "";
    for (const l of linhas) this.linha(l);
  }

  fim(): void {
    if (this.resto) this.linha(this.resto);
    this.resto = "";
  }

  private linha(l: string): void {
    const limpa = l.replace(RE_ANSI, "");
    if (!this.erroSolto) {
      if (/Unhandled (Errors?|Rejection)/i.test(limpa)) this.erroSolto = "houve erro fora de um arquivo de teste (Unhandled Errors)";
      else if (/coverage.*(threshold|does not meet)|(threshold|limite).*coverage/i.test(limpa)) this.erroSolto = "a cobertura de testes ficou abaixo do mínimo";
      else if (/\bobsolete\b/i.test(limpa) && /snapshot/i.test(limpa)) this.erroSolto = "há snapshots obsoletos";
    }
    if (/Failed:/.test(limpa)) {
      for (const m of limpa.matchAll(/((?:@[\w.-]+\/)?[\w.-]+)#[\w:.-]+/g)) this.pacotesFalhos.add(m[1]!);
    }
    const f = falhaDaLinha(l);
    if (!f) {
      if (!this.erroSolto && ehLinhaDeFalha(l)) this.erroSolto = `não consegui ler qual arquivo falhou em: "${limpa.trim().slice(0, 120)}"`;
      return;
    }
    if (this.vistos.size >= ColetorFalhas.MAX) return;
    const chave = `${f.pacote ?? ""}::${f.arquivo}`;
    if (!this.vistos.has(chave)) this.vistos.set(chave, f);
  }

  falhas(): FalhaExtraida[] {
    return [...this.vistos.values()];
  }
}

/** Atalho para testes: extrai de um texto inteiro. */
export function extrairFalhas(texto: string): FalhaExtraida[] {
  const c = new ColetorFalhas();
  c.add(texto);
  c.fim();
  return c.falhas();
}

// ---------------------------------------------------------------------------
// 2) Onde e com que runner rodar cada arquivo
// ---------------------------------------------------------------------------

type Runner = "vitest" | "jest";

export interface AlvoTeste {
  /** Diretório do pacote onde o runner roda (raiz do worktree ou um workspace). */
  dirPacote: string;
  /** Caminho do arquivo relativo ao worktree, com "/" (para comparar com o git). */
  relWorktree: string;
  /** Caminho do arquivo relativo ao pacote, com "/" (argumento do runner). */
  relPacote: string;
  runner: Runner;
  /** Script JS do runner (rodado com `node`, igual em Windows e POSIX). */
  binJs: string;
  /** Argumentos extras copiados do script do projeto (ex.: --config). */
  extras: string[];
}

const IGNORAR = new Set(["node_modules", ".git", "dist", "build", ".next", ".turbo", "coverage", "out"]);

/** Diretórios com package.json até 3 níveis (pacotes de monorepo). */
export function listarPacotes(raiz: string): string[] {
  const achados: string[] = [];
  const andar = (dir: string, nivel: number) => {
    if (nivel > 3) return;
    let itens: string[] = [];
    try {
      itens = readdirSync(dir);
    } catch {
      return;
    }
    for (const nome of itens) {
      if (IGNORAR.has(nome) || nome.startsWith(".")) continue;
      const p = join(dir, nome);
      try {
        if (!statSync(p).isDirectory()) continue;
      } catch {
        continue;
      }
      if (existsSync(join(p, "package.json"))) achados.push(p);
      andar(p, nivel + 1);
    }
  };
  andar(raiz, 1);
  return achados;
}

function lerPkg(dir: string): { name?: string; scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> } {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  } catch {
    return {};
  }
}

/** Sobe de `dir` até `raiz` procurando node_modules/<pkg>; devolve o JS do bin. */
export function acharBinJs(dir: string, raiz: string, pkg: Runner): string | null {
  let atual = resolve(dir);
  const fim = resolve(raiz);
  for (;;) {
    const pj = join(atual, "node_modules", pkg, "package.json");
    if (existsSync(pj)) {
      try {
        const meta = JSON.parse(readFileSync(pj, "utf8")) as { bin?: string | Record<string, string> };
        const bin = typeof meta.bin === "string" ? meta.bin : meta.bin?.[pkg];
        if (bin) {
          const js = join(dirname(pj), bin);
          if (existsSync(js)) return js;
        }
      } catch {
        // package.json do runner ilegível: tenta mais acima
      }
    }
    if (atual === fim || dirname(atual) === atual) return null;
    atual = dirname(atual);
  }
}

/** Runner do pacote: o que aparece nos scripts/dependências (vitest tem prioridade). */
export function runnerDoPacote(dir: string): { runner: Runner; extras: string[] } | null {
  const pkg = lerPkg(dir);
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const scripts = pkg.scripts ?? {};
  const ordem = ["test:unit", "test", "unit", "test:ci"];
  const script = ordem.map((k) => scripts[k]).find((s) => s && /\b(vitest|jest)\b/.test(s)) ??
    Object.values(scripts).find((s) => /\b(vitest|jest)\b/.test(s));
  let runner: Runner | null = null;
  if (script) runner = /\bvitest\b/.test(script) ? "vitest" : "jest";
  else if (deps["vitest"]) runner = "vitest";
  else if (deps["jest"]) runner = "jest";
  if (!runner) return null;
  // Só a config é copiada do script (o resto — filtros, watch, coverage — atrapalharia).
  const extras: string[] = [];
  const cfg = script ? /(?:--config[ =]|-c\s+)(\S+)/.exec(script) : null;
  if (cfg) extras.push("--config", cfg[1]!.replace(/^["']|["']$/g, ""));
  return { runner, extras };
}

/** Resolve onde rodar um arquivo que falhou. null = não sei → fallback (bloqueia). */
export function resolverAlvo(worktree: string, falha: FalhaExtraida, pacotes: string[]): AlvoTeste | null {
  const raiz = resolve(worktree);
  const nativo = falha.arquivo.split("/").join(sep);
  let dirPacote: string | null = null;
  let abs: string | null = null;

  if (isAbsolute(nativo) || /^[A-Za-z]:[\\/]/.test(falha.arquivo)) {
    abs = resolve(nativo);
    if (abs !== raiz && !abs.startsWith(raiz.endsWith(sep) ? raiz : raiz + sep)) return null;
    let d = dirname(abs);
    while (d.startsWith(raiz)) {
      if (existsSync(join(d, "package.json"))) {
        dirPacote = d;
        break;
      }
      if (d === raiz) break;
      d = dirname(d);
    }
  } else {
    const porNome = falha.pacote ? pacotes.find((p) => lerPkg(p).name === falha.pacote) : undefined;
    const candidatos = [...(porNome ? [porNome] : []), raiz, ...pacotes];
    dirPacote = candidatos.find((d) => existsSync(join(d, nativo))) ?? null;
    if (dirPacote) abs = join(dirPacote, nativo);
  }
  if (!dirPacote || !abs || !existsSync(abs)) return null;

  const r = runnerDoPacote(dirPacote) ?? (dirPacote !== raiz ? runnerDoPacote(raiz) : null);
  if (!r) return null;
  const binJs = acharBinJs(dirPacote, raiz, r.runner);
  if (!binJs) return null;
  return {
    dirPacote,
    relWorktree: normalizarCaminho(relative(raiz, abs)),
    relPacote: normalizarCaminho(relative(dirPacote, abs)),
    runner: r.runner,
    binJs,
    extras: r.extras,
  };
}

/** Argumentos para rodar SÓ um arquivo, num processo próprio. */
export function argsIsolado(alvo: Pick<AlvoTeste, "runner" | "relPacote" | "extras">): string[] {
  return alvo.runner === "vitest"
    ? ["run", ...alvo.extras, alvo.relPacote]
    : ["--ci", "--runTestsByPath", ...alvo.extras, alvo.relPacote];
}

// ---------------------------------------------------------------------------
// 3) Execução
// ---------------------------------------------------------------------------

/** "erro" = não terminou normalmente (estourou o tempo, não abriu, cancelado). */
export type ResultadoIsolado = "passou" | "falhou" | "erro";

export interface Executor {
  /** Roda node <binJs> args em cwd. */
  (binJs: string, args: string[], cwd: string, timeoutMs: number): Promise<ResultadoIsolado>;
}

export const executorReal: Executor = (binJs, args, cwd, timeoutMs) =>
  new Promise((done) => {
    const child = spawnPortatil("node", [binJs, ...args], {
      ...spawnOpcoes(),
      cwd,
      env: { ...claudeEnv(), CI: "1" },
      stdio: ["ignore", "ignore", "ignore"],
    });
    let estourou = false;
    const timer = setTimeout(() => {
      estourou = true;
      matarFilho(child, "SIGKILL", true);
    }, timeoutMs);
    const fim = (r: ResultadoIsolado) => {
      clearTimeout(timer);
      done(r);
    };
    child.on("error", () => fim("erro"));
    child.on("close", (code) => fim(estourou || code === null ? "erro" : code === 0 ? "passou" : "falhou"));
  });

async function emParalelo<T, R>(itens: T[], limite: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(itens.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limite, itens.length) }, async () => {
      while (i < itens.length) {
        const k = i++;
        out[k] = await fn(itens[k]!);
      }
    }),
  );
  return out;
}

function linhas(saida: string | null): string[] {
  return (saida ?? "").split("\n").map((l) => l.trim()).filter(Boolean).map(normalizarCaminho);
}

/**
 * Arquivos que a tarefa criou/alterou, relativos ao worktree (`--relative`: vale
 * também para projeto numa subpasta do repositório): commits desde a base, o
 * que mudou sem commit e os arquivos novos ainda não versionados.
 */
export async function arquivosTocados(worktree: string, base: string): Promise<Set<string> | null> {
  const mudados = await tryGit(worktree, "diff", "--name-only", "--relative", "HEAD");
  const novos = await tryGit(worktree, "ls-files", "--others", "--exclude-standard");
  if (mudados === null || novos === null) return null;
  const set = new Set([...linhas(mudados), ...linhas(novos)]);
  const diff = await tryGit(worktree, "diff", "--name-only", "--relative", `${base}...HEAD`);
  if (diff === null) return null;
  for (const l of linhas(diff)) set.add(l);
  return set;
}

/** Arquivos que mudam como TODOS os testes rodam (config, setup, mocks globais). */
const RE_INFRA_TESTE =
  /(^|\/)((vitest|vite|jest)\.(config|setup|workspace)[^/]*|setupTests\.[^/]+|[^/]*test[-.]setup[^/]*|jest\.setup[^/]*|__mocks__\/.*)$/i;

export function ehInfraDeTeste(arquivo: string): boolean {
  return RE_INFRA_TESTE.test(arquivo);
}

/** Commit-base da tarefa (merge-base com o branch principal). */
export async function acharBase(worktree: string, baseBranch?: string): Promise<string | null> {
  const refs = [
    ...(baseBranch ? [`origin/${baseBranch}`, baseBranch] : []),
    "origin/HEAD",
    "origin/main",
    "origin/master",
  ];
  for (const ref of refs) {
    const mb = await tryGit(worktree, "merge-base", "HEAD", ref);
    if (mb) return mb;
  }
  return null;
}

export interface Reconferencia {
  aprovado: boolean;
  /** Arquivos que passaram ao rodar sozinhos (oscilaram). */
  instaveis: string[];
  /** Arquivos que falham sozinhos mas também falham sem as mudanças da tarefa. */
  jaQuebrados: string[];
  /** Por que não deu para aprovar (para o log / fallback). */
  motivo?: string;
  /** Linha legível para o output do gate. */
  detalhe: string;
}

export interface OpcoesReconferir {
  worktree: string;
  coletor: ColetorFalhas;
  baseBranch?: string;
  /** Tempo total para a reconferência inteira. */
  orcamentoMs: number;
  executor?: Executor;
  /** Avisos de progresso (transcript). */
  aviso?: (texto: string) => void;
  /** A tarefa foi cancelada: para de abrir processos. */
  cancelado?: () => boolean;
  /** Base pronta para comparar (testes); omitido = cria um worktree temporário. */
  prepararBase?: (worktree: string, base: string, pacotesDirs: string[]) => Promise<{ dir: string; limpar: () => Promise<void> } | null>;
}

export const MAX_ARQUIVOS_ISOLADOS = 60;
export const MAX_ARQUIVOS_BASE = 15;
const TIMEOUT_POR_ARQUIVO_MS = 4 * 60_000;

function nao(motivo: string): Reconferencia {
  return { aprovado: false, instaveis: [], jaQuebrados: [], motivo, detalhe: "" };
}

/**
 * Reconfere uma falha do gate de testes. Nunca lança: qualquer imprevisto vira
 * `aprovado: false` (o gate segue reprovado como antes).
 */
export async function reconferirFalhas(o: OpcoesReconferir): Promise<Reconferencia> {
  try {
    return await reconferirInterno(o);
  } catch (err) {
    return nao(`erro inesperado na reconferência: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function reconferirInterno(o: OpcoesReconferir): Promise<Reconferencia> {
  const exec = o.executor ?? executorReal;
  const prazo = Date.now() + o.orcamentoMs;
  const restante = () => prazo - Date.now();
  const parar = () => restante() <= 0 || (o.cancelado?.() ?? false);
  const falhas = o.coletor.falhas();

  if (falhas.length === 0) return nao("não deu para identificar quais arquivos de teste falharam");
  if (o.coletor.erroSolto) return nao(o.coletor.erroSolto);
  const pacotesComFalha = new Set(falhas.map((f) => f.pacote).filter(Boolean));
  for (const p of o.coletor.pacotesFalhos) {
    if (!pacotesComFalha.has(p)) return nao(`o pacote ${p} falhou sem apontar arquivo de teste`);
  }
  if (falhas.length > MAX_ARQUIVOS_ISOLADOS) return nao(`falharam ${falhas.length} arquivos (acima do limite de ${MAX_ARQUIVOS_ISOLADOS})`);

  const raiz = resolve(o.worktree);
  const pacotes = listarPacotes(o.worktree);
  const alvos: AlvoTeste[] = [];
  for (const f of falhas) {
    const a = resolverAlvo(o.worktree, f, pacotes);
    if (!a) return nao(`não sei rodar sozinho o arquivo ${f.arquivo}`);
    if (!alvos.some((x) => x.relWorktree === a.relWorktree)) alvos.push(a);
  }

  // Sem saber o que a tarefa mudou, não dá para afirmar que a falha não é dela.
  const base = await acharBase(o.worktree, o.baseBranch);
  if (!base) return nao("não achei a versão original do projeto para comparar");
  const tocados = await arquivosTocados(o.worktree, base);
  if (!tocados) return nao("não consegui listar o que a tarefa mudou");
  // Mudou config/setup/mocks globais dos testes: a oscilação pode ser culpa dela.
  const infra = [...tocados].find(ehInfraDeTeste);
  if (infra) return nao(`a tarefa mexeu na configuração dos testes (${infra})`);

  o.aviso?.(
    `Alguns testes falharam (${alvos.length} ${alvos.length === 1 ? "arquivo" : "arquivos"}). Conferindo cada um sozinho para ver se é da sua tarefa ou se é teste que oscila…`,
  );

  const paralelo = Math.max(1, Math.min(3, Math.floor(cpus().length / 2)));
  const rodar = async (a: AlvoTeste, dirPacote: string): Promise<ResultadoIsolado> => {
    const t = Math.min(TIMEOUT_POR_ARQUIVO_MS, restante());
    if (t <= 0 || parar()) return "erro";
    return exec(a.binJs, argsIsolado(a), dirPacote, t);
  };

  // Sozinho; se não passar, mais uma chance (oscilação também acontece isolado).
  const isolados = await emParalelo(alvos, paralelo, async (a) => {
    const r = await rodar(a, a.dirPacote);
    return r === "passou" ? r : rodar(a, a.dirPacote);
  });
  if (o.cancelado?.()) return nao("a tarefa foi cancelada");
  if (restante() <= 0) return nao("o tempo da reconferência acabou");

  const instaveis = alvos.filter((_, i) => isolados[i] === "passou").map((a) => a.relWorktree);
  const quebrados = alvos.filter((_, i) => isolados[i] !== "passou");
  if (quebrados.length === 0) {
    return { aprovado: true, instaveis, jaQuebrados: [], detalhe: textoDetalhe(instaveis, []) };
  }

  // Falham sozinhos: só passa se NENHUM foi tocado pela tarefa e TODOS falham na base.
  const travou = quebrados.find((a) => isolados[alvos.indexOf(a)] === "erro");
  if (travou) return nao(`o teste ${travou.relWorktree} não terminou rodando sozinho`);
  const tocado = quebrados.find((a) => tocados.has(a.relWorktree));
  if (tocado) return nao(`o teste ${tocado.relWorktree} foi mexido pela tarefa e falha sozinho`);
  if (quebrados.length > MAX_ARQUIVOS_BASE) return nao(`${quebrados.length} arquivos falham sozinhos (acima do limite de ${MAX_ARQUIVOS_BASE})`);
  // A base reaproveita os node_modules da tarefa, e os links de workspace neles
  // apontam para os pacotes DA TAREFA: se ela mexeu em outro pacote, a "base"
  // rodaria com esse código novo e a comparação mentiria.
  const dirsPacote = [...new Set(quebrados.map((a) => normalizarCaminho(relative(raiz, a.dirPacote))))];
  const outrosPacotes = pacotes
    .map((p) => normalizarCaminho(relative(raiz, p)))
    .filter((p) => !dirsPacote.includes(p));
  const emOutro = [...tocados].find((f) => outrosPacotes.some((p) => f.startsWith(`${p}/`)));
  if (emOutro) return nao(`a tarefa mexeu em outro pacote do projeto (${emOutro}); comparar com a versão original não seria confiável`);

  o.aviso?.("Alguns testes falham mesmo sozinhos — conferindo se já falhavam antes da sua tarefa…");
  const preparar = o.prepararBase ?? prepararBaseReal;
  const pronta = await preparar(o.worktree, base, dirsPacote);
  if (!pronta) return nao("não consegui montar a versão original do projeto para comparar");
  try {
    for (const a of quebrados) {
      const dirNaBase = join(pronta.dir, relative(raiz, a.dirPacote));
      if (!existsSync(join(dirNaBase, a.relPacote.split("/").join(sep)))) {
        return nao(`o teste ${a.relWorktree} não existe na versão original`);
      }
      // "Já quebrado" exige falha de verdade (não tempo/erro de execução) nas duas vezes.
      for (let tentativa = 0; tentativa < 2; tentativa++) {
        const r = await rodar(a, dirNaBase);
        if (o.cancelado?.()) return nao("a tarefa foi cancelada");
        if (r === "erro") return nao(`o teste ${a.relWorktree} não terminou na versão original`);
        if (r === "passou") return nao(`o teste ${a.relWorktree} passa sem as mudanças da tarefa e falha com elas`);
      }
    }
  } finally {
    await pronta.limpar();
  }
  const jaQuebrados = quebrados.map((a) => a.relWorktree);
  return { aprovado: true, instaveis, jaQuebrados, detalhe: textoDetalhe(instaveis, jaQuebrados) };
}

function textoDetalhe(instaveis: string[], jaQuebrados: string[]): string {
  const partes: string[] = [];
  if (instaveis.length) partes.push(`Falharam na rodada completa mas passaram sozinhos (oscilam): ${instaveis.join(", ")}.`);
  if (jaQuebrados.length) partes.push(`Já falhavam antes desta tarefa (não foram mexidos por ela): ${jaQuebrados.join(", ")}.`);
  return partes.join(" ");
}

/**
 * Worktree temporário na base, reaproveitando os node_modules do worktree da
 * tarefa (symlink; no Windows, junction — não exige administrador).
 */
async function prepararBaseReal(
  worktree: string,
  base: string,
  pacotesDirs: string[],
): Promise<{ dir: string; limpar: () => Promise<void> } | null> {
  const pai = mkdtempSync(join(tmpdir(), "inhouse-base-"));
  const dir = join(pai, "base");
  const ok = await tryGit(worktree, "worktree", "add", "--detach", dir, base);
  const links: string[] = [];
  const limpar = async () => {
    // Desfaz os links ANTES de apagar: remoção recursiva atravessando uma
    // junction no Windows apagaria os node_modules de verdade da tarefa.
    for (const l of links) {
      try {
        unlinkSync(l);
      } catch {
        try {
          rmdirSync(l);
        } catch {
          // segue: sem o link, o remove abaixo não alcança a origem
        }
      }
    }
    await tryGit(worktree, "worktree", "remove", "--force", dir);
    try {
      rmSync(pai, { recursive: true, force: true });
    } catch {
      // temporário: o SO limpa depois
    }
    await tryGit(worktree, "worktree", "prune");
  };
  if (ok === null) {
    await limpar();
    return null;
  }
  try {
    for (const rel of ["", ...pacotesDirs]) {
      const origem = join(worktree, rel, "node_modules");
      const destino = join(dir, rel, "node_modules");
      if (existsSync(origem) && !existsSync(destino) && existsSync(dirname(destino))) {
        symlinkSync(origem, destino, process.platform === "win32" ? "junction" : "dir");
        links.push(destino);
      }
      // .env* não vão para o git: sem eles a base falharia por ambiente, não por código.
      const dirTarefa = join(worktree, rel);
      if (existsSync(dirname(destino))) {
        for (const nome of readdirSync(dirTarefa)) {
          if (/^\.env/.test(nome) && !existsSync(join(dir, rel, nome)) && statSync(join(dirTarefa, nome)).isFile()) {
            copyFileSync(join(dirTarefa, nome), join(dir, rel, nome));
          }
        }
      }
    }
  } catch {
    await limpar();
    return null;
  }
  return { dir, limpar };
}
