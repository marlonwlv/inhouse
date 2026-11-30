/**
 * Versão nova do próprio Inhouse: checar e atualizar sozinho.
 *
 * Só funciona quando a instalação é um clone git com `origin` (o caminho do
 * README e do setup). Degrada em silêncio para instalações por ZIP, o app de Mac
 * ou quando está offline — nunca derruba nada.
 *
 * Reinício: rodando sob o supervisor do `npm start` (scripts/iniciar.mjs, que
 * marca INHOUSE_SUPERVISOR=1), depois do `git pull` o servidor grava o commit de
 * antes em .inhouse-update.json e sai com CODIGO_REINICIAR; o supervisor instala
 * as dependências se o package-lock mudou e sobe a versão nova — e volta para a de
 * antes se algo falhar. Sem supervisor (npm run dev), pede para fechar e abrir.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AplicarUpdateResult, UpdateInfo } from "../../shared/types.js";
import { RunError, git, tryGit } from "./proc.js";

/** Raiz do repositório do PRÓPRIO Inhouse (server/services/update.ts -> ../../). */
const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
/** Combinado com scripts/iniciar.mjs: sair com este código = "reinicia". */
export const CODIGO_REINICIAR = 75;
/** Marcador da atualização (ignorado pelo git). Lido pelo supervisor e pelo boot. */
export const MARCADOR = join(REPO_ROOT, ".inhouse-update.json");
/** Folga entre checagens pedidas pela página (cada uma faz um git fetch). */
const FOLGA_CHECAR_MS = 5 * 60_000;

interface Opcoes {
  /** Nomes das tarefas trabalhando agora (não atualiza no meio delas). */
  tarefasRodando: () => string[];
  /** Encerra o servidor com o código dado (o shutdown do index.ts). */
  reiniciar: (codigo: number) => void;
  /** Há supervisor para subir o servidor de novo? */
  supervisor: () => boolean;
}
let opcoes: Opcoes = {
  tarefasRodando: () => [],
  reiniciar: () => undefined,
  supervisor: () => process.env.INHOUSE_SUPERVISOR === "1",
};
export function configurarUpdate(o: Partial<Opcoes>): void {
  opcoes = { ...opcoes, ...o };
}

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
/** Aviso de "voltamos para a versão de antes", lido do marcador no boot. */
let falha: string | undefined;

export function ultimoUpdate(): UpdateInfo {
  return { ...cache, reiniciaSozinho: opcoes.supervisor(), ...(falha ? { falha } : {}) };
}

async function branchAtual(): Promise<string> {
  return (await tryGit(REPO_ROOT, "rev-parse", "--abbrev-ref", "HEAD"))?.trim() || "main";
}

async function headAtual(): Promise<string | null> {
  return (await tryGit(REPO_ROOT, "rev-parse", "HEAD"))?.trim() || null;
}

const curto = (sha: string | null | undefined): string | undefined => (sha ? sha.slice(0, 7) : undefined);

/** Checa se há commits novos em origin/<branch>. Nunca lança. */
export async function checarUpdate(): Promise<UpdateInfo> {
  if (!(await ehRepoInhouse())) {
    cache = { suportado: false, disponivel: false, atras: 0 };
    return ultimoUpdate();
  }
  const branch = await branchAtual();
  // fetch pode falhar (offline) — tryGit engole; seguimos com o que já temos.
  await tryGit(REPO_ROOT, "fetch", "origin", branch, "--quiet");
  const count = await tryGit(REPO_ROOT, "rev-list", "--count", `HEAD..origin/${branch}`);
  const atras = count ? Number.parseInt(count.trim(), 10) || 0 : 0;
  cache = {
    suportado: true,
    disponivel: atras > 0,
    atras,
    checadoEm: new Date().toISOString(),
    versao: curto(await headAtual()),
  };
  return ultimoUpdate();
}

/** Checagem pedida pela página ao abrir: no máximo uma a cada 5 min. */
export async function checarUpdateComFolga(agora = Date.now()): Promise<UpdateInfo> {
  const ultima = cache.checadoEm ? Date.parse(cache.checadoEm) : 0;
  if (cache.suportado && agora - ultima < FOLGA_CHECAR_MS) return ultimoUpdate();
  return checarUpdate();
}

/**
 * Lê o resultado da última atualização no boot (o supervisor grava
 * `resultado: "voltou"` quando precisou voltar para a versão de antes) e apaga o
 * marcador. O supervisor guarda o commit de antes em memória, então apagar aqui
 * não atrapalha a volta se esta versão cair logo depois.
 */
