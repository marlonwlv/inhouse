/**
 * Versão nova do próprio Inhouse: checar e atualizar sozinho.
 *
 * Clones git seguem o branch atual. Instalações por ZIP seguem a release estável
 * mais recente do GitHub. Offline degrada em silêncio e nunca derruba o app.
 *
 * Reinício: rodando sob o supervisor do `npm start` (scripts/iniciar.mjs, que
 * marca INHOUSE_SUPERVISOR=1), depois do `git pull` o servidor grava o commit de
 * antes em .inhouse-update.json e sai com CODIGO_REINICIAR; o supervisor instala
 * as dependências se o package-lock mudou e sobe a versão nova — e volta para a de
 * antes se algo falhar. Sem supervisor (npm run dev), pede para fechar e abrir.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AplicarUpdateResult, UpdateInfo } from "../../shared/types.js";
import { RunError, git, tryGit } from "./proc.js";
import { buscarReleaseZip, prepararPacoteZip, type ReleaseZip } from "./updatePackage.js";

/** Raiz do repositório do PRÓPRIO Inhouse (server/services/update.ts -> ../../). */
const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
/** Combinado com scripts/iniciar.mjs: sair com este código = "reinicia". */
export const CODIGO_REINICIAR = 75;
/**
 * Marcador da atualização (ignorado pelo git). Lido pelo supervisor e pelo boot.
 * INHOUSE_UPDATE_MARCADOR só para testes (não mexer no marcador da instalação real).
 */
export const MARCADOR = process.env.INHOUSE_UPDATE_MARCADOR || join(homedir(), ".inhouse", "update.json");
/** Folga entre checagens pedidas pela página (cada uma faz um git fetch). */
const FOLGA_CHECAR_MS = 5 * 60_000;

