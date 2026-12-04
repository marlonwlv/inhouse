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
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { claudeEnv } from "../config.js";
import { matarFilho, spawnOpcoes, spawnPortatil } from "../platform.js";
import { tryGit } from "./proc.js";

/** Texto mostrado à pessoa quando o gate passa com ressalva (sem jargão). */
export const RESSALVA_INSTAVEIS =
  "⚠ Alguns testes de outras partes do app oscilam sozinhos (falham às vezes, mesmo sem mudança nenhuma). Os testes da sua tarefa passaram.";

/** Passou com ressalva porque a mesma falha já existe na versão principal do projeto. */
export const RESSALVA_JA_FALHAVA =
  "⚠ Alguns testes do projeto já falhavam na versão principal, do mesmo jeito, antes desta tarefa. A tarefa não mexeu neles.";

/** Mensagem da tarefa parada quando os testes são instáveis e a principal também falha. */
export const MSG_FALHA_INSTAVEL_NA_PRINCIPAL =
  "Alguns testes de outras partes do app falharam, mas eles são instáveis: a cada rodada falha um grupo diferente, e a versão principal do projeto (sem a sua tarefa) também tem testes falhando. " +
  "Os testes que a sua tarefa mexeu não estão entre os que falharam. Você pode clicar em \"Seguir mesmo assim\" (fica anotado na entrega para o time) ou pedir para o time consertar esses testes antes.";

/** Passou porque a pessoa escolheu seguir com a falha que já existe na versão principal. */
export const RESSALVA_ACEITA =
  "⚠ Você escolheu seguir mesmo assim: estes testes também falham na versão principal do projeto, sem a sua tarefa. Vale avisar o time para consertá-los.";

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

/**
 * Prefixo do `pnpm -r` (2+ pacotes no workspace): "apps/web test: " /
 * "packages/core test:unit: " — a pasta do pacote, relativa à raiz, e o script.
 * Exige "/" na pasta (ou "."), para não confundir com texto comum ("Error test: ").
 */
const RE_PNPM = /^(\.|[\w@.-]+(?:\/[\w@.-]+)+) ([\w:.-]+): /;

