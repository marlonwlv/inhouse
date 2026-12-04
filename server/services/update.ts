/**
 * Aviso de versão nova do próprio Inhouse. Só funciona quando a instalação é um
 * clone git com `origin` (o caminho recomendado no README). Degrada em silêncio
 * para instalações por ZIP ou quando está offline — nunca derruba nada.
 *
 * A VERSÃO EM USO aparece em qualquer instalação: no clone vem do git
 * (rev-parse HEAD); no ZIP vem do arquivo VERSAO, que o GitHub preenche com o
 * commit ao gerar o ZIP (`VERSAO export-subst` no .gitattributes).
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { UpdateInfo } from "../../shared/types.js";
import { RunError, git, tryGit } from "./proc.js";

/** Raiz do repositório do PRÓPRIO Inhouse (server/services/update.ts -> ../../). */
const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/**
 * O REPO_ROOT é, ele mesmo, a raiz de um clone git com origin? (não um subdir
 * dentro de OUTRO repo) — senão git pull/fetch mirariam o repo errado.
 */
async function ehRepoInhouse(): Promise<boolean> {
  const top = await tryGit(REPO_ROOT, "rev-parse", "--show-toplevel");
  const origin = await tryGit(REPO_ROOT, "remote", "get-url", "origin");
  return Boolean(top && origin) && resolve(top!.trim()) === resolve(REPO_ROOT);
}

let cache: UpdateInfo = { suportado: false, disponivel: false, atras: 0 };

export function ultimoUpdate(): UpdateInfo {
  // Antes da primeira checagem (com rede) terminar, já diz a versão em uso.
  const v = versaoExibida();
  return cache.versao || !v ? cache : { ...cache, versao: v };
}

/**
 * Arquivo VERSAO: no repositório guarda o placeholder `$Format:%h$`; no ZIP do
 * GitHub (git archive + export-subst) vira o commit curto. Placeholder literal,
 * vazio ou ilegível = versão desconhecida.
 */
let arquivoVersao = join(REPO_ROOT, "VERSAO");

/** Só para testes: aponta para outro arquivo VERSAO. */
export function _usarArquivoVersao(caminho: string): void {
  arquivoVersao = caminho;
}

/** Commit curto lido do conteúdo do VERSAO, ou null se não for um commit. */
export function versaoDoConteudo(conteudo: string): string | null {
  const v = conteudo.trim();
  return /^[0-9a-f]{7,40}$/i.test(v) ? v.slice(0, 7).toLowerCase() : null;
}

function versaoDoArquivo(): string | null {
  try {
    return versaoDoConteudo(readFileSync(arquivoVersao, "utf8"));
  } catch {
    return null;
  }
}

/** Versão em uso para mostrar (curta): do git no clone, do VERSAO no ZIP. */
function versaoExibida(): string | null {
  if (versaoRodando) return versaoRodando.slice(0, 7);
  if (versaoRodando === null) return versaoZip ?? null;
  return null;
}

/** Versão lida do VERSAO no boot (só quando não é clone git). */
let versaoZip: string | null | undefined;

/**
 * Commit que ESTE processo carregou ao subir. O "Atualizar" faz git pull, mas o
 * servidor que está rodando segue com o código antigo na memória até reabrir —
 * antes a pílula sumia e parecia atualizado sem estar (o Matheus clicou em
 * "Tentar de novo" na versão antiga). Comparando com o commit do disco, sabemos
 * que falta reabrir.
 */
let versaoRodando: string | null | undefined;

async function headDoDisco(): Promise<string | null> {
  return (await tryGit(REPO_ROOT, "rev-parse", "HEAD"))?.trim() || null;
}

/** Só para testes: esquece o commit em uso. */
export function _esquecerVersaoRodando(): void {
  versaoRodando = undefined;
  versaoZip = undefined;
}

/** Grava o commit em uso (uma vez, no boot). Idempotente. */
export async function registrarVersaoRodando(): Promise<void> {
  if (versaoRodando !== undefined) return;
  const repo = await ehRepoInhouse();
  versaoRodando = repo ? await headDoDisco() : null;
  // Sem git (instalado pelo ZIP): a versão vem do VERSAO, lida uma vez no boot —
  // é a do código carregado. Sem "reabrir": não há git para comparar.
  versaoZip = repo ? null : versaoDoArquivo();
}

