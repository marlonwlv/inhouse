/**
 * Aviso de versão nova do próprio Inhouse. Só funciona quando a instalação é um
 * clone git com `origin` (o caminho recomendado no README). Degrada em silêncio
 * para instalações por ZIP ou quando está offline — nunca derruba nada.
 */
import { resolve } from "node:path";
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
  return cache;
}

async function branchAtual(): Promise<string> {
  return (await tryGit(REPO_ROOT, "rev-parse", "--abbrev-ref", "HEAD"))?.trim() || "main";
}

/** Checa se há commits novos em origin/<branch>. Nunca lança. */
export async function checarUpdate(): Promise<UpdateInfo> {
  if (!(await ehRepoInhouse())) {
    cache = { suportado: false, disponivel: false, atras: 0 };
    return cache;
  }
  const branch = await branchAtual();
  // fetch pode falhar (offline) — tryGit engole; seguimos com o que já temos.
  await tryGit(REPO_ROOT, "fetch", "origin", branch, "--quiet");
  const count = await tryGit(REPO_ROOT, "rev-list", "--count", `HEAD..origin/${branch}`);
  const atras = count ? Number.parseInt(count.trim(), 10) || 0 : 0;
  cache = { suportado: true, disponivel: atras > 0, atras, checadoEm: new Date().toISOString() };
  return cache;
}

/** Identidade só para o stash funcionar em Mac/Windows sem user.name configurado. */
const IDENTIDADE = ["-c", "user.name=Inhouse", "-c", "user.email=inhouse@localhost"];

/** Link do ZIP da versão mais nova (caminho manual quando o automático não dá). */
export const ZIP_URL = "https://github.com/marlonwlv/inhouse/archive/refs/heads/main.zip";
const LAUNCHER = process.platform === "win32" ? "inhouse.cmd" : "inhouse.command";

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
export async function aplicarUpdate(): Promise<{ ok: boolean; mensagem: string }> {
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
  await checarUpdate();
  return { ok: true, mensagem: "Atualizado! Feche e abra o Inhouse de novo para aplicar a versão nova." };
}

/** Reaplica o stash pelo SHA (nunca `stash pop` cego) e o tira da lista. */
async function restaurar(sha: string): Promise<void> {
  if ((await tryGit(REPO_ROOT, ...IDENTIDADE, "stash", "apply", sha)) === null) return; // fica guardado
  const lista = (await tryGit(REPO_ROOT, "stash", "list", "--format=%H %gd")) ?? "";
  const ref = lista.split("\n").find((l) => l.startsWith(sha))?.split(" ")[1];
  if (ref) await tryGit(REPO_ROOT, "stash", "drop", ref);
}