/** Linha sem cores e sem o prefixo do turbo/pnpm (+ o pacote do prefixo). */
function limparLinha(linhaBruta: string): { t: string; pacote?: string } {
  let linha = linhaBruta.replace(RE_ANSI, "").replace(/\r$/, "");
  let pacote: string | undefined;
  const pnpm = RE_PNPM.exec(linha);
  const turbo = pnpm ? null : RE_TURBO.exec(linha);
  if (pnpm) {
    pacote = pnpm[1];
    linha = linha.slice(pnpm[0].length);
  } else if (turbo && !/^[A-Za-z]$/.test(turbo[1]!)) {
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

/**
 * Linha de erro relevante → forma comparável entre a tarefa e a versão principal:
 * sem cores, sem prefixo do turbo e com a pasta do projeto trocada por <raiz>.
 * Só posição no arquivo (":12:3", "(3:4)") e tempos ("35ms") viram # — os outros números
 * ficam ("expected 5 to be 6" ≠ "expected 1 to be 2"). Linhas de pilha
 * ("at …", "❯ …") ficam de fora: mudam de posição com qualquer edição.
 */
export function assinaturaDaLinha(linhaBruta: string, raizes: string[] = []): string | null {
  let { t } = limparLinha(linhaBruta);
  if (!t || /^(at\s|[❯›>]\s|\d+\s*\|)/.test(t)) return null;
  if (!/([A-Za-z]*Error\b|\berror TS\d+|\bCannot (find|read)|\b[Ff]ailed to\b|\bENOENT\b|\bEADDRINUSE\b|\bECONNREFUSED\b|is not (defined|a function)|\bUnhandled\b|Exception\b|\bexpected\b)/.test(t)) return null;
  t = t.replace(/\\/g, "/");
  for (const r of raizes) if (r) t = t.split(r).join("<raiz>");
  return t
    .replace(/\b\d+:\d+\b/g, "#:#")
    .replace(/:\d+\b/g, ":#")
    .replace(/\b\d+(\.\d+)?\s?m?s\b/g, "#ms")
    .replace(/\s+/g, " ")
    .slice(0, 240);
}

/** Coletor incremental (o output pode ter milhares de linhas; guardamos só os arquivos). */
export class ColetorFalhas {
  private resto = "";
  /** Pasta do projeto em formas comparáveis ("/"), para relativizar caminhos. */
  private readonly raizes: string[];
  /** Linhas de erro normalizadas (ver assinaturaDaLinha), para comparar com a base. */
  readonly assinaturas = new Set<string>();
  /** Bateu no teto de assinaturas: a comparação fina não é confiável. */
  assinaturasCheias = false;
  private static readonly MAX_ASSINATURAS = 300;

  /** `raizes`: a pasta onde a suíte roda (e, na base, também a da tarefa, de onde vêm os node_modules). */
  constructor(...raizes: (string | undefined)[]) {
    const formas = new Set<string>();
    for (const raiz of raizes) {
      if (!raiz) continue;
      const add = (r: string) => {
        const n = r.replace(/\\/g, "/").replace(/\/+$/, "");
        if (n) formas.add(n);
      };
      add(raiz);
      add(resolve(raiz));
      try {
        add(realpathSync(raiz));
      } catch {
        // pasta sumiu: fica só a forma resolvida
      }
    }
    // Maior primeiro: "/private/var/x" antes de "/var/x" (macOS).
    this.raizes = [...formas].sort((a, b) => b.length - a.length);
  }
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
  /**
   * Erros não tratados (vitest). Só são reconferíveis quando TODOS vêm com
   * "This error originated in "<arquivo>" test file": aí o arquivo de origem
   * entra na lista e é rodado sozinho como os outros (vitest também reprova a
   * rodada isolada se o erro se repetir). Algum sem origem → erroSolto.
   */
  private unhandled = { visto: false, avisados: 0, blocos: 0, origens: 0 };

  add(chunk: string): void {
    const texto = this.resto + chunk;
    const linhas = texto.split("\n");
    this.resto = linhas.pop() ?? "";
    for (const l of linhas) this.linha(l);
  }

  fim(): void {
    if (this.resto) this.linha(this.resto);
    this.resto = "";
    const u = this.unhandled;
    if (!this.erroSolto && u.visto && u.origens < Math.max(1, u.avisados, u.blocos)) {
      this.erroSolto = "houve erro fora de um arquivo de teste (Unhandled Errors)";
    }
  }

  private linha(l: string): void {
    const limpa = l.replace(RE_ANSI, "");
    const sig = assinaturaDaLinha(l, this.raizes);
    if (sig) {
      if (this.assinaturas.size < ColetorFalhas.MAX_ASSINATURAS) this.assinaturas.add(sig);
      else if (!this.assinaturas.has(sig)) this.assinaturasCheias = true;
    }
    const u = this.unhandled;
    if (/Unhandled (Errors?|Rejection)|Uncaught Exception/i.test(limpa)) {
      u.visto = true;
      // Um cabeçalho "⎯⎯ Unhandled Rejection ⎯⎯" / "⎯⎯ Uncaught Exception ⎯⎯" por erro.
      if (/⎯\s*(Unhandled (Rejection|Error)|Uncaught Exception)\s*⎯/i.test(limpa)) u.blocos++;
    }
    const caught = /caught (\d+) unhandled errors?/i.exec(limpa);
    if (caught) u.avisados = Math.max(u.avisados, Number(caught[1]));
    const origem = /This error originated in "([^"]+)" test file/.exec(limpa);
    if (origem) {
      u.origens++;
      const { pacote } = limparLinha(l);
      const m = RE_ARQ_TESTE.exec(origem[1]!);
      if (!m || m[1] !== origem[1]) {
        if (!this.erroSolto) this.erroSolto = `não consegui ler o arquivo de origem de um erro não tratado: "${origem[1]!.slice(0, 120)}"`;
      } else if (this.vistos.size < ColetorFalhas.MAX) {
        const f: FalhaExtraida = { arquivo: normalizarCaminho(m[1]!), ...(pacote ? { pacote } : {}) };
        const chave = `${f.pacote ?? ""}::${f.arquivo}`;
        if (!this.vistos.has(chave)) this.vistos.set(chave, f);
      }
      return;
    }
    if (!this.erroSolto) {
      if (/coverage.*(threshold|does not meet)|(threshold|limite).*coverage/i.test(limpa)) this.erroSolto = "a cobertura de testes ficou abaixo do mínimo";
      else if (/\bobsolete\b/i.test(limpa) && /snapshot/i.test(limpa)) this.erroSolto = "há snapshots obsoletos";
    }
    if (/Failed:/.test(limpa)) {
      for (const m of limpa.matchAll(/((?:@[\w.-]+\/)?[\w.-]+)#[\w:.-]+/g)) this.pacotesFalhos.add(m[1]!);
    }
    // pnpm -r: "apps/web test: Failed" fecha o script do pacote que falhou.
    const pnpm = RE_PNPM.exec(limpa.replace(/\r$/, ""));
    if (pnpm && /^Failed\s*$/.test(limpa.replace(/\r$/, "").slice(pnpm[0].length))) this.pacotesFalhos.add(pnpm[1]!);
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

  /** Chaves comparáveis ("pacote::arquivo"), com caminho absoluto relativizado à pasta do projeto. */
  chaves(): string[] {
    return this.falhas().map((f) => {
      let arq = f.arquivo;
      for (const r of this.raizes) {
        if (arq.startsWith(`${r}/`)) {
          arq = arq.slice(r.length + 1);
          break;
        }
      }
      return `${f.pacote ?? ""}::${arq}`;
    });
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
    // turbo identifica o pacote pelo nome; pnpm -r, pela pasta relativa à raiz.
    const porNome = falha.pacote
      ? pacotes.find((p) => lerPkg(p).name === falha.pacote || normalizarCaminho(relative(raiz, p)) === falha.pacote)
      : undefined;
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
  /**
   * A recusa é conclusiva (a tarefa mexeu na config dos testes, num teste que
   * falha, ou o teste passa sem ela): não adianta comparar a suíte inteira.
   */
  definitivo?: boolean;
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
  /** Base pronta para comparar (testes); omitido = cria um worktree temporário. `dir` = a pasta do projeto na base. */
  prepararBase?: (worktree: string, base: string, pacotesDirs: string[]) => Promise<{ dir: string; limpar: () => Promise<void> } | null>;
}

export const MAX_ARQUIVOS_ISOLADOS = 60;
export const MAX_ARQUIVOS_BASE = 15;
const TIMEOUT_POR_ARQUIVO_MS = 4 * 60_000;

function nao(motivo: string, definitivo = false): Reconferencia {
  return { aprovado: false, instaveis: [], jaQuebrados: [], motivo, detalhe: "", ...(definitivo ? { definitivo } : {}) };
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
  if (infra) return nao(`a tarefa mexeu na configuração dos testes (${infra})`, true);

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
  if (o.cancelado?.()) return nao("a tarefa foi cancelada", true);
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
  if (tocado) return nao(`o teste ${tocado.relWorktree} foi mexido pela tarefa e falha sozinho`, true);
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
        if (o.cancelado?.()) return nao("a tarefa foi cancelada", true);
        if (r === "erro") return nao(`o teste ${a.relWorktree} não terminou na versão original`);
        if (r === "passou") return nao(`o teste ${a.relWorktree} passa sem as mudanças da tarefa e falha com elas`, true);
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

/** Link de diretório (no Windows, junction — não exige administrador). */
function linkarDir(origem: string, destino: string): void {
  symlinkSync(origem, destino, process.platform === "win32" ? "junction" : "dir");
}

/**
 * node_modules da base montado com links para o da tarefa — exceto os links de
 * workspace (pacotes do próprio monorepo), que passam a apontar para o pacote
 * equivalente NA BASE. Sem isso, "@app/ui" na base rodaria o código da tarefa
 * e a comparação mentiria. Devolve os links criados (para desfazer antes de apagar).
 */
export function espelharNodeModules(origem: string, destino: string, raizTarefa: string, raizBase: string): string[] {
  const links: string[] = [];
  const raizReal = realpathSync(raizTarefa);
  const dentroDaTarefaForaDeNodeModules = (alvo: string): string | null => {
    const rel = relative(raizReal, alvo);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
    if (rel.split(sep).includes("node_modules")) return null;
    return rel;
  };
  const espelharNivel = (de: string, para: string, nivel: number) => {
    mkdirSync(para, { recursive: true });
    for (const nome of readdirSync(de)) {
      const o = join(de, nome);
      const d = join(para, nome);
      if (existsSync(d)) continue;
      let st;
      try {
        st = lstatSync(o);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        let alvo: string;
        try {
          alvo = realpathSync(o);
        } catch {
          continue; // link quebrado na tarefa: a base também fica sem
        }
        const ws = dentroDaTarefaForaDeNodeModules(alvo);
        if (ws !== null) {
          // Pacote do workspace: usa o da base (se não existe lá, a tarefa o criou).
          const naBase = join(raizBase, ws);
          if (existsSync(naBase)) {
            linkarDir(naBase, d);
            links.push(d);
          }
          continue;
        }
        if (statSync(alvo).isDirectory()) linkarDir(alvo, d);
        else copyFileSync(alvo, d);
        links.push(d);
      } else if (st.isDirectory()) {
        if (nivel === 0 && nome.startsWith("@")) {
          espelharNivel(o, d, 1); // escopo (@org/…): um nível a mais
        } else {
          linkarDir(o, d);
          links.push(d);
        }
      } else if (st.isFile()) {
        copyFileSync(o, d);
      }
    }
  };
  espelharNivel(origem, destino, 0);
  return links;
}

/**
 * Worktree temporário na base, reaproveitando os node_modules do worktree da
 * tarefa (links; no Windows, junction — não exige administrador). Os links de
 * workspace são refeitos para os pacotes da própria base.
 */
async function prepararBaseReal(
  worktreeArg: string,
  base: string,
  pacotesDirs: string[],
): Promise<{ dir: string; limpar: () => Promise<void> } | null> {
  const worktree = resolve(worktreeArg);
  const pai = mkdtempSync(join(tmpdir(), "inhouse-base-"));
  const topo = join(pai, "base");
  const ok = await tryGit(worktree, "worktree", "add", "--detach", topo, base);
  // Projeto numa subpasta do repositório: a pasta equivalente na base. O prefixo
  // vem do git (relativo ao topo), sem comparar caminhos com caixa/links diferentes.
  const prefixo = ok === null ? "" : ((await tryGit(worktree, "rev-parse", "--show-prefix")) ?? "");
  const dir = prefixo ? join(topo, ...prefixo.split("/").filter(Boolean)) : topo;
  const links: string[] = [];
  const limpar = async () => {
    // Desfaz os links ANTES de apagar: remoção recursiva atravessando uma
    // junction no Windows apagaria os node_modules de verdade da tarefa.
    for (const l of links.reverse()) {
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
    await tryGit(worktree, "worktree", "remove", "--force", topo);
    try {
      rmSync(pai, { recursive: true, force: true });
    } catch {
      // temporário: o SO limpa depois
    }
    await tryGit(worktree, "worktree", "prune");
  };
  if (ok === null || !existsSync(dir)) {
    await limpar();
    return null;
  }
  try {
    for (const rel of [...new Set(["", ...pacotesDirs])]) {
      const origem = join(worktree, rel, "node_modules");
      const destino = join(dir, rel, "node_modules");
      if (existsSync(origem) && !existsSync(destino) && existsSync(dirname(destino))) {
        links.push(...espelharNodeModules(origem, destino, worktree, dir));
      }
      // .env* não vão para o git: sem eles a base falharia por ambiente, não por código.
      const dirTarefa = join(worktree, rel);
      if (existsSync(dirname(destino)) && existsSync(dirTarefa)) {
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

// ---------------------------------------------------------------------------
// 4) Comparação da suíte INTEIRA com a versão principal
// ---------------------------------------------------------------------------

/**
 * Arquivos que mudam o ambiente dos testes como um todo (dependências, config
 * de build/TS, monorepo). Se a tarefa mexeu num deles, a base rodaria com o
 * node_modules/config da tarefa e a comparação não provaria nada.
 */
const RE_AMBIENTE =
  /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|turbo\.json|nx\.json|lerna\.json|tsconfig[^/]*\.json|babel\.config[^/]*|\.babelrc[^/]*|\.npmrc|\.nvmrc|\.node-version)$/i;

export function mudaAmbienteDosTestes(arquivo: string): boolean {
  return ehInfraDeTeste(arquivo) || RE_AMBIENTE.test(arquivo);
}

export interface ComparacaoSuite {
  /** Mesma falha na principal: pode liberar sozinho (com ressalva). */
  igual: boolean;
  /**
   * A suíte também falha na principal e a tarefa não mexeu nos testes que falham:
   * a pessoa pode aceitar ("Seguir mesmo assim"). Nunca libera sozinho.
   */
  jaNaPrincipal: boolean;
  /**
   * Com jaNaPrincipal: os arquivos que falham não são os mesmos da principal
   * (testes instáveis — cada rodada derruba um grupo diferente).
   */
  instavel?: boolean;
  /** Por que não é "igual" (para o log). */
  motivo?: string;
  /**
   * Erros que só aparecem com a tarefa (assinaturas; "§erro-solto" para erro fora
   * de arquivo de teste; "§arquivo:<pacote>::<arquivo>" para teste que só falhou
   * com a tarefa). Guardados quando a pessoa aceita: um erro NOVO depois do
   * aceite volta a bloquear.
   */
  errosSoNaTarefa?: string[];
  /**
   * false = a diferença não dá para descrever item a item (saída grande demais):
   * um aceite anterior não vale para a próxima rodada (o botão volta a aparecer).
   */
  reaceitavel?: boolean;
}

/** Acima disso a falha da tarefa é diferente demais da principal para oferecer "seguir assim". */
export const MAX_ERROS_SO_NA_TAREFA = 50;

/** Marca, em errosSoNaTarefa, o erro fora de arquivo de teste que só a tarefa tem. */
export const ERRO_SOLTO_SO_NA_TAREFA = "§erro-solto";

/** Marca, em errosSoNaTarefa, um arquivo de teste que falhou só com a tarefa. */
export const PREFIXO_ARQUIVO_SO_NA_TAREFA = "§arquivo:";

/** O arquivo que falha foi criado/alterado pela tarefa? (caminho do runner × caminho do git) */
function foiTocado(arquivo: string, tocados: string[]): boolean {
  return tocados.some((t) => t === arquivo || t.endsWith(`/${arquivo}`) || arquivo.endsWith(`/${t}`));
}

/** "pacote::arquivo" → "arquivo". */
function arquivoDaChave(chave: string): string {
  return chave.replace(/^[^:]*::/, "");
}

/** Função pura: compara a falha da tarefa com a da base (que também falhou). */
export function compararComBase(tarefa: ColetorFalhas, base: ColetorFalhas, tocados: Set<string>): ComparacaoSuite {
  // Teste mexido pela tarefa que falha: é dela. Nunca vira "seguir mesmo assim".
  const listaTocados = [...tocados];
  const tocadoQueFalha = tarefa.falhas().find((f) => foiTocado(f.arquivo, listaTocados));
  if (tocadoQueFalha) {
    return { igual: false, jaNaPrincipal: false, motivo: `o teste ${tocadoQueFalha.arquivo} foi mexido pela tarefa e falha` };
  }
  const pacoteNovo = [...tarefa.pacotesFalhos].find((p) => !base.pacotesFalhos.has(p));
  if (pacoteNovo) return { igual: false, jaNaPrincipal: false, motivo: `o pacote ${pacoteNovo} falha só com a tarefa` };
  const chavesTarefa = new Set(tarefa.chaves());
  const chavesBase = new Set(base.chaves());
  const novas = [...chavesTarefa].filter((k) => !chavesBase.has(k));
  if (novas.length) {
    // Testes instáveis: a principal também falha, mas num grupo DIFERENTE de
    // arquivos — inclusive arquivos que passaram com a tarefa (a lista muda a
    // cada rodada). Se a principal só falha num pedaço do que falha com a
    // tarefa, é mais provável que a tarefa tenha quebrado algo: o Claude conserta.
    const soNaBase = [...chavesBase].filter((k) => !chavesTarefa.has(k));
    if (!soNaBase.length) {
      return { igual: false, jaNaPrincipal: false, motivo: `com a tarefa falha um teste que passa na versão principal (${arquivoDaChave(novas[0]!)})` };
    }
    // Não dá para provar que é a mesma falha — então nunca libera sozinho, nem
    // com aceite anterior (reaceitavel: false) —, mas a pessoa pode seguir assim.
    const nomes = novas.map(arquivoDaChave);
    const outros = soNaBase.map(arquivoDaChave);
    return {
      igual: false,
      jaNaPrincipal: true,
      instavel: true,
      reaceitavel: false,
      motivo:
        `os testes que falham mudam de uma rodada para outra: só com a tarefa falharam ${nomes.slice(0, 5).join(", ")}${nomes.length > 5 ? ", …" : ""}; ` +
        `só na versão principal falharam ${outros.slice(0, 5).join(", ")}${outros.length > 5 ? ", …" : ""}`,
      errosSoNaTarefa: novas.map((k) => `${PREFIXO_ARQUIVO_SO_NA_TAREFA}${k}`),
    };
  }
  if (tarefa.assinaturasCheias || base.assinaturasCheias) {
    // Os mesmos arquivos falham nos dois lados; só não dá para comparar erro a erro.
    return { igual: false, jaNaPrincipal: true, reaceitavel: false, motivo: "saída grande demais para comparar os erros um a um", errosSoNaTarefa: [] };
  }
  // Daqui para baixo os mesmos testes falham na principal; falta ter certeza de que é a MESMA falha.
  const errosSoNaTarefa = [...tarefa.assinaturas].filter((a) => !base.assinaturas.has(a));
  if (tarefa.erroSolto && !base.erroSolto) errosSoNaTarefa.push(ERRO_SOLTO_SO_NA_TAREFA);
  if (errosSoNaTarefa.length > MAX_ERROS_SO_NA_TAREFA) {
    return { igual: false, jaNaPrincipal: true, reaceitavel: false, motivo: `${errosSoNaTarefa.length} erros aparecem só com a tarefa`, errosSoNaTarefa: [] };
  }
  if (errosSoNaTarefa.length) {
    const primeiro = errosSoNaTarefa[0]!;
    return {
      igual: false,
      jaNaPrincipal: true,
      motivo: primeiro === ERRO_SOLTO_SO_NA_TAREFA ? `${tarefa.erroSolto} só com a tarefa` : `um erro aparece só com a tarefa: "${primeiro.slice(0, 120)}"`,
      errosSoNaTarefa,
    };
  }
  return { igual: true, jaNaPrincipal: true };
}

export type ResultadoSuite = "passou" | "falhou" | "erro";

/** Roda o comando de testes (o mesmo do gate) e alimenta o coletor. */
export interface ExecutorSuite {
  (comando: string[], cwd: string, timeoutMs: number, coletor: ColetorFalhas): Promise<ResultadoSuite>;
}

export const executorSuiteReal: ExecutorSuite = (comando, cwd, timeoutMs, coletor) =>
  new Promise((done) => {
    const [cmd, ...args] = comando;
    const child = spawnPortatil(cmd ?? "", args, {
      ...spawnOpcoes(),
      cwd,
      env: { ...claudeEnv(), CI: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const coleta = (d: Buffer) => coletor.add(String(d));
    child.stdout?.on("data", coleta);
    child.stderr?.on("data", coleta);
    let estourou = false;
    const timer = setTimeout(() => {
      estourou = true;
      matarFilho(child, "SIGKILL", true);
    }, timeoutMs);
    const fim = (r: ResultadoSuite) => {
      clearTimeout(timer);
      coletor.fim();
      done(r);
    };
    child.on("error", () => fim("erro"));
    child.on("close", (code) => fim(estourou || code === null ? "erro" : code === 0 ? "passou" : "falhou"));
  });

export interface ResultadoComparacaoSuite {
  aprovado: boolean;
  /** A suíte também falha na versão principal, nos mesmos arquivos. */
  jaNaPrincipal: boolean;
  /** A recusa é conclusiva (ex.: a suíte passa na principal). */
  definitivo?: boolean;
  motivo?: string;
  /** Linha legível para o output do gate. */
  detalhe: string;
  /** Ver ComparacaoSuite.errosSoNaTarefa. */
  errosSoNaTarefa?: string[];
  /** Liberado porque a pessoa já tinha aceitado exatamente estes erros. */
  aceitoAntes?: boolean;
  /** Ver ComparacaoSuite.instavel. */
  instavel?: boolean;
}

export interface OpcoesSuite {
  worktree: string;
  /** Comando do gate de testes (ex.: ["npm", "run", "test"]). */
  comando: string[];
  /** O que a rodada da tarefa coletou (criado com a raiz do worktree). */
  coletor: ColetorFalhas;
  baseBranch?: string;
  orcamentoMs: number;
  aviso?: (texto: string) => void;
  cancelado?: () => boolean;
  executor?: ExecutorSuite;
  prepararBase?: OpcoesReconferir["prepararBase"];
  /**
   * Erros que a pessoa já aceitou ("Seguir mesmo assim"). Se a diferença para a
   * principal for só isso, libera; um erro novo continua bloqueando.
   */
  errosAceitos?: string[];
}

function naoSuite(motivo: string, extra: Partial<ResultadoComparacaoSuite> = {}): ResultadoComparacaoSuite {
  return { aprovado: false, jaNaPrincipal: false, motivo, detalhe: "", ...extra };
}

/**
 * Quando não dá para reconferir arquivo por arquivo (erro de setup compartilhado,
 * falha fora de um arquivo de teste, muitos arquivos, monorepo…): roda a suíte
 * inteira na versão principal e compara. Nunca lança.
 */
export async function compararSuiteComPrincipal(o: OpcoesSuite): Promise<ResultadoComparacaoSuite> {
  try {
    return await compararSuiteInterno(o);
  } catch (err) {
    return naoSuite(`erro inesperado ao comparar com a versão principal: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function compararSuiteInterno(o: OpcoesSuite): Promise<ResultadoComparacaoSuite> {
  const base = await acharBase(o.worktree, o.baseBranch);
  if (!base) return naoSuite("não achei a versão principal do projeto para comparar");
  const tocados = await arquivosTocados(o.worktree, base);
  if (!tocados) return naoSuite("não consegui listar o que a tarefa mudou");
  const ambiente = [...tocados].find(mudaAmbienteDosTestes);
  if (ambiente) return naoSuite(`a tarefa mexeu na configuração do projeto ou dos testes (${ambiente})`, { definitivo: true });
  if (o.cancelado?.()) return naoSuite("a tarefa foi cancelada", { definitivo: true });

  o.aviso?.("Os testes falharam de um jeito que não dá para conferir um por um. Rodando os mesmos testes na versão principal do projeto (sem a sua tarefa) para comparar…");
  const raiz = resolve(o.worktree);
  const pacotes = listarPacotes(raiz).map((p) => normalizarCaminho(relative(raiz, p)));
  const preparar = o.prepararBase ?? prepararBaseReal;
  const pronta = await preparar(raiz, base, pacotes);
  if (!pronta) return naoSuite("não consegui montar a versão principal do projeto para comparar");
  try {
    // pronta.dir já é a pasta do projeto na base (mesmo numa subpasta do repositório).
    const cwdBase = pronta.dir;
    // A base usa os node_modules da tarefa: caminhos deles saem com a pasta da tarefa.
    const coletorBase = new ColetorFalhas(cwdBase, raiz);
    const exec = o.executor ?? executorSuiteReal;
    const r = await exec(o.comando, cwdBase, Math.max(1, o.orcamentoMs), coletorBase);
    if (o.cancelado?.()) return naoSuite("a tarefa foi cancelada", { definitivo: true });
    if (r === "erro") return naoSuite("os testes não terminaram na versão principal (tempo esgotado ou não abriram)");
    if (r === "passou") {
      return naoSuite("os testes passam na versão principal e falham com a tarefa", { definitivo: true });
    }
    const c = compararComBase(o.coletor, coletorBase, tocados);
    if (
      !c.igual &&
      c.jaNaPrincipal &&
      c.reaceitavel !== false &&
      o.errosAceitos?.length &&
      (c.errosSoNaTarefa ?? []).every((e) => o.errosAceitos!.includes(e))
    ) {
      return { aprovado: true, jaNaPrincipal: true, aceitoAntes: true, detalhe: `Os mesmos testes falham na versão principal; a diferença (${c.motivo}) já tinha sido aceita por você.` };
    }
    if (!c.igual) {
      return naoSuite(c.motivo ?? "a falha é diferente da versão principal", {
        jaNaPrincipal: c.jaNaPrincipal,
        ...(c.instavel ? { instavel: true } : {}),
        ...(c.errosSoNaTarefa ? { errosSoNaTarefa: c.errosSoNaTarefa } : {}),
      });
    }
    return {
      aprovado: true,
      jaNaPrincipal: true,
      detalhe:
        "Os testes falham do mesmo jeito na versão principal do projeto, sem as mudanças desta tarefa" +
        (o.coletor.falhas().length ? ` (${o.coletor.falhas().length} arquivo(s): ${o.coletor.falhas().slice(0, 8).map((f) => f.arquivo).join(", ")}${o.coletor.falhas().length > 8 ? ", …" : ""}).` : ".") +
        " A tarefa não mexeu neles nem na configuração dos testes.",
    };
  } finally {
    await pronta.limpar();
  }
}
