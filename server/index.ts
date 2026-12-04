/**
 * Entrada do servidor do Inhouse.
 * Escuta APENAS em 127.0.0.1 (decisão de segurança — ver ARCHITECTURE.md).
 */
// Primeiro: põe as ferramentas que o InHouse instala (Node, Git, Claude, gh) no
// PATH deste processo antes de qualquer módulo procurar por elas.
import "./setup/ambiente.js";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { buildRouter, zerarCacheClaudeStatus } from "./api/routes.js";
import { abortPhase, claudeStatus } from "./claude/runner.js";
import { HOST, PORT, ensureDirs } from "./config.js";
import { broadcast } from "./events.js";
import { killBackgroundInstalls } from "./services/projects.js";
import { stopAllPreviews } from "./services/preview.js";
import { setPreviewInfo } from "./services/previewState.js";
import { killInstallsDeEspaco } from "./services/worktrees.js";
import { checarReabrir, checarUpdate, registrarVersaoRodando } from "./services/update.js";
import { REINICIAR, definirReabrir } from "./services/reinicio.js";
import { iniciarSondagemRevisoes } from "./workflow/machine.js";
import { backfillSeVazio } from "./eval/coleta.js";
import { listProjects, listTasks, load } from "./store.js";
import { configurarSetup, encerrarSetup, motorSetup } from "./setup/servico.js";

load();
// Primeira subida com eval: tarefas históricas viram dados (backfill idempotente).
backfillSeVazio();
ensureDirs();

// Reconciliação do preview no boot: o registry de processos nasce vazio, então
// TODO preview persistido no state.json é necessariamente órfão (o server caiu
// ou foi reiniciado) — sem isto a UI mostraria um iframe apontando para um
// processo morto e o agente "saberia" uma URL antiga.
for (const t of listTasks()) {
  if (t.previewUrl || (t.preview && t.preview.status !== "parado" && t.preview.status !== "sem_tela")) {
    setPreviewInfo(t.id, { status: "parado" });
  }
}

// Sondagem das revisões (PRs em Revisão/Publicar): o time revisou/mergeou no
// GitHub → o Inhouse noticia no chat e move a esteira (inclusive a festa 🚀).
iniciarSondagemRevisoes();

// Preparação do computador: avisa a UI por SSE e, quando instala/loga algo,
// zera os caches de quem usa o Claude (chip verde sem esperar 30s).
configurarSetup({
  emitir: (setup) => broadcast({ type: "setup_status", setup }),
  temProjetos: () => listProjects().length > 0,
  aoMudarFerramentas: () => {
    zerarCacheClaudeStatus();
    void verificarClaude();
  },
});
void motorSetup()
  .status()
  .catch(() => undefined);

const app = express();
app.use(buildRouter());

const publicDir = fileURLToPath(new URL("../public", import.meta.url));
// Ferramenta local: frescor importa mais que cache — browsers com cache teimoso
// já nos entregaram UI velha com bug corrigido no disco.
app.use(
  express.static(publicDir, {
    etag: false,
    lastModified: false,
    setHeaders: (res) => res.set("Cache-Control", "no-store"),
  }),
);

// Rotas não-API caem no index.html (a UI cuida do resto). API desconhecida → 404 JSON.
app.use((req, res) => {
  if (req.method === "GET" && !req.path.startsWith("/api")) {
    res.sendFile(join(publicDir, "index.html"));
  } else {
    res.status(404).json({ error: "Rota não encontrada." });
  }
});

// A versão em uso já vai na primeira resposta (a página que reabriu espera por ela).
await registrarVersaoRodando();

const server = app.listen(PORT, HOST, () => {
  console.log(`Inhouse rodando em http://localhost:${PORT}`);
});