interface Opcoes {
  /** O que está trabalhando agora ("a tarefa “X”", "baixando o projeto “Y”"): não atualiza no meio. */
  ocupacoes: () => string[];
  /** Encerra o servidor com o código dado (o shutdown do index.ts). */
  reiniciar: (codigo: number) => void;
  /** Há supervisor para subir o servidor de novo? */
  supervisor: () => boolean;
}
let opcoes: Opcoes = {
  ocupacoes: () => [],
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
/** Identidade desta subida do servidor: a página percebe o reinício mesmo sem vê-lo cair. */
const INICIADO_EM = new Date().toISOString();
/**
 * Atualização em andamento (ou já aceita, esperando o reinício): quem clicar de
 * novo — outra aba, clique duplo — recebe a MESMA resposta, sem um segundo pull
 * (que disputaria o lock do git e poderia desfazer o primeiro) nem regravar o
 * marcador com o commit já novo.
 */
let emAndamento: Promise<AplicarUpdateResult> | null = null;
/** Checagem (git fetch) em curso: o pull espera para não disputar as refs. */
let checando: Promise<UpdateInfo> | null = null;
/** Aviso de "voltamos para a versão de antes", lido do marcador no boot. */
let falha: string | undefined;
let releaseZip: ReleaseZip | null = null;

export function ultimoUpdate(): UpdateInfo {
  return { ...cache, iniciadoEm: INICIADO_EM, reiniciaSozinho: opcoes.supervisor(), ...(falha ? { falha } : {}) };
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
  if (emAndamento) return ultimoUpdate(); // o pull já está mexendo no repo
  if (checando) return checando;
  checando = checarAgora().finally(() => {
    checando = null;
  });
  return checando;
}

async function checarAgora(): Promise<UpdateInfo> {
  if (!(await ehRepoInhouse())) return checarZipAgora();
  const branch = await branchAtual();
  // A versão sai antes do fetch (que pode demorar com rede ruim): a página que
  // espera o reinício compara versões e não pode ficar esperando o fetch.
  cache = { ...cache, suportado: true, versao: curto(await headAtual()) };
  // fetch pode falhar (offline) — tryGit engole; seguimos com o que já temos.
  await tryGit(REPO_ROOT, "fetch", "origin", branch, "--quiet");
  const count = await tryGit(REPO_ROOT, "rev-list", "--count", `HEAD..origin/${branch}`);
  const atras = count ? Number.parseInt(count.trim(), 10) || 0 : 0;
  cache = {
    suportado: true,
    disponivel: atras > 0,
    atras,
    tipo: "git",
    checadoEm: new Date().toISOString(),
    versao: curto(await headAtual()),
  };
  return ultimoUpdate();
}

async function checarZipAgora(): Promise<UpdateInfo> {
  releaseZip = await buscarReleaseZip();
  let versao: string | undefined;
  try {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { version?: string };
    versao = pkg.version;
  } catch {
    // instalação incompleta: não oferece update
  }
  cache = {
    suportado: Boolean(versao),
    disponivel: Boolean(releaseZip),
    atras: releaseZip ? 1 : 0,
    tipo: "zip",
    versao,
    ...(releaseZip ? { novaVersao: releaseZip.versao } : {}),
    checadoEm: new Date().toISOString(),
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
    } else if (m.resultado === "nao_voltou") {
      // Honesto: a volta automática falhou. Reabrir roda a preparação (deps-ok
      // vê a marca apagada e reinstala), que costuma resolver sozinha.
      falha =
        "A atualização não terminou e o InHouse não conseguiu voltar sozinho para a versão de antes. Feche a janela preta do InHouse e abra de novo pelo ícone — ele se arruma ao abrir. Se continuar com problema, peça ajuda para quem instalou.";
    }
  } catch {
    // marcador ilegível: ignora
  }
  // Marcador pendente pertence ao supervisor: ele ainda precisa do backup se a
  // versão nova cair na janela de prova. Só resultados finais são consumidos.
  try {
    const m = JSON.parse(readFileSync(MARCADOR, "utf8")) as { resultado?: string };
    if (m.resultado) rmSync(MARCADOR, { force: true });
  } catch {
    // ilegível: deixa o supervisor decidir; não apaga uma possível recuperação
  }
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
export function aplicarUpdate(): Promise<AplicarUpdateResult> {
  if (emAndamento) return emAndamento;
  const p = aplicarAgora();
  emAndamento = p;
  // Sem reinício (recusa, falha, ou sem supervisor): libera para tentar de novo.
  void p.then((r) => {
    if (!r.reiniciar) emAndamento = null;
  });
  return p;
}

async function aplicarAgora(): Promise<AplicarUpdateResult> {
  if (checando) await checando.catch(() => undefined);
  const ocupado = opcoes.ocupacoes();
  if (ocupado.length > 0) {
    return {
      ok: false,
      codigo: "tarefa_rodando",
      mensagem: `O InHouse está no meio de um trabalho agora (${ocupado.join(", ")}). Espere terminar e clique em Atualizar agora de novo — assim nada se perde.`,
    };
  }
  if (!(await ehRepoInhouse())) return aplicarZipAgora();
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

  if (!opcoes.supervisor()) {
    await checarAgora(); // some a faixa; este servidor segue no código antigo até reabrir
    return {
      ok: true,
      versaoAntes: curto(anterior),
      mensagem:
        "A versão nova foi baixada. Para começar a usar, feche a janela preta do InHouse e abra o InHouse de novo (dois cliques no ícone).",
    };
  }

  try {
    gravarMarcador({ protocolo: 1, tipo: "git", anterior, em: new Date().toISOString() });
  } catch {
    // sem marcador o supervisor reinicia igual, só não sabe para onde voltar
  }
  // Responde antes de sair: a rota chama agendarReinicio() depois do res.json.
  // Sem checar de novo: este servidor (código antigo) continua dizendo a versão
  // de antes até sair, e a página só comemora quando OUTRO servidor responder.
  return { ok: true, reiniciar: true, instalarDeps, versaoAntes: curto(anterior), mensagem: "Reiniciando o InHouse…" };
}

function gravarMarcador(valor: unknown): void {
  mkdirSync(dirname(MARCADOR), { recursive: true });
  const tmp = `${MARCADOR}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(valor));
  renameSync(tmp, MARCADOR);
}

async function aplicarZipAgora(): Promise<AplicarUpdateResult> {
  if (!opcoes.supervisor()) {
    return {
      ok: false,
      codigo: "sem_suporte",
      mensagem:
        "Feche e abra o InHouse uma vez para ativar a atualização automática. Depois, clique em Atualizar agora de novo.",
    };
  }
  const release = releaseZip ?? (await buscarReleaseZip());
  if (!release) {
    return {
      ok: false,
      codigo: "falha_download",
      mensagem: "Não consegui confirmar a versão nova. Confira a internet e tente de novo. Seu InHouse continua igual.",
    };
  }
  try {
    const preparado = await prepararPacoteZip(release);
    const atual = (() => {
      try {
        return (JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { version?: string }).version;
      } catch {
        return undefined;
      }
    })();
    gravarMarcador({
      protocolo: 1,
      tipo: "zip",
      raiz: resolve(REPO_ROOT),
      staging: preparado.staging,
      backup: preparado.backup,
      raizTemporaria: preparado.raizTemporaria,
      anterior: atual,
      nova: release.versao,
      instalarDeps: preparado.instalarDeps,
      fase: "preparado",
      em: new Date().toISOString(),
    });
    falha = undefined;
    return {
      ok: true,
      reiniciar: true,
      instalarDeps: preparado.instalarDeps,
      versaoAntes: atual,
      mensagem: "Reiniciando o InHouse…",
    };
  } catch (err) {
    const codigoErro = (valor: unknown): string | undefined => {
      if (!valor || typeof valor !== "object") return undefined;
      const e = valor as { code?: unknown; cause?: unknown };
      return typeof e.code === "string" ? e.code : codigoErro(e.cause);
    };
    const codigo =
      codigoErro(err) === "EACCES" || codigoErro(err) === "EPERM"
        ? "permissao_negada"
        : err instanceof Error && err.message === "pacote_invalido"
          ? "pacote_invalido"
          : "falha_download";
    console.error(`[update] pacote ZIP falhou: ${err instanceof Error ? err.message : String(err)}`);
    return {
      ok: false,
      codigo,
      mensagem:
        codigo === "pacote_invalido"
          ? "A versão baixada não passou na conferência de segurança. Seu InHouse continua igual. Tente de novo mais tarde."
          : codigo === "permissao_negada"
            ? "O InHouse não tem permissão para trocar arquivos nesta pasta. Mova a pasta do InHouse para Documentos e tente de novo. Seu InHouse continua igual."
            : "Não deu para baixar a versão nova. Confira se a internet está funcionando e tente de novo. Seu InHouse continua igual.",
    };
  }
}

/** Sai com o código de reinício um instante depois (dá tempo da resposta chegar). */
let reinicioAgendado = false;
export function agendarReinicio(atrasoMs = 400): void {
  if (reinicioAgendado) return;
  reinicioAgendado = true;
  setTimeout(() => opcoes.reiniciar(CODIGO_REINICIAR), atrasoMs);
}

/** Só para testes: volta ao estado de um servidor recém-aberto. */
export function _zerarParaTestes(): void {
  emAndamento = null;
  checando = null;
  reinicioAgendado = false;
  falha = undefined;
  releaseZip = null;
}