/**
 * Dá para reabrir sozinho? Só quando o InHouse foi aberto pelo `npm start` (que
 * sobe de novo quando o servidor pede) e as dependências do disco batem com o
 * package-lock — se a versão nova mudou dependências, a pessoa reabre pelo
 * arquivo inhouse, que as instala antes.
 */
export function podeReabrirSozinho(): boolean {
  if (process.env.INHOUSE_REINICIAVEL !== "1") return false;
  const r = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "deps-ok.mjs"), REPO_ROOT], { stdio: "ignore" });
  return r.status === 0;
}

async function branchAtual(): Promise<string> {
  return (await tryGit(REPO_ROOT, "rev-parse", "--abbrev-ref", "HEAD"))?.trim() || "main";
}

/** Checa se há commits novos em origin/<branch>. Nunca lança. */
export async function checarUpdate(): Promise<UpdateInfo> {
  await registrarVersaoRodando();
  if (!(await ehRepoInhouse())) {
    const v = versaoExibida();
    cache = { suportado: false, disponivel: false, atras: 0, ...(v ? { versao: v } : {}) };
    return cache;
  }
  const branch = await branchAtual();
  // fetch pode falhar (offline) — tryGit engole; seguimos com o que já temos.
  await tryGit(REPO_ROOT, "fetch", "origin", branch, "--quiet");
  const count = await tryGit(REPO_ROOT, "rev-list", "--count", `HEAD..origin/${branch}`);
  const atras = count ? Number.parseInt(count.trim(), 10) || 0 : 0;
  const disco = await headDoDisco();
  const reabrir = Boolean(versaoRodando && disco && disco !== versaoRodando);
  cache = {
    suportado: true,
    disponivel: atras > 0,
    atras,
    checadoEm: new Date().toISOString(),
    ...(versaoRodando ? { versao: versaoRodando.slice(0, 7) } : {}),
    ...(reabrir ? { reabrir: true, reabreSozinho: podeReabrirSozinho() } : {}),
  };
  return cache;
}

/**
 * Checagem barata e só local (sem rede): a versão do disco mudou desde que o
 * servidor subiu? Cobre quem atualizou por fora (git pull, outra janela).
 */
export async function checarReabrir(): Promise<UpdateInfo> {
  await registrarVersaoRodando();
  if (!cache.suportado || !versaoRodando) return cache;
  const disco = await headDoDisco();
  const reabrir = Boolean(disco && disco !== versaoRodando);
  if (reabrir !== Boolean(cache.reabrir)) {
    const { reabrir: _r, reabreSozinho: _s, ...resto } = cache;
    cache = reabrir ? { ...resto, reabrir: true, reabreSozinho: podeReabrirSozinho() } : resto;
  }
  return cache;
}

/** Identidade só para o stash funcionar em Mac/Windows sem user.name configurado. */
const IDENTIDADE = ["-c", "user.name=Inhouse", "-c", "user.email=inhouse@localhost"];

/** Link do ZIP da versão mais nova (caminho manual quando o automático não dá). */
export const ZIP_URL = "https://github.com/marlonwlv/inhouse/archive/refs/heads/main.zip";
const LAUNCHER = process.platform === "win32" ? "inhouse.cmd" : "inhouse.command";

/** Como reabrir à mão, sem jargão (quando não dá para reabrir sozinho). */
export const INSTRUCAO_REABRIR =
  process.platform === "win32"
    ? "Feche a janela preta do InHouse (a do X no canto) e abra o InHouse de novo com dois cliques no arquivo inhouse."
    : "Feche a janela do Terminal do InHouse (no Mac: clique na janela do Terminal e aperte Cmd+Q; se perguntar, clique em Encerrar) e abra o InHouse de novo com dois cliques no arquivo inhouse.";