// "localhost" resolve para ::1 (IPv6) em alguns browsers do macOS — sem escutar
// nos dois loopbacks, a página abre num e a API falha no outro. Ambos são
// estritamente locais (nada exposto à rede).
const server6 = createServer(app);
server6.on("error", () => {
  // Máquina sem IPv6 habilitado: seguimos só com IPv4.
});
server6.listen(PORT, "::1");

// Detecta login/logout do Claude sem o usuário precisar recarregar: verifica o
// status periodicamente e avisa a UI por SSE quando muda (chip fica verde sozinho).
let ultimoClaudeOk: boolean | undefined;
async function verificarClaude(): Promise<void> {
  try {
    const s = await claudeStatus();
    if (s.ok !== ultimoClaudeOk) {
      ultimoClaudeOk = s.ok;
      broadcast({ type: "claude_status", ok: s.ok, version: s.version, detail: s.detail });
    }
  } catch {
    // ignora — a próxima verificação tenta de novo
  }
}
// 30s: cada verificação faz spawn de `claude --version` (as rotas até cacheiam
// esse status por ser caro), então evitamos checar com frequência alta — ainda
// deixa o chip verde em ~meio minuto após o login, sem recarregar.
const claudeTimer = setInterval(() => void verificarClaude(), 30_000);
claudeTimer.unref();
void verificarClaude();

// Aviso de versão nova do próprio Inhouse: checa no boot e a cada 3h; avisa a UI
// por SSE quando muda. Degrada em silêncio se não for clone git / estiver offline.
let ultimoUpdateJson = "";
async function verificarUpdate(soLocal = false): Promise<void> {
  try {
    const u = soLocal ? await checarReabrir() : await checarUpdate();
    const j = JSON.stringify(u);
    if (j !== ultimoUpdateJson) {
      ultimoUpdateJson = j;
      broadcast({ type: "update_status", update: u });
    }
  } catch {
    // ignora — a próxima checagem tenta de novo
  }
}
const updateTimer = setInterval(() => void verificarUpdate(), 3 * 60 * 60 * 1000);
updateTimer.unref();
void verificarUpdate();
// A cada minuto, só local: a versão do disco mudou e falta reabrir? (pílula "Reabrir")
const reabrirTimer = setInterval(() => void verificarUpdate(true), 60_000);
reabrirTimer.unref();

let encerrando = false;
function shutdown(sinal: string, codigo = 0): void {
  if (encerrando) return;
  encerrando = true;
  console.log(codigo === REINICIAR ? "\nFechando para reabrir com a versão nova…" : `\nEncerrando o Inhouse (${sinal})…`);
  // Derruba TODO processo-filho para não deixar órfãos a cada restart (era a causa
  // do acúmulo que sobrecarregava a máquina): previews, npm installs e as fases
  // Claude em curso (abort → o SDK mata o processo do CLI).
  stopAllPreviews();
  killBackgroundInstalls();
  killInstallsDeEspaco();
  encerrarSetup();
  for (const t of listTasks()) if (t.status === "rodando") abortPhase(t.id);
  server.close();
  server6.close();
  // SSE fica aberto para sempre: sem isto a porta só solta quando o navegador fecha.
  server.closeAllConnections();
  server6.closeAllConnections();
  // Respiro curto para o abort do SDK/preview terminar de matar os filhos antes do exit.
  setTimeout(() => process.exit(codigo), 400);
}
definirReabrir(() => shutdown("reabrir", REINICIAR));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
// Fechar a janela do terminal (SIGHUP no Mac/Linux; no Windows o Node traduz o
// fechar do console para SIGHUP e o Ctrl+Break para SIGBREAK): sem isso os dev
// servers de preview ficariam órfãos segurando as portas.
process.on("SIGHUP", () => shutdown("SIGHUP"));
if (process.platform === "win32") process.on("SIGBREAK", () => shutdown("SIGBREAK"));

// Nunca derrubar o server por uma Promise esquecida — só logar.
process.on("unhandledRejection", (reason) => {
  console.error("[server] promessa rejeitada sem tratamento:", reason);
});