export function lerResultadoAtualizacao(): void {
  if (!existsSync(MARCADOR)) return;
  try {
    const m = JSON.parse(readFileSync(MARCADOR, "utf8")) as { resultado?: string; motivo?: string };
    if (m.resultado === "voltou") {
      falha =
        m.motivo === "instalar"
          ? "A atualização não terminou (a internet pode ter caído no meio). O InHouse voltou para a versão de antes e está funcionando normalmente."
          : "A versão nova não abriu direito neste computador, então o InHouse voltou para a versão de antes e está funcionando normalmente.";
    }
  } catch {
    // marcador ilegível: ignora
  }
  rmSync(MARCADOR, { force: true });
}

/** Esconde o aviso de falha (a pessoa vai tentar de novo ou fechou o aviso). */
export function limparFalha(): void {
  falha = undefined;
}

/**
 * Atualiza o Inhouse: `git pull --ff-only` e, com supervisor, reinicia sozinho.
 * Recusa no meio de uma tarefa e com a pasta mexida. Se o pull falhar no meio,
 * volta ao commit de antes — o InHouse nunca fica quebrado.
 */
export async function aplicarUpdate(): Promise<AplicarUpdateResult> {
  if (!(await ehRepoInhouse())) {
    return {
      ok: false,
      codigo: "sem_suporte",
      mensagem: "Este InHouse não foi instalado de um jeito que se atualiza sozinho. Peça para quem instalou baixar a versão nova.",
    };
  }
  const rodando = opcoes.tarefasRodando();
  if (rodando.length > 0) {
    const qual = rodando.length === 1 ? `a tarefa “${rodando[0]}” está` : `${rodando.length} tarefas estão`;
    return {
      ok: false,
      codigo: "tarefa_rodando",
      mensagem: `Agora ${qual} trabalhando. Espere terminar e clique em Atualizar agora de novo — assim nada se perde.`,
    };
  }
  const sujo = await tryGit(REPO_ROOT, "status", "--porcelain");
  if (sujo && sujo.trim().length > 0) {
    return {
      ok: false,
      codigo: "pasta_mexida",
      mensagem:
        "Alguns arquivos do próprio InHouse foram mudados neste computador, então ele não se atualiza sozinho para não apagar essas mudanças. Peça ajuda para quem instalou o InHouse.",
    };
  }

  const branch = await branchAtual();
  const anterior = await headAtual();
  try {
    await git(REPO_ROOT, "pull", "--ff-only", "origin", branch);
  } catch (err) {
    // --ff-only não deixa o repo pela metade, mas se o HEAD andou, volta.
    const agora = await headAtual();
    if (anterior && agora && agora !== anterior) await tryGit(REPO_ROOT, "reset", "--hard", anterior);
    const detalhe = err instanceof RunError ? err.stderr.trim() || err.message : String(err);
    console.error(`[update] git pull falhou: ${detalhe}`);
    return {
      ok: false,
      codigo: "falha_download",
      mensagem: "Não deu para baixar a versão nova. Confira se a internet está funcionando e tente de novo. Seu InHouse continua igual.",
    };
  }

  const depois = await headAtual();
  const instalarDeps = Boolean(
    anterior && depois && anterior !== depois &&
      (await tryGit(REPO_ROOT, "diff", "--name-only", anterior, depois, "--", "package-lock.json"))?.trim(),
  );
  falha = undefined;
  await checarUpdate();

  if (!opcoes.supervisor()) {
    return {
      ok: true,
      versaoAntes: curto(anterior),
      mensagem:
        "A versão nova foi baixada. Para começar a usar, feche a janela preta do InHouse e abra o InHouse de novo (dois cliques no ícone).",
    };
  }

  try {
    writeFileSync(MARCADOR, JSON.stringify({ anterior, em: new Date().toISOString() }));
  } catch {
    // sem marcador o supervisor reinicia igual, só não sabe para onde voltar
  }
  // Responde antes de sair: a rota chama agendarReinicio() depois do res.json.
  return { ok: true, reiniciar: true, instalarDeps, versaoAntes: curto(anterior), mensagem: "Reiniciando o InHouse…" };
}

/** Sai com o código de reinício um instante depois (dá tempo da resposta chegar). */
export function agendarReinicio(atrasoMs = 400): void {
  setTimeout(() => opcoes.reiniciar(CODIGO_REINICIAR), atrasoMs);
}