/** Traduz a falha do git para uma frase sem jargão, para quem não é técnico. */
export function mensagemFalha(detalhe: string): string {
  if (/could not resolve host|unable to access|network|timed out|connection/i.test(detalhe)) {
    return "Não deu para baixar a versão nova: parece que o computador está sem internet. Confira a internet e clique em Atualizar de novo.";
  }
  if (/untracked working tree files would be overwritten/i.test(detalhe)) {
    return `Não deu para atualizar sozinho: há uma pasta ou arquivo seu dentro da pasta do InHouse com o mesmo nome de um arquivo novo dele. Nada foi apagado. Para atualizar, baixe a versão nova em ${ZIP_URL} e abra o ${LAUNCHER} de dentro dela.`;
  }
  return `Não deu para atualizar sozinho. Nada foi apagado. Tente de novo em alguns minutos; se continuar, baixe a versão nova em ${ZIP_URL} e abra o ${LAUNCHER} de dentro dela.`;
}

function detalheDe(err: unknown): string {
  return err instanceof RunError ? `${err.stderr}\n${err.stdout}\n${err.message}` : String(err);
}

/**
 * Atualiza o Inhouse com `git pull --ff-only` sem nunca travar quem não é técnico:
 *
 * - Arquivos NOVOS (não versionados) não contam como "alteração": no Mac a pasta
 *   de projetos `~/Inhouse` e o clone `~/inhouse` costumam ser a MESMA pasta
 *   (disco sem diferença de maiúsculas), então os projetos do usuário moram
 *   dentro do clone. Nunca mexemos neles (nada de `stash -u` nem `clean`).
 * - Arquivos versionados alterados (lock reescrito pelo npm, edição sem querer)
 *   são guardados num stash nomeado `inhouse-auto-update <data>` antes do pull.
 *   Se o pull falhar, o stash volta para a pasta; se der certo, fica guardado
 *   (recuperável com `git stash list`), sem conflito na versão nova.
 */
export async function aplicarUpdate(): Promise<{ ok: boolean; mensagem: string; reabrir?: boolean; reabreSozinho?: boolean }> {
  await registrarVersaoRodando();
  if (!(await ehRepoInhouse())) {
    return {
      ok: false,
      mensagem: `Esta instalação não veio do GitHub, então não atualiza sozinha. Baixe a versão nova em ${ZIP_URL} e abra o ${LAUNCHER} de dentro dela.`,
    };
  }
  const branch = await branchAtual();
  const alterados = await tryGit(REPO_ROOT, "status", "--porcelain", "--untracked-files=no");
  let stash: string | null = null;
  if (alterados && alterados.trim().length > 0) {
    const tag = `inhouse-auto-update ${new Date().toISOString()}`;
    try {
      await git(REPO_ROOT, ...IDENTIDADE, "stash", "push", "-m", tag);
      const lista = (await tryGit(REPO_ROOT, "stash", "list", "--format=%H %gs")) ?? "";
      stash = lista.split("\n").find((l) => l.includes(tag))?.split(" ")[0] ?? null;
    } catch (err) {
      return { ok: false, mensagem: mensagemFalha(detalheDe(err)) };
    }
  }
  try {
    await git(REPO_ROOT, "pull", "--ff-only", "origin", branch);
  } catch (err) {
    // Devolve as alterações do usuário para a pasta, como estavam antes.
    if (stash) await restaurar(stash);
    return { ok: false, mensagem: mensagemFalha(detalheDe(err)) };
  }
  const u = await checarUpdate();
  if (u.reabrir && u.reabreSozinho) {
    return { ok: true, reabrir: true, reabreSozinho: true, mensagem: "Versão nova baixada. Reabrindo o InHouse…" };
  }
  return {
    ok: true,
    reabrir: !!u.reabrir,
    reabreSozinho: false,
    mensagem: u.reabrir
      ? `Versão nova baixada, mas ela só vale depois de reabrir o InHouse. ${INSTRUCAO_REABRIR}`
      : "Atualizado! O InHouse já está na versão mais nova.",
  };
}

/** Reaplica o stash pelo SHA (nunca `stash pop` cego) e o tira da lista. */
async function restaurar(sha: string): Promise<void> {
  if ((await tryGit(REPO_ROOT, ...IDENTIDADE, "stash", "apply", sha)) === null) return; // fica guardado
  const lista = (await tryGit(REPO_ROOT, "stash", "list", "--format=%H %gd")) ?? "";
  const ref = lista.split("\n").find((l) => l.startsWith(sha))?.split(" ")[1];
  if (ref) await tryGit(REPO_ROOT, "stash", "drop", ref);
}
