/**
 * Máquina de estados da esteira (ver ARCHITECTURE.md). Fluxo adaptativo pela
 * natureza da task (porte + design) — ver stepsAtivos em shared/types.ts:
 * espec → plano(produto) → aprovacao(H) → [detalhamento → [prototipo → aprovacao_prototipo(H)]]
 *       → execucao → verificacoes → teste(H) → publicar(H) → concluida
 *
 * Orquestra o runner do Claude (Agente A) e os serviços de git/gates/preview/publish
 * (Agente B). Toda transição atualiza o store e faz broadcast de task_updated.
 */
import type { CanUseTool } from "@anthropic-ai/claude-agent-sdk";
import type { EsforcoNivel, GateResult, Step, Task, TaskAction, TaskAnexo, TranscriptItem } from "../../shared/types.js";
import { ESFORCO_NIVEIS, STEP_LABELS, aguardaGente, isHumanStep, proximoStep, rodaDesign } from "../../shared/types.js";
import {
  createPermissionGate,
  createPreviewSetupGate,
  finishAllForTask,
  resolvePermission,
} from "../claude/permissions.js";
import { createPreviewMcp } from "../claude/previewMcp.js";
import { abortPhase, runPhase } from "../claude/runner.js";
import { GATE_FIX_SAFETY_ROUNDS } from "../config.js";
import { isFakeModelActive } from "../debug/flag.js";
import { broadcast } from "../events.js";
import { duracaoLegivel, runGates } from "../services/gates.js";
import { MARCA_SAIDA_ORIGINAL, MSG_FALHA_INSTAVEL_NA_PRINCIPAL, RESSALVA_ACEITA } from "../services/testesInstaveis.js";
import {
  adicionarHealthPath,
  aprenderReceita,
  attemptStart,
  previewLogs,
  previewStatus,
  resolvePreviewConfig,
  restartPreview,
  startPreview,
  stopPreview,
  verificarSaude,
} from "../services/preview.js";
import { previewEvents, setPreviewInfo } from "../services/previewState.js";
import { lastLines } from "../services/proc.js";
import {
  empurrarAjustesRevisao,
  enviarParaRevisao,
  limparAposMerge,
  mergeRevisao,
  publishTask,
} from "../services/publish.js";
import { guardarPendencias, listaCurta, protegerArquivosLocais } from "../services/pastaPrincipal.js";
import { withProjectLock } from "../services/locks.js";
import { FalhaSondagem, sondarRevisao } from "../services/revisao.js";
import type { Sondagem } from "../services/revisao.js";
import { createEspaco, removeEspaco, slugify } from "../services/worktrees.js";
import * as store from "../store.js";
import { registrarFalha, registrarTarefaFinalizada } from "../eval/coleta.js";
import { verificarGatilhoAuto } from "../eval/juiz.js";
import { skillsDetalhamento, skillsProduto, temUi } from "./config.js";
import { activeConfig, activeGates } from "./library.js";
import {
  ajustesRevisaoPrompt,
  anexosBloco,
  changesPrompt,
  consertoPreviewPrompt,
  consolidarPlanoPrompt,
  consolidarProdutoPrompt,
  especPrompt,
  execucaoPrompt,
  fixGatesPrompt,
  limparJulgamento,
  parseConserto,
  parsePorte,
  parsePreparado,
  parsePrecisaDesign,
  parseUi,
  parseVeredito,
  planoFeedbackPrompt,
  planoPrompt,
  porteiraChatPrompt,
  preparacaoPrompt,
  previewExercisePrompt,
  previewSetupPrompt,
  prototipoPrompt,
  skillGatePrompt,
  skillPlanoPrompt,
  systemAppend,
} from "./phases.js";

/**
 * Opções do runner para fases que rodam SKILLS do usuário (ex.: gstack):
 * settings de usuário entram (é onde as skills moram) e o marcador de sessão
 * spawned faz as skills auto-decidirem pela recomendação em vez de perguntar.
 */
const SKILL_PHASE_OPTS = {
  settingSources: ["user", "project"] as ("user" | "project")[],
  extraEnv: { OPENCLAW_SESSION: "inhouse" },
};

/** Mensagens de steering enfileiradas por tarefa (entram no próximo resume da execução). */
const steerQueue = new Map<string, string[]>();

/** Rótulos pt-BR dos níveis de esforço (mesmos do Claude). */
const ESFORCO_LABEL: Record<EsforcoNivel, string> = {
  low: "Baixo",
  medium: "Médio",
  high: "Alto",
  xhigh: "Extra alto",
  max: "Máximo",
};

/**
 * Opções de fase "mão na massa": ferramentas de preview (MCP in-process) +
 * system prompt com identidade/regras/bloco de estado. `reiniciar: false` nas
 * fases em que o ciclo MECÂNICO da esteira comanda o preview (runPreviewCheck).
 * Fases de planejamento (espec/plano/protótipo) e juiz/gerar NÃO usam isto.
 */
function previewPhaseOpts(
  taskId: string,
  opts: { reiniciar?: boolean } = {},
): { mcpServers?: Record<string, ReturnType<typeof createPreviewMcp>>; systemPromptAppend?: string } {
  // Modo fake: o fakeRunPhase nem monta Options — não instancie o MCP à toa.
  if (isFakeModelActive()) return {};
  const task = store.getTask(taskId);
  if (!task) return {};
  return {
    mcpServers: { inhouse: createPreviewMcp(taskId, { permitirReiniciar: opts.reiniciar !== false }) },
    systemPromptAppend: systemAppend(task, previewStatus(taskId)),
  };
}

/** Tarefas cujo usuário pediu "ir direto ao plano" (pula a cadeia de reviews). */
const planoDireto = new Set<string>();

/** Tarefas que o usuário pediu para PAUSAR (o abort aterrissa em estado retomável). */
const pausaManual = new Set<string>();

// ---------- Helpers ----------

function formatDur(ms: number): string {
  const min = Math.round(ms / 60_000);
  return min >= 1 ? `${min} min` : `${Math.max(1, Math.round(ms / 1000))} s`;
}

function patch(taskId: string, p: Partial<Task>): Task {
  // Mudança de passo fecha a entrada aberta do histórico e abre a nova —
  // é daqui que a UI tira "quanto tempo cada etapa levou".
  let notaDuracao: string | undefined;
  const antes = store.getTask(taskId);
  if (p.step && antes && p.step !== antes.step) {
    const agora = new Date().toISOString();
    const hist = [...(antes.historico ?? [])];
    const aberto = hist[hist.length - 1];
    if (aberto && !aberto.fim) {
      aberto.fim = agora;
      const ms = Date.parse(agora) - Date.parse(aberto.inicio);
      if (ms >= 60_000) {
        notaDuracao = `⏱ Etapa "${STEP_LABELS[aberto.step]}" levou ${formatDur(ms)}.`;
      }
    }
    hist.push({ step: p.step, inicio: agora });
    p = { ...p, historico: hist };
  }
  const task = store.updateTask(taskId, p);
  broadcast({ type: "task_updated", task });
  if (notaDuracao) sistema(taskId, notaDuracao);
  return task;
}

function transcript(taskId: string, item: TranscriptItem): void {
  store.transcriptAppend(taskId, item);
  broadcast({ type: "transcript", taskId, item });
}

/** Testes falham, mas a mesma falha já existe na versão principal (texto para gente não técnica). */
export const MSG_FALHA_NA_PRINCIPAL =
  "Alguns testes do projeto falharam, mas os mesmos testes também falham na versão principal, sem a sua tarefa — provavelmente não é da sua mudança. " +
  "Você pode clicar em \"Seguir mesmo assim\" (fica anotado na entrega para o time) ou pedir para o time consertar esses testes antes.";

function sistema(taskId: string, text: string): void {
  transcript(taskId, { kind: "system", text, at: new Date().toISOString() });
}

function usuario(taskId: string, text: string): void {
  transcript(taskId, { kind: "user", text, at: new Date().toISOString() });
}

function cancelada(taskId: string): boolean {
  const t = store.getTask(taskId);
  return !t || t.status === "cancelada";
}

/** Marca a tarefa como falhou com mensagem amigável (e registra no transcript). */
function fail(taskId: string, msg: string): void {
  // Uma tarefa que falha não pode carregar um "ir direto ao plano" pendente:
  // senão um clique tardio (durante a consolidação) + Retry pularia silenciosamente
  // a cadeia de reviews — furando a porteira. O Retry recomeça do fluxo normal.
  planoDireto.delete(taskId);
  registrarFalha(taskId, msg);
  patch(taskId, { status: "falhou", error: msg });
  sistema(taskId, msg);
}

/**
 * Aterrissa o estado "pausado pelo usuário" (se ele pediu pausa) e sinaliza que a
 * fase deve parar. Espelha o teto de 1h: status "falhou" + flag, SEM registrarFalha
 * (não é erro), retomável pelo retry. Devolve true se consumiu um pedido de pausa.
 */
function pausou(taskId: string): boolean {
  if (!pausaManual.delete(taskId)) return false;
  patch(taskId, {
    status: "falhou",
    pausadaManual: true,
    pausadaPorTempo: undefined,
    error: "Pausado por você. Clique em “Retomar” para continuar de onde parou.",
  });
  sistema(
    taskId,
    "Pausado. Clique em “Retomar” para o Claude continuar de onde parou — ou escreva um ajuste antes de retomar.",
  );
  return true;
}

/**
 * Falha de fase OU pausa amigável pelo teto de 1h: timeout não é erro — a UI
 * mostra "passo longo" com o botão "Continuar assim mesmo" (action retry).
 */
function failOuPausa(taskId: string, r: { timedOut?: boolean; errorMessage?: string }, fallback: string): void {
  // Pausa manual vence: o abort foi pedido pelo usuário, não é falha.
  if (pausou(taskId)) return;
  if (r.timedOut) {
    patch(taskId, {
      status: "falhou",
      pausadaPorTempo: true,
      error: "Este passo está trabalhando há mais de 1 hora. Você pode deixar continuar ou pedir mudanças.",
    });
    sistema(taskId, "O passo passou de 1 hora e foi pausado por segurança — clique em \"Continuar assim mesmo\" para seguir de onde parou.");
  } else {
    fail(taskId, r.errorMessage ?? fallback);
  }
}

/**
 * Dispara um trecho do pipeline sem bloquear o request HTTP.
 * Qualquer exceção não tratada vira status "falhou" (nunca derruba o server).
 */
function fireAndForget(taskId: string, fn: () => Promise<unknown>): void {
  void fn().catch((err) => {
    console.error(`[machine] erro no pipeline da tarefa ${taskId}:`, err);
    if (cancelada(taskId)) return;
    const msg =
      err instanceof Error ? err.message : "Algo deu errado neste passo. Tente de novo.";
    try {
      fail(taskId, msg);
    } catch {
      // tarefa sumiu do store — nada a fazer
    }
  });
}

/** Consome as mensagens de steering pendentes da tarefa. */
function drainSteer(taskId: string): string[] {
  const q = steerQueue.get(taskId) ?? [];
  steerQueue.delete(taskId);
  return q;
}

/**
 * Envolve o gate de permissões do Agente A para refletir o estado na esteira:
 * enquanto o Claude espera uma decisão humana, a tarefa fica "aguardando".
 */
function gateComStatus(taskId: string): CanUseTool {
  const gate = createPermissionGate(taskId);
  return async (toolName, input, options) => {
    // Ferramentas do próprio Inhouse são auto-aprovadas na hora — sem flip de
    // status (senão cada preview_status piscaria "aguardando" na UI).
    if (toolName.startsWith("mcp__inhouse__")) {
      return gate(toolName, input, options);
    }
    if (store.getTask(taskId)?.status === "rodando") {
      patch(taskId, { status: "aguardando" });
    }
    try {
      return await gate(toolName, input, options);
    } finally {
      // Só volta a "rodando" se ninguém mudou o estado nesse meio tempo (ex.: cancel).
      if (store.getTask(taskId)?.status === "aguardando") {
        patch(taskId, { status: "rodando" });
      }
    }
  };
}

/** "quando: ui" usa o julgamento DA TAREFA; sem julgamento, cai na heurística do projeto. */
function skillSeAplica(step: { quando?: "ui" }, task: Task): boolean {
  if (step.quando !== "ui") return true;
  return task.temUi ?? temUi(task.worktreePath);
}

/** Roda uma cadeia de skills de plano (na mesma sessão), registrando o que rodou. */
async function rodarSkillsPlano(
  taskId: string,
  skills: { skill: string; args?: string; quando?: "ui" }[],
): Promise<boolean> {
  for (const step of skills) {
    // Usuário clicou "ir direto ao plano": para a cadeia de reviews aqui.
    if (planoDireto.has(taskId)) return false;
    const atual = store.getTask(taskId);
    if (!atual || cancelada(taskId)) return false;
    if (!skillSeAplica(step, atual)) {
      sistema(taskId, `Pulando /${step.skill} (esta tarefa não mexe em interface).`);
      continue;
    }
    if ((atual.skillsRodadas ?? []).includes(step.skill)) continue;
    sistema(taskId, `Rodando /${step.skill}…`);
    const rs = await runPhase({
      taskId,
      cwd: atual.worktreePath,
      prompt: skillPlanoPrompt(step, atual),
      permissionMode: "plan",
      resume: atual.claudeSessionId,
      ...SKILL_PHASE_OPTS,
    });
    if (cancelada(taskId)) return false;
    const depois = store.getTask(taskId);
    if (!depois) return false;
    store.updateTask(taskId, {
      skillsRodadas: [...(depois.skillsRodadas ?? []), step.skill],
      ...(rs.sessionId ? { claudeSessionId: rs.sessionId } : {}),
    });
    if (!rs.success) {
      // Abort intencional pelo "ir direto ao plano" não é falha.
      if (planoDireto.has(taskId)) return false;
      failOuPausa(taskId, rs, `A skill /${step.skill} falhou: ${rs.errorMessage ?? "erro desconhecido"}`);
      return false;
    }
  }
  return true;
}

// ---------- Fases ----------

/** Garante que o espaço (worktree) existe — usado no início e no retry pós-falha. */
async function ensureEspaco(taskId: string): Promise<boolean> {
  const task = store.getTask(taskId);
  if (!task) return false;
  if (task.worktreePath) return true;
  const project = store.getProject(task.projectId);
  if (!project) {
    fail(taskId, "O projeto desta tarefa não foi encontrado.");
    return false;
  }
  try {
    const { branch, worktreePath } = await createEspaco(project, task.espaco, slugify(task.title));
    patch(taskId, { branch, worktreePath });
    return true;
  } catch (err) {
    fail(
      taskId,
      err instanceof Error ? err.message : "Não foi possível criar o espaço da tarefa.",
    );
    return false;
  }
}

/** Espec é best-effort: se falhar, seguimos com a description crua como spec. */
async function runEspec(taskId: string): Promise<boolean> {
  const task = store.getTask(taskId);
  if (!task) return false;
  patch(taskId, { step: "espec", status: "rodando", error: undefined });
  sistema(taskId, "Organizando o pedido em uma especificação…");

  let spec = task.description;
  try {
    const r = await runPhase({
      taskId,
      cwd: task.worktreePath,
      prompt: especPrompt(task),
      permissionMode: "default",
      maxTurns: 8,
      // Só leitura: nada de editar, rodar comandos ou sair para a internet.
      disallowedTools: ["Write", "Edit", "MultiEdit", "NotebookEdit", "Bash", "Task", "WebFetch", "WebSearch"],
    });
    if (r.success && r.finalText.trim().length > 0) {
      spec = r.finalText.trim();
      const porte = parsePorte(spec);
      const temUiTarefa = parseUi(spec);
      const precisaDesign = parsePrecisaDesign(spec);
      store.updateTask(taskId, {
        porte,
        ...(temUiTarefa !== undefined ? { temUi: temUiTarefa } : {}),
        ...(precisaDesign !== undefined ? { precisaDesign } : {}),
        design: task.design ?? "auto", // preserva override manual anterior (retry)
        ...(r.sessionId ? { claudeSessionId: r.sessionId } : {}),
      });
      const uiTxt = temUiTarefa === undefined ? "" : ` · mexe em interface: ${temUiTarefa ? "sim" : "não"}`;
      sistema(
        taskId,
        porte === "simples"
          ? `Porte da tarefa: simples${uiTxt} — planejamento direto, sem reviews pesados.`
          : `Porte da tarefa: ${porte}${uiTxt}.`,
      );
    } else {
      sistema(taskId, "Não deu para estruturar a especificação — seguindo com o pedido original.");
    }
  } catch {
    sistema(taskId, "Não deu para estruturar a especificação — seguindo com o pedido original.");
  }

  if (cancelada(taskId)) return false;
  if (pausou(taskId)) return false; // usuário pausou durante a espec
  patch(taskId, { spec });
  return true;
}

/** Roda uma fase de plano (permissionMode "plan") e devolve {plano, julgamento}. */
async function gerarPlano(
  taskId: string,
  prompt: string,
  comSkillOpts: boolean,
): Promise<{ plano: string; julgamento: string } | null> {
  const atual = store.getTask(taskId);
  if (!atual) return null;
  const r = await runPhase({
    taskId,
    cwd: atual.worktreePath,
    prompt,
    permissionMode: "plan",
    resume: atual.claudeSessionId,
    ...(comSkillOpts ? SKILL_PHASE_OPTS : {}),
  });
  if (cancelada(taskId)) return null;
  if (r.sessionId) store.updateTask(taskId, { claudeSessionId: r.sessionId });
  if (!r.success) {
    failOuPausa(taskId, r, "Não foi possível montar o plano. Tente de novo.");
    return null;
  }
  // plano = bloco aprovável (ExitPlanMode); julgamento = plano + texto final (as
  // linhas PORTE:/UI:/DESIGN: costumam vir fora do bloco do ExitPlanMode).
  const plano = (r.planText ?? r.finalText).trim();
  return { plano, julgamento: `${plano}\n${r.finalText}` };
}

/** Re-avalia porte/UI/design pelo texto do plano (a triagem inicial pode ter errado). */
function reavaliarJulgamentos(taskId: string, julgamento: string): void {
  const t = store.getTask(taskId);
  if (!t) return;
  const ui = parseUi(julgamento);
  const design = parsePrecisaDesign(julgamento);
  const p: Partial<Task> = {};
  // Só re-julga o porte quando há uma linha PORTE: explícita — senão o default
  // "media" do parser sobrescreveria a triagem da espec (ex.: "grande").
  if (/(?:^|\n)\s*PORTE:/i.test(julgamento)) {
    const porte = parsePorte(julgamento);
    if (porte !== (t.porte ?? "media")) p.porte = porte;
  }
  if (ui !== undefined && ui !== t.temUi) p.temUi = ui;
  if (design !== undefined && design !== t.precisaDesign) p.precisaDesign = design;
  if (Object.keys(p).length > 0) patch(taskId, p);
}

/**
 * Fase "Plano" (produto, o QUÊ). Roda office-hours (media/grande) e consolida um
 * plano de PRODUTO para a pessoa aprovar — antes de investir no técnico/design.
 * Com feedback = re-planejamento após "pedir mudanças" na aprovação.
 */
async function runPlano(taskId: string, feedback?: string): Promise<boolean> {
  const task = store.getTask(taskId);
  if (!task) return false;
  try {
    patch(taskId, { step: "plano", status: "rodando", error: undefined });
    sistema(taskId, feedback ? "Refazendo o plano de produto com o seu feedback…" : "Montando o plano de produto…");

    // Skills vêm do workflow ativo do projeto (biblioteca de workflows).
    const cfg = activeConfig(task.projectId);

    // office-hours é o insumo de produto; feedback humano não re-roda a cadeia.
    const cadeia = feedback ? [] : skillsProduto(cfg, task.porte ?? "media");
    const rodouSkills = cadeia.length > 0;
    if (rodouSkills) {
      const chainOk = await rodarSkillsPlano(taskId, cadeia);
      if (!chainOk && !planoDireto.has(taskId)) return false;
      if (!planoDireto.has(taskId)) sistema(taskId, "Consolidando o plano de produto…");
    }
    const rapido = planoDireto.delete(taskId);
    if (rapido) sistema(taskId, "Ok — indo direto ao plano, sem os reviews pesados.");

    const resultado = await gerarPlano(
      taskId,
      feedback
        ? planoFeedbackPrompt(feedback)
        : rodouSkills && !rapido
          ? consolidarProdutoPrompt()
          : planoPrompt(task),
      rodouSkills && !rapido,
    );
    if (resultado === null) return false;
    reavaliarJulgamentos(taskId, resultado.julgamento);

    const plan = limparJulgamento(resultado.plano);
    if (plan.length === 0) {
      fail(taskId, "O plano veio vazio. Tente de novo.");
      return false;
    }
    patch(taskId, { plan });
    pousarAprovacao(taskId); // espera a pessoa, ou auto-aprova se o workflow desligou a porteira
    return true;
  } finally {
    planoDireto.delete(taskId);
  }
}

/**
 * Fase "Detalhamento" (o COMO). Roda plan-eng-review (+ plan-design-review quando há
 * design) e consolida o plano técnico. Depois: Protótipo (se design) ou Execução.
 * Automática — o produto já foi aprovado.
 */
async function runDetalhamento(taskId: string): Promise<boolean> {
  const task = store.getTask(taskId);
  if (!task) return false;
  patch(taskId, { step: "detalhamento", status: "rodando", error: undefined });
  sistema(taskId, `Detalhando o COMO (plano técnico${rodaDesign(task) ? " + design" : ""})…`);

  const cfg = activeConfig(task.projectId);
  // O design-review (quando: "ui") só roda se ESTA task realmente faz design.
  const cadeia = skillsDetalhamento(cfg, task.porte ?? "media").filter(
    (st) => st.quando !== "ui" || rodaDesign(task),
  );
  if (cadeia.length > 0 && !(await rodarSkillsPlano(taskId, cadeia))) return false;

  const resultado = await gerarPlano(
    taskId,
    cadeia.length > 0 ? consolidarPlanoPrompt() : planoPrompt(task),
    cadeia.length > 0,
  );
  if (resultado === null) return false;
  reavaliarJulgamentos(taskId, resultado.julgamento);
  const plan = limparJulgamento(resultado.plano);
  if (plan.length > 0) patch(taskId, { plan });

  const atual = store.getTask(taskId);
  if (!atual || cancelada(taskId)) return false;
  // Protótipo só quando o fluxo o prevê (igual a stepsAtivos): !simples && design.
  // Se o re-julgamento rebaixou pra simples aqui, vai direto pra execução.
  if ((atual.porte ?? "media") !== "simples" && rodaDesign(atual)) return runPrototipo(taskId);

  patch(taskId, { step: "execucao", status: "rodando", gateFixRounds: 0, error: undefined });
  return runExecucao(taskId, execucaoPrompt(atual));
}

/** Fase "Protótipo": gera mockups HTML/CSS em docs/plans/mockups/<slug>/ e para no gate. */
async function runPrototipo(taskId: string, feedback?: string): Promise<boolean> {
  const task = store.getTask(taskId);
  if (!task) return false;
  patch(taskId, { step: "prototipo", status: "rodando", error: undefined });
  sistema(taskId, feedback ? "Ajustando o protótipo…" : "Montando um protótipo visual (mockups) para você aprovar…");

  const slug = slugify(task.title);
  const prompt = feedback
    ? `O usuário pediu mudanças no protótipo:\n${feedback}\n\nAjuste os mockups (mesmos arquivos) de acordo.`
    : prototipoPrompt(slug);
  const r = await runPhase({
    taskId,
    cwd: task.worktreePath,
    prompt,
    permissionMode: "acceptEdits",
    resume: store.getTask(taskId)?.claudeSessionId,
    canUseTool: gateComStatus(taskId),
  });
  if (cancelada(taskId)) return false;
  if (r.sessionId) store.updateTask(taskId, { claudeSessionId: r.sessionId });
  if (!r.success) {
    failOuPausa(taskId, r, "O protótipo falhou. Tente de novo.");
    return false;
  }
  pousarPrototipoGate(taskId);
  return true;
}

/** Fase execução ("acceptEdits" + gate de permissões). Ao terminar, roda as verificações. */
async function runExecucao(
  taskId: string,
  prompt: string,
  opts?: {
    pularVerificacaoSemEdicao?: boolean;
    /** Gate custom (ex.: o de preview no conserto do teste — curl localhost sem porteira). */
    gate?: CanUseTool;
    /**
     * Mudança pequena vinda do "Seu teste": em vez de re-rodar a esteira inteira,
     * roda só os gates do projeto + health-check no preview VIVO (sem stop/start).
     */
    verificacaoLeve?: boolean;
  },
): Promise<boolean> {
  const task = store.getTask(taskId);
  if (!task) return false;
  patch(taskId, { step: "execucao", status: "rodando", error: undefined });

  // Mensagens que o usuário mandou durante a execução entram neste resume.
  const extras = drainSteer(taskId);
  const promptFinal =
    extras.length > 0
      ? `${prompt}\n\nMensagens que o usuário enviou durante a execução (leve em conta):\n${extras
          .map((t) => `- ${t}`)
          .join("\n")}`
      : prompt;

  const r = await runPhase({
    taskId,
    cwd: task.worktreePath,
    prompt: promptFinal,
    permissionMode: "acceptEdits",
    resume: store.getTask(taskId)?.claudeSessionId,
    canUseTool: opts?.gate ?? gateComStatus(taskId),
    ...previewPhaseOpts(taskId),
  });

  if (cancelada(taskId)) return false;
  if (r.sessionId) store.updateTask(taskId, { claudeSessionId: r.sessionId });
  if (!r.success) {
    failOuPausa(taskId, r, "A execução falhou. Tente de novo.");
    return false;
  }

  // Chegaram mensagens novas enquanto o Claude trabalhava? Mais uma rodada antes de verificar.
  if ((steerQueue.get(taskId)?.length ?? 0) > 0) {
    return runExecucao(taskId, "Continue a tarefa levando em conta as mensagens do usuário abaixo.", opts);
  }
  // "Pedir mudanças" no Seu teste que não mexeu em código (ex.: "sobe o server pra mim"):
  // não re-roda as verificações à toa — volta pro teste com a resposta do agente visível.
  if (opts?.pularVerificacaoSemEdicao && !r.filesTouched) {
    sistema(taskId, "Nenhuma mudança de código — pulando as verificações.");
    pousarTeste(taskId);
    return true;
  }
  // Caminho LEVE (mudança pequena no teste): gates do projeto + preview vivo.
  if (opts?.verificacaoLeve) {
    return runVerificacaoLeve(taskId);
  }
  return runVerificacoes(taskId);
}

/**
 * Verificação LEVE pós-conserto no "Seu teste": roda só os gates do PROJETO
 * (TS/Lint/Testes — baratos) e confere a saúde do preview VIVO, sem derrubar
 * o iframe nem re-rodar skill-gates caros. Gates reprovando → cai no caminho
 * completo (preservando o preview quando ele está no ar).
 * `opts.depois`: onde pousar quando tudo passa — "teste" (default) ou
 * "publicar" (quando a pessoa já aprovou e as pendências rodaram no Aprovar).
 */
async function runVerificacaoLeve(
  taskId: string,
  opts: { depois?: "teste" | "publicar" } = {},
): Promise<boolean> {
  const task = store.getTask(taskId);
  if (!task || cancelada(taskId)) return false;
  const project = store.getProject(task.projectId);

  sistema(taskId, "Conferindo a mudança (verificação rápida, sem derrubar o preview)…");
  patch(taskId, { step: "verificacoes", status: "rodando", error: undefined });
  const results = await runGates(taskId, task.worktreePath, { pastaPrincipal: project?.path, baseBranch: project?.defaultBranch, cancelado: () => cancelada(taskId), falhaAceita: task.testesFalhaAceita });
  if (cancelada(taskId)) return false;
  const anteriores = (store.getTask(taskId)?.gates ?? []).filter((g) => !results.some((r) => r.name === g.name));
  patch(taskId, { gates: [...results, ...anteriores] });
  const falhasLeve = results.filter((g) => !g.ok);
  if (falhasLeve.length > 0 && falhasLeve.every((g) => g.timedOut)) {
    // Só tempo: escalar re-rodaria a mesma suíte longa e pediria conserto de
    // código que não quebrou. Para aqui com a mensagem de tempo.
    patch(taskId, { step: "verificacoes" });
    fail(taskId, `${mensagemSoTempo(falhasLeve)} Clique em "Tentar de novo".`);
    return false;
  }
  if (falhasLeve.length > 0) {
    sistema(taskId, "A mudança quebrou uma verificação do projeto — indo para a verificação completa (o preview fica no ar).");
    // Escala SEM derrubar o preview; código mudou no conserto → re-aprovação
    // humana: pousa sempre no teste, mesmo que a origem fosse o Aprovar.
    // Os gates do projeto acabaram de rodar: a rodada 0 usa estes (não roda a suíte 2x).
    return runVerificacoes(taskId, { manterPreview: true, gatesDoProjeto: results });
  }

  // Preview vivo: health-check sem stop/start; se caiu, tenta UM reinício.
  if (project && (task.temUi ?? temUi(task.worktreePath))) {
    const cfg = resolvePreviewConfig(project, task.worktreePath);
    let url = store.getTask(taskId)?.previewUrl;
    if (!url) {
      try {
        url = (await restartPreview(taskId)).url;
      } catch {
        url = undefined;
      }
    }
    if (url) {
      let saude = await verificarSaude(url, cfg);
      if (cancelada(taskId)) return false;
      if (!saude.ok) {
        try {
          url = (await restartPreview(taskId)).url;
          saude = await verificarSaude(url, cfg);
        } catch {
          // reinício falhou: cai no conserto abaixo
        }
      }
      if (!saude.ok) {
        // Conserto automático contra o preview vivo; se não der, fallback humano.
        return runConsertoPreview(taskId, {
          origem: "saude",
          detalhe: saude.detalhe ?? `A tela ${saude.rota ?? "/"} respondeu com erro${saude.status ? ` ${saude.status}` : ""}.`,
          rota: saude.rota,
        });
      }
    }
  }
  // Verificação leve saudável rearma o conserto automático, limpa o alerta e
  // as pendências da conversa do teste.
  patch(taskId, { previewFixRounds: 0, verificacoesPendentes: undefined });
  const stOk = previewStatus(taskId);
  if (stOk.status === "no_ar" && stOk.url) {
    setPreviewInfo(taskId, { status: "no_ar", url: stOk.url, porta: stOk.porta });
  }
  if (opts.depois === "publicar") {
    sistema(taskId, "Verificações em dia — seguindo para a publicação.");
    avancarAposTeste(taskId);
  } else {
    sistema(taskId, "Tudo certo — de volta pro seu teste.");
    pousarTeste(taskId);
  }
  return true;
}

/** Máximo de consertos AUTOMÁTICOS de preview em sequência (zera quando um dá certo). */
const PREVIEW_FIX_MAX = 2;
/** Último conserto automático por tarefa (debounce — evita rajada de crashes). */
const ultimoConsertoPreview = new Map<string, number>();
/**
 * Janela de custo: timestamps dos consertos AUTOMÁTICOS recentes por tarefa.
 * Mesmo quando cada conserto "dá certo" (app que serve `/` e morre segundos
 * depois), no máximo PREVIEW_FIX_JANELA_MAX disparos por janela — teto de
 * tokens contra crash-loop com sucesso aparente.
 */
const consertosAutoRecentes = new Map<string, number[]>();
const PREVIEW_FIX_JANELA_MS = 15 * 60 * 1000;
const PREVIEW_FIX_JANELA_MAX = 3;

/**
 * Conserto do preview pelo agente (crash, rota 5xx ou reporte da pessoa):
 * erro+logs vão inline no prompt, o gate de preview auto-aprova curl localhost,
 * as tools de preview ficam disponíveis (reiniciar ON) e o próprio conserto é
 * VERIFICADO contra o preview vivo antes de devolver a tarefa à pessoa.
 * `voltarPara`: passo a restaurar ao final (default: pousarTeste / livre ocioso).
 */
async function runConsertoPreview(
  taskId: string,
  causa: { origem: "crash" | "saude" | "usuario"; detalhe: string; rota?: string },
  opts: { voltarPara?: Step } = {},
): Promise<boolean> {
  const task = store.getTask(taskId);
  if (!task || cancelada(taskId)) return false;
  const rounds = (task.previewFixRounds ?? 0) + 1;
  patch(taskId, { status: "rodando", previewFixRounds: rounds, error: undefined });
  sistema(
    taskId,
    causa.origem === "usuario"
      ? "Pedido recebido — vou consertar o preview…"
      : `O preview apresentou um problema — vou tentar consertar sozinho (tentativa ${rounds} de ${PREVIEW_FIX_MAX})…`,
  );
  // Preview ainda VIVO (ex.: fix_preview com o server no ar): preserva URL/porta
  // na transição — sem isto o espelho previewUrl era apagado e o agente ficava
  // cego (preview_status sem URL) num server que continuava rodando.
  const vivoAntes = previewStatus(taskId);
  setPreviewInfo(taskId, {
    status: "consertando",
    tentativa: rounds,
    ...(vivoAntes.status === "no_ar" ? { url: vivoAntes.url, porta: vivoAntes.porta } : {}),
  });
  // A rota afetada entra nos health-checks futuros (a tela quebrada nunca mais
  // passa despercebida) — pendência antiga do plano de transparência.
  if (causa.rota) adicionarHealthPath(task.projectId, causa.rota);

  // NÃO drena o steer aqui: o conserto tem escopo estreito ("não mude nada além
  // do necessário") — mensagens da pessoa esperam o próximo passo de trabalho
  // normal, em vez de serem consumidas (e perdidas) por um conserto que pode falhar.
  const r = await runPhase({
    taskId,
    cwd: task.worktreePath,
    prompt: consertoPreviewPrompt(causa, lastLines(previewLogs(taskId), 80)),
    permissionMode: "acceptEdits",
    resume: store.getTask(taskId)?.claudeSessionId,
    canUseTool: createPreviewSetupGate(taskId, gateComStatus(taskId)),
    maxTurns: 30,
    ...previewPhaseOpts(taskId),
  });
  if (cancelada(taskId)) return false;
  if (r.sessionId) store.updateTask(taskId, { claudeSessionId: r.sessionId });
  const veredito = r.success ? parseConserto(r.finalText) : { desistiu: true, motivo: r.errorMessage };

  // Confirmação determinística: preview vivo (re-sobe se morreu) + saúde nas
  // rotas que importam (healthPaths ∪ rota afetada).
  const project = store.getProject(task.projectId);
  let saudavel = false;
  if (!veredito.desistiu && project) {
    try {
      const st = previewStatus(taskId);
      const url = st.status === "no_ar" && st.url ? st.url : (await restartPreview(taskId)).url;
      const cfg = resolvePreviewConfig(project, task.worktreePath);
      const rotas = new Set(cfg?.healthPaths?.length ? cfg.healthPaths : ["/"]);
      if (causa.rota) rotas.add(causa.rota);
      saudavel = (await verificarSaude(url, { ...cfg, healthPaths: [...rotas] })).ok;
    } catch {
      saudavel = false;
    }
  }
  if (cancelada(taskId)) return false;

  const voltar = (): void => {
    const t = store.getTask(taskId);
    if (!t) return;
    if (t.modo === "livre") patch(taskId, { status: "aguardando" });
    else if (opts.voltarPara) patch(taskId, { step: opts.voltarPara, status: "aguardando" });
    else pousarTeste(taskId);
  };

  if (saudavel) {
    sistema(taskId, "Pronto — o preview voltou ao ar.");
    patch(taskId, { previewFixRounds: 0 }); // deu certo: um crash futuro ganha tentativas novas
    const st = previewStatus(taskId);
    if (st.url) setPreviewInfo(taskId, { status: "no_ar", url: st.url, porta: st.porta });
    voltar();
    return true;
  }
  sistema(
    taskId,
    veredito.desistiu && veredito.motivo
      ? `Não consegui consertar sozinho: ${veredito.motivo}`
      : "Tentei consertar, mas o preview ainda não ficou saudável.",
  );
  setPreviewInfo(taskId, {
    status: "problema",
    erro: {
      msg: "O preview continua com problema mesmo após o conserto automático. Veja o Registro (visão avançada) ou peça o conserto descrevendo o que aconteceu.",
      rota: causa.rota,
    },
  });
  voltar(); // a tarefa segue utilizável — sem fail()
  return false;
}

/**
 * Crash do dev server (previewEvents "crash"): dispara o conserto automático
 * quando a tarefa está PARADA numa porteira (teste/publicar/livre "aguardando").
 * Com uma fase rodando, não age — o [ESTADO] do próximo prompt já reflete a queda.
 * Guardas anti-loop: cap de tentativas + debounce de 60s.
 */
function aoCrashDoPreview(taskId: string): void {
  const task = store.getTask(taskId);
  if (!task || isFakeModelActive() || cancelada(taskId)) return;
  const emPorteira =
    (task.step === "teste" || task.step === "publicar") && task.status === "aguardando";
  const livreOcioso = task.modo === "livre" && task.status === "aguardando";
  if (!emPorteira && !livreOcioso) return;

  const agora = Date.now();
  // Janela de custo: mesmo consertos "bem-sucedidos" contam — um app que sobe,
  // passa no health-check e morre segundos depois não pode virar um loop de
  // conserto de 30 turnos a cada 60s (teto: 3 disparos por 15 min).
  const janela = (consertosAutoRecentes.get(taskId) ?? []).filter((t) => agora - t < PREVIEW_FIX_JANELA_MS);
  if (
    (task.previewFixRounds ?? 0) >= PREVIEW_FIX_MAX ||
    agora - (ultimoConsertoPreview.get(taskId) ?? 0) < 60_000 ||
    janela.length >= PREVIEW_FIX_JANELA_MAX
  ) {
    consertosAutoRecentes.set(taskId, janela);
    sistema(
      taskId,
      'O preview caiu de novo e não vou insistir sozinho — veja o Registro na visão avançada ou clique em "Pedir para o Claude consertar".',
    );
    return;
  }
  ultimoConsertoPreview.set(taskId, agora);
  janela.push(agora);
  consertosAutoRecentes.set(taskId, janela);
  const voltarPara = task.step;
  fireAndForget(taskId, () =>
    runConsertoPreview(
      taskId,
      { origem: "crash", detalhe: "O dev server do preview morreu sozinho." },
      task.modo === "livre" ? {} : { voltarPara },
    ),
  );
}

previewEvents.on("crash", ({ taskId }: { taskId: string }) => aoCrashDoPreview(taskId));

// ---------- Porteira viva: conversar sem sair da etapa ----------

/**
 * Tipo do turno de conversa desta tarefa, ou null quando a mensagem não deve
 * abrir conversa (fases rodando; pausa manual; falha de espec — que mantém o
 * contorno direto por não ter sinal natural de trabalho).
 */
type PorteiraTipo = "codigo" | "plano" | "prototipo";

function tipoDaPorteira(task: Task): PorteiraTipo | null {
  if (task.kind === "preparacao" || task.modo === "livre") return null;
  if (task.status === "aguardando" && !task.aguardandoPedido) {
    if (task.step === "teste" || task.step === "revisao" || task.step === "publicar") return "codigo";
    if (task.step === "aprovacao") return "plano";
    if (task.step === "aprovacao_prototipo") return "prototipo";
  }
  if (task.status === "falhou" && !task.pausadaManual) {
    if (
      task.step === "execucao" ||
      task.step === "verificacoes" ||
      task.step === "revisao" ||
      isHumanStep(task.step)
    ) {
      return "codigo";
    }
    if (task.step === "plano" || task.step === "detalhamento") return "plano";
    if (task.step === "prototipo") return "prototipo";
  }
  return null;
}

/** Ferramentas cujo PRIMEIRO uso significa "a conversa virou trabalho". */
const FERRAMENTAS_DE_TRABALHO = new Set([
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "mcp__inhouse__preview_reiniciar",
]);

/**
 * O gate de permissões como SENSOR de intenção: na primeira ferramenta de
 * trabalho, `aoTrabalhar()` transiciona a esteira ao vivo; tudo o mais segue o
 * gate de preview normal (curl localhost livre, dev server negado, resto HITL).
 */
function gateComTransicao(taskId: string, aoTrabalhar: () => void): CanUseTool {
  const base = createPreviewSetupGate(taskId, gateComStatus(taskId));
  return async (toolName, input, options) => {
    if (FERRAMENTAS_DE_TRABALHO.has(toolName)) aoTrabalhar();
    return base(toolName, input, options);
  };
}

/**
 * UM turno de conversa na porteira (ou falha): prompt neutro, sessão retomada.
 * Só conversa → o estado anterior é restaurado na íntegra (etapa parada,
 * preview intocado). Trabalho de verdade → a esteira segue o agente:
 *  - código: pino desliza p/ execução na 1ª edição; ao final, verificação LEVE
 *    (preview vivo) e pouso de volta no teste;
 *  - plano: ExitPlanMode emite o plano revisado → card novo, ainda aguardando;
 *  - protótipo: mockups editados → continua na porteira, protótipo atualizado.
 */
async function runPorteiraChat(taskId: string, msg: string): Promise<boolean> {
  const task = store.getTask(taskId);
  if (!task) return false;
  const tipo = tipoDaPorteira(task);
  if (!tipo) return false;
  const antes = { step: task.step, status: task.status, error: task.error };
  const local =
    antes.status === "falhou"
      ? ("falha" as const)
      : (antes.step as "teste" | "aprovacao" | "aprovacao_prototipo" | "revisao" | "publicar");

  patch(taskId, { status: "rodando", error: undefined });

  let virouTrabalho = false;
  const aoTrabalhar = (): void => {
    if (virouTrabalho) return;
    virouTrabalho = true;
    // A etapa NÃO se move (a pessoa está no meio do teste dela) — só o chat
    // narra que a conversa virou trabalho.
    if (tipo === "codigo") {
      sistema(taskId, "A conversa virou mão na massa — aplicando a mudança.");
    } else if (tipo === "prototipo") {
      sistema(taskId, "Ajustando o protótipo a partir da conversa…");
    }
  };

  const r = await runPhase({
    taskId,
    cwd: task.worktreePath,
    prompt: porteiraChatPrompt(local, msg),
    // Plano: leitura pura — a revisão sai pelo ExitPlanMode, nunca por edição.
    permissionMode: tipo === "plano" ? "default" : "acceptEdits",
    resume: store.getTask(taskId)?.claudeSessionId,
    ...(tipo === "plano"
      ? { disallowedTools: ["Write", "Edit", "MultiEdit", "NotebookEdit", "Bash", "Task", "WebFetch", "WebSearch"] }
      : { canUseTool: gateComTransicao(taskId, aoTrabalhar) }),
    maxTurns: 30,
    ...previewPhaseOpts(taskId, { reiniciar: tipo === "codigo" }),
  });
  if (cancelada(taskId)) return false;
  if (r.sessionId) store.updateTask(taskId, { claudeSessionId: r.sessionId });
  if (pausou(taskId)) return false;
  if (!r.success) {
    sistema(taskId, "A resposta não terminou — tente mandar a mensagem de novo.");
    patch(taskId, { step: antes.step, status: antes.status, error: antes.error });
    return false;
  }

  // Desfechos pelo que ACONTECEU na fase.
  if (tipo === "plano" && r.planText) {
    patch(taskId, {
      plan: limparJulgamento(r.planText),
      step: "aprovacao",
      status: "aguardando",
      error: undefined,
    });
    sistema(taskId, "Plano revisado a partir da conversa — aguardando a sua aprovação.");
    return true;
  }
  if (tipo === "prototipo" && r.filesTouched) {
    patch(taskId, { step: "aprovacao_prototipo", status: "aguardando", error: undefined });
    sistema(taskId, "Protótipo atualizado a partir da conversa — veja e aprove (ou converse mais).");
    return true;
  }
  if (tipo === "codigo" && (r.filesTouched || virouTrabalho)) {
    // Trabalho DURANTE a revisão do time: os ajustes vão para o PR (gates
    // baratos → commit+push+aviso ao time), sem sair da etapa.
    if ((antes.step === "revisao" || antes.step === "publicar") && task.temRevisao && store.getTask(taskId)?.prUrl) {
      return finalizarAjustesRevisao(taskId, antes.step);
    }
    if (antes.step === "teste") {
      // A pessoa está NO MEIO do teste dela: não interrompe, não re-verifica,
      // não mexe no preview (o dev server recarrega sozinho as mudanças).
      // As verificações ficam PENDENTES e rodam quando ela pedir — ou, no mais
      // tardar, ao clicar Aprovar. Pergunta em vez de decidir por ela.
      patch(taskId, { step: "teste", status: "aguardando", verificacoesPendentes: true, error: undefined });
      sistema(
        taskId,
        "Mudanças aplicadas — o preview recarrega sozinho, é só conferir aí do lado. Quer testar primeiro ou já rodo as verificações? (Elas rodam de qualquer jeito quando você aprovar.)",
      );
      return true;
    }
    // Origem falha/publicar: fluxo de reparo — verifica leve e pousa no teste.
    return runVerificacaoLeve(taskId);
  }
  // Só conversa: nada mudou — restaura o estado como se o turno não tivesse
  // tocado a esteira (inclusive uma falha, que volta com o mesmo aviso).
  patch(taskId, { step: antes.step, status: antes.status, error: antes.error });
  return true;
}

/**
 * Roda os skill-gates configurados (ex.: /review, /qa) que ainda NÃO passaram,
 * anexando cada resultado a task.gates. Pula os que já passaram (memoizados em
 * `passados`) — não re-rodamos verificações caras já aprovadas — e os "quando: ui"
 * em projeto sem UI. Devolve false só quando precisa abortar (cancel/timeout).
 */
async function rodarSkillGates(taskId: string, passados: Map<string, GateResult>): Promise<boolean> {
  const inicial = store.getTask(taskId);
  if (!inicial) return false;
  const skillGates = activeConfig(inicial.projectId).skills?.verificacoes ?? [];
  const ui = temUi(inicial.worktreePath);
  for (const step of skillGates) {
    const gateName = step.gate ?? step.skill;
    if (passados.has(gateName)) {
      sistema(taskId, `Verificação "${gateName}" já passou — pulando (não re-rodo verificações caras já aprovadas).`);
      continue;
    }
    if (step.quando === "ui" && !ui) continue;
    const atual = store.getTask(taskId);
    if (!atual || cancelada(taskId)) return false;
    sistema(taskId, `Rodando a verificação "${gateName}" (/${step.skill})…`);

    // {previewUrl} nos args → precisa do app rodando no espaço.
    let previewUrl = atual.previewUrl ?? "";
    if ((step.args ?? "").includes("{previewUrl}") && !previewUrl) {
      const project = store.getProject(atual.projectId);
      if (project) {
        try {
          previewUrl = await startPreview(atual, project);
        } catch (err) {
          sistema(
            taskId,
            `Não deu para subir o preview para a verificação "${gateName}" — pulando: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          continue;
        }
      }
    }

    const inicio = Date.now();
    const rg = await runPhase({
      taskId,
      cwd: atual.worktreePath,
      prompt: skillGatePrompt(step, atual, previewUrl),
      permissionMode: "acceptEdits",
      resume: atual.claudeSessionId,
      canUseTool: gateComStatus(taskId),
      ...SKILL_PHASE_OPTS,
      ...previewPhaseOpts(taskId),
    });
    if (cancelada(taskId)) return false;
    if (rg.sessionId) store.updateTask(taskId, { claudeSessionId: rg.sessionId });

    if (!rg.success && rg.timedOut) {
      failOuPausa(taskId, rg, "");
      return false;
    }
    const veredito = rg.success ? parseVeredito(rg.finalText) : { ok: false, motivo: rg.errorMessage };
    const gate: GateResult = {
      name: gateName,
      command: `/${step.skill}`,
      ok: veredito.ok,
      output: veredito.ok ? undefined : (veredito.motivo ?? rg.finalText.slice(-1500)),
      durationMs: Date.now() - inicio,
    };
    if (veredito.ok) passados.set(gateName, gate); // aprovado: não re-roda nas próximas rodadas
    const comGate = store.getTask(taskId);
    if (!comGate) return false;
    patch(taskId, { gates: [...comGate.gates, gate] });
    broadcast({ type: "gate_result", taskId, gate });
    sistema(
      taskId,
      `Verificação "${gateName}": ${veredito.ok ? "passou" : `reprovou${veredito.motivo ? ` — ${veredito.motivo}` : ""}`}`,
    );
  }
  return true;
}

/**
 * Uma rodada de correção dos gates que falharam. Diferente da execução normal:
 * o agente é orientado a consertar SÓ o apontado e a terminar com um veredito
 * (CONSERTO: feito | impossivel). Devolve o veredito, ou null se precisa abortar.
 */
async function runGateFix(taskId: string, falhas: GateResult[]): Promise<{ desistiu: boolean; motivo?: string } | null> {
  const task = store.getTask(taskId);
  if (!task) return null;
  patch(taskId, { step: "execucao", status: "rodando", error: undefined });

  const extras = drainSteer(taskId);
  const prompt =
    extras.length > 0
      ? `${fixGatesPrompt(task, falhas)}\n\nMensagens que o usuário enviou durante a correção (leve em conta):\n${extras
          .map((t) => `- ${t}`)
          .join("\n")}`
      : fixGatesPrompt(task, falhas);

  const r = await runPhase({
    taskId,
    cwd: task.worktreePath,
    prompt,
    permissionMode: "acceptEdits",
    resume: store.getTask(taskId)?.claudeSessionId,
    canUseTool: gateComStatus(taskId),
    ...previewPhaseOpts(taskId),
  });
  if (cancelada(taskId)) return null;
  if (r.sessionId) store.updateTask(taskId, { claudeSessionId: r.sessionId });
  if (!r.success) {
    failOuPausa(taskId, r, "A correção das verificações falhou. Tente de novo.");
    return null;
  }
  return parseConserto(r.finalText);
}

/**
 * Fase verificações: gates do projeto (sempre) + skill-gates (só os que ainda não
 * passaram) + auto-correção. SEM cap fixo de rodadas — o agente conserta até os
 * gates passarem OU até ele mesmo declarar que não dá (precisa de decisão sua).
 * GATE_FIX_SAFETY_ROUNDS é só um teto de segurança contra loop infinito/custo.
 */
async function runVerificacoes(
  taskId: string,
  opts: { manterPreview?: boolean; gatesDoProjeto?: GateResult[] } = {},
): Promise<boolean> {
  const inicial = store.getTask(taskId);
  if (!inicial) return false;

  // Skill-gates já aprovados (por nome) que NÃO re-rodamos — os caros (ex.: /review,
  // /qa). Semeado do estado persistido, então um retry manual também aproveita o que
  // já passou. Os gates do PROJETO (TS/Lint/Testes) re-rodam sempre: são baratos e
  // são a rede de segurança contra um conserto que quebrou o typecheck/teste.
  const nomesSkill = new Set(
    (activeConfig(inicial.projectId).skills?.verificacoes ?? []).map((s) => s.gate ?? s.skill),
  );
  const passados = new Map<string, GateResult>();
  for (const g of inicial.gates ?? []) {
    if (g.ok && nomesSkill.has(g.name)) passados.set(g.name, g);
  }

  for (let round = 0; ; round++) {
    const task = store.getTask(taskId);
    if (!task || cancelada(taskId)) return false;
    patch(taskId, { step: "verificacoes", status: "rodando", gateFixRounds: round, error: undefined });
    sistema(taskId, round === 0 ? "Rodando as verificações automáticas…" : "Reconferindo as verificações após a correção…");

    // 1) Gates do projeto — sempre re-rodam (rede de segurança barata).
    // Round 0 de "Seguir mesmo assim": os gates do projeto acabaram de rodar e a
    // pessoa aceitou a falha — não roda a suíte de novo à toa.
    const projeto = store.getProject(task.projectId);
    const results =
      round === 0 && opts.gatesDoProjeto
        ? opts.gatesDoProjeto
        : await runGates(taskId, task.worktreePath, {
            pastaPrincipal: projeto?.path,
            baseBranch: projeto?.defaultBranch,
            cancelado: () => cancelada(taskId),
            falhaAceita: task.testesFalhaAceita,
          });
    if (cancelada(taskId)) return false;
    // Preserva os skill-gates já aprovados na visão da tarefa (a UI segue mostrando-os).
    patch(taskId, { gates: [...results, ...passados.values()] });

    // 2) Skill-gates só rodam se os do projeto passaram — e só os que ainda não passaram.
    if (results.every((g) => g.ok)) {
      if (!(await rodarSkillGates(taskId, passados))) return false;
    }

    const todos = store.getTask(taskId)?.gates ?? results;
    const falhas = todos.filter((g) => !g.ok);
    if (falhas.length === 0) {
      // Preview JÁ no ar (a pessoa estava testando quando a verificação rodou):
      // não derruba — só confere a saúde no processo VIVO e devolve o teste.
      // O ciclo completo (stop/setup/exercício) fica para o caminho pré-teste.
      if (opts.manterPreview) {
        const st = previewStatus(taskId);
        if (st.status === "no_ar" && st.url) {
          const projeto = store.getProject(store.getTask(taskId)?.projectId ?? "");
          const cfg = projeto ? resolvePreviewConfig(projeto, store.getTask(taskId)!.worktreePath) : null;
          const saude = await verificarSaude(st.url, cfg);
          if (cancelada(taskId)) return false;
          if (saude.ok) {
            patch(taskId, { previewFixRounds: 0, verificacoesPendentes: undefined });
            setPreviewInfo(taskId, { status: "no_ar", url: st.url, porta: st.porta });
            sistema(taskId, "Tudo verificado — o preview seguiu no ar o tempo todo.");
            pousarTeste(taskId);
            return true;
          }
          // Preview adoeceu no meio: aí sim o ciclo completo se justifica.
        }
      }
      // Verificações passaram: o agente prepara e valida o preview (tasks com UI)
      // antes de a task chegar ao "Seu teste" — o usuário só vê preview funcionando.
      return runPreviewCheck(taskId);
    }

    // 2b) Só estouro de tempo (nenhuma verificação reprovou de fato): não adianta o
    // Claude "consertar" código que não está quebrado — gastaria tokens e terminaria
    // em "impossível". Devolve à pessoa dizendo que foi TEMPO, não teste falhando.
    if (falhas.every((g) => g.timedOut)) {
      patch(taskId, { step: "verificacoes" });
      fail(
        taskId,
        `${mensagemSoTempo(falhas)} Clique em "Tentar de novo" (às vezes o computador estava ocupado). Se acontecer sempre, peça para aumentar o limite das verificações deste projeto (verificacoes.timeoutMinutos no inhouse.config.json).`,
      );
      return false;
    }

    // 2c) A única falha é de testes que TAMBÉM falham na versão principal (sem a
    // tarefa): o Claude não tem o que consertar na tarefa — mexer em testes de
    // outras partes do app sairia do escopo. Devolve à pessoa, que pode seguir
    // mesmo assim (botão) ou pedir ao time para consertar a principal.
    if (falhas.every((g) => g.falhaNaPrincipal)) {
      patch(taskId, { step: "verificacoes" });
      fail(taskId, falhas.some((g) => g.testesInstaveis) ? MSG_FALHA_INSTAVEL_NA_PRINCIPAL : MSG_FALHA_NA_PRINCIPAL);
      return false;
    }

    // 3) Teto de segurança: só para impedir loop infinito quando o agente insiste
    // sem convergir e sem desistir. NÃO é o critério normal de parada.
    if (round >= GATE_FIX_SAFETY_ROUNDS) {
      fail(
        taskId,
        `As verificações continuaram falhando após ${GATE_FIX_SAFETY_ROUNDS} tentativas de correção (teto de segurança). Você pode tentar de novo ou pedir mudanças.`,
      );
      return false;
    }

    // 4) Auto-correção. O agente conserta e diz se conseguiu — ou que precisa de você.
    sistema(taskId, `Algumas verificações falharam — o Claude vai tentar corrigir (tentativa ${round + 1}).`);
    const conserto = await runGateFix(taskId, falhas);
    if (conserto === null) return false; // cancelada/pausada/falha de fase (já tratada)
    if (conserto.desistiu) {
      // A falha é da verificação (não da execução): volta o passo pra "verificacoes"
      // para o retry re-rodar só os gates, não a execução inteira.
      patch(taskId, { step: "verificacoes" });
      fail(taskId, mensagemConsertoDesistiu(conserto.motivo, falhas));
      return false;
    }
    // conserto.desistiu === false → volta ao topo e re-roda os gates para confirmar.
  }
}

/**
 * O Claude desistiu de consertar. Se os testes também falham na versão principal
 * (botão "Seguir mesmo assim" na tela), diz isso; senão, conta o que a
 * comparação com a principal concluiu — a pessoa vê que ela rodou e por que
 * não deu para liberar.
 */
export function mensagemConsertoDesistiu(motivo: string | undefined, falhas: GateResult[]): string {
  const base = `O Claude tentou corrigir mas concluiu que não resolve sozinho${motivo ? `: ${motivo}` : ""}.`;
  const testes = falhas.find((g) => g.name === "Testes");
  if (testes?.falhaNaPrincipal) {
    const outras = falhas.filter((g) => g !== testes && !g.ok).map((g) => g.name);
    return outras.length
      ? `${base} Os testes que falharam também falham na versão principal, sem a sua tarefa ("Seguir mesmo assim" cuida só deles), mas ${outras.join(", ")} ${outras.length > 1 ? "também falharam" : "também falhou"} — peça mudanças explicando o caminho, ou tente de novo.`
      : `${base} Os testes que falharam também falham na versão principal do projeto, sem a sua tarefa: você pode clicar em "Seguir mesmo assim" (fica anotado na entrega para o time), pedir mudanças ou tentar de novo.`;
  }
  const nota = testes?.comparacao ? ` ${testes.comparacao}` : "";
  return `${base}${nota} Isso costuma pedir uma decisão sua — peça mudanças explicando o caminho, ou tente de novo.`;
}

/** "A verificação Testes não terminou dentro do limite de 30 minutos…" (só estouro de tempo). */
function mensagemSoTempo(falhas: GateResult[]): string {
  const nomes = falhas.map((g) => g.name).join(", ");
  const limite = Math.max(...falhas.map((g) => g.durationMs));
  const plural = falhas.length > 1;
  return (
    `${plural ? "As verificações" : "A verificação"} ${nomes} não ${plural ? "terminaram" : "terminou"} dentro do limite de ` +
    `${duracaoLegivel(limite)} e ${plural ? "foram interrompidas" : "foi interrompida"}. Nenhum teste falhou por causa disso: ` +
    "foi só o tempo."
  );
}

/**
 * Preview confiável (tasks com UI): o AGENTE prepara o ambiente do espaço (env,
 * docker, migrations), o Inhouse sobe o preview gerenciado e o agente EXERCITA as
 * rotas via curl e corrige os erros de runtime — o usuário só vê o preview no
 * "Seu teste", já funcionando. Roda no fim das verificações (gates já passaram).
 */
async function runPreviewCheck(taskId: string): Promise<boolean> {
  const task = store.getTask(taskId);
  if (!task) return false;
  const project = store.getProject(task.projectId);

  // Sem UI (ou sem projeto): não há tela para preparar — direto pro teste.
  if (!project || !temUi(task.worktreePath)) {
    sistema(taskId, "Tudo verificado.");
    patch(taskId, { verificacoesPendentes: undefined });
    pousarTeste(taskId);
    return true;
  }

  sistema(taskId, "Preparando o preview e conferindo as telas antes do seu teste…");
  // Começa do zero: um skill-gate com {previewUrl} pode ter subido um preview
  // antes; sem isto, o attemptStart abaixo deixaria aquele processo órfão.
  await stopPreview(taskId);
  const gate = createPreviewSetupGate(taskId);

  // Sobe o preview p/ dar um servidor vivo ao agente, SEM matar em 5xx (o próprio
  // agente vai exercitar e corrigir). Devolve a URL ou null (não lança).
  const subir = async (): Promise<string | null> => {
    const atual = store.getTask(taskId);
    if (!atual || cancelada(taskId)) return null;
    try {
      const url = await attemptStart(atual, project, { verificarSaude: false });
      // Cancelou durante a subida (janela antes de o child entrar no registry): não
      // deixa o preview órfão — derruba o que acabou de subir.
      if (cancelada(taskId)) {
        await stopPreview(taskId);
        return null;
      }
      return url;
    } catch (err) {
      sistema(taskId, `O preview ainda não subiu: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };

  // Uma fase do agente (setup ou exercício), aprendendo a receita que ele descrever.
  const faseAgente = async (prompt: string): Promise<boolean> => {
    const atual = store.getTask(taskId);
    if (!atual || cancelada(taskId)) return false;
    const r = await runPhase({
      taskId,
      cwd: atual.worktreePath,
      prompt,
      permissionMode: "acceptEdits",
      resume: atual.claudeSessionId,
      canUseTool: gate,
      maxTurns: 40,
      // Ciclo MECÂNICO da esteira no comando do preview: reiniciar fica OFF.
      ...previewPhaseOpts(taskId, { reiniciar: false }),
    });
    if (cancelada(taskId)) return false;
    if (r.sessionId) store.updateTask(taskId, { claudeSessionId: r.sessionId });
    aprenderReceita(project.id, r.finalText);
    return r.success;
  };

  // 1) Setup: o agente prepara o ambiente (env, docker) sem rodar o server.
  await faseAgente(previewSetupPrompt());
  if (cancelada(taskId)) return false;
  if (pausou(taskId)) { await stopPreview(taskId); return false; }

  // 2) Inhouse sobe o preview gerenciado (fonte única da verdade).
  let url = await subir();
  if (!url) {
    await stopPreview(taskId);
    if (!cancelada(taskId)) {
      fail(
        taskId,
        "Não consegui subir o preview deste app para o teste, mesmo depois de preparar o ambiente. Você pode tentar de novo ou pedir mudanças.",
      );
    }
    return false;
  }

  // 3) O agente exercita as rotas com o server no ar e corrige os erros de runtime.
  const cfg = resolvePreviewConfig(project, task.worktreePath);
  await faseAgente(previewExercisePrompt(url, cfg?.healthPaths ?? []));
  if (cancelada(taskId)) return false;
  if (pausou(taskId)) { await stopPreview(taskId); return false; }

  // 4) Confirmação determinística; tolera 1 reinício (frameworks que não recarregam .env).
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    const atualUrl = store.getTask(taskId)?.previewUrl ?? url;
    const saude = await verificarSaude(atualUrl, cfg);
    if (cancelada(taskId)) return false;
    if (saude.ok) {
      sistema(taskId, "Preview no ar e conferido nas telas principais.");
      // Ciclo de verificação saudável REARMA o conserto automático (sem isto,
      // duas falhas antigas desligariam o conserto para o resto da vida da task)
      // e LIMPA o alerta de erro (500 provocados pelo próprio exercício).
      patch(taskId, { previewFixRounds: 0, verificacoesPendentes: undefined });
      const stOk = previewStatus(taskId);
      if (stOk.status === "no_ar" && stOk.url) {
        setPreviewInfo(taskId, { status: "no_ar", url: stOk.url, porta: stOk.porta });
      }
      pousarTeste(taskId);
      return true;
    }
    if (tentativa === 0) {
      sistema(taskId, "Aplicando os ajustes e reconferindo o preview…");
      await stopPreview(taskId);
      url = (await subir()) ?? url;
      if (cancelada(taskId)) return false;
    }
  }

  // Não ficou saudável: não mostramos um preview quebrado — falha com a explicação.
  const saudeFinal = await verificarSaude(store.getTask(taskId)?.previewUrl ?? url, cfg);
  await stopPreview(taskId);
  if (cancelada(taskId)) return false;
  const onde = saudeFinal.rota && saudeFinal.rota !== "/" ? ` na tela "${saudeFinal.rota}"` : "";
  const erro = saudeFinal.status ? ` (erro ${saudeFinal.status})` : "";
  fail(
    taskId,
    `O app subiu, mas ainda apresenta um problema${onde}${erro}. O Claude tentou corrigir mas não conseguiu — veja a explicação acima. Você pode tentar de novo ou pedir mudanças.`,
  );
  return false;
}

/** Pipeline automático inicial: espec → plano → para em aprovação. */
async function pipelineFromEspec(taskId: string): Promise<void> {
  if (!(await ensureEspaco(taskId))) return;
  if (!(await runEspec(taskId))) return;
  await runPlano(taskId);
}

/**
 * Modo Livre: uma tarefa SEM esteira. Sessão única e resumível (acceptEdits +
 * gate de permissão + skills do usuário), conduzida pelas mensagens da pessoa —
 * ela mesma pede /review, /qa, etc. no chat. Sem espec/plano/verificações/porteiras.
 * Ao terminar um turno sem mensagens novas, fica "aguardando" (a vez do usuário);
 * publicar fica liberado a qualquer momento.
 */
async function runLivre(taskId: string, prompt: string): Promise<boolean> {
  const task = store.getTask(taskId);
  if (!task) return false;
  pausaManual.delete(taskId);
  patch(taskId, { step: "execucao", status: "rodando", error: undefined, pausadaManual: undefined, pausadaPorTempo: undefined });

  const extras = drainSteer(taskId);
  const base =
    extras.length > 0
      ? `${prompt}\n\nMensagens que o usuário enviou (leve em conta):\n${extras.map((t) => `- ${t}`).join("\n")}`
      : prompt;
  // Anexos da tarefa entram no prompt (o Read do Claude abre imagens/PDF por caminho).
  const promptFinal = `${base}${anexosBloco(task)}`;

  const r = await runPhase({
    taskId,
    cwd: task.worktreePath,
    prompt: promptFinal,
    permissionMode: "acceptEdits",
    resume: store.getTask(taskId)?.claudeSessionId,
    canUseTool: gateComStatus(taskId),
    // settingSources [user, project] → o usuário pode invocar /review, /qa, etc. direto no chat.
    ...SKILL_PHASE_OPTS,
    // "Roda a aplicação" no modo livre = as tools de preview (reiniciar liberado).
    ...previewPhaseOpts(taskId),
  });

  if (cancelada(taskId)) return false;
  if (r.sessionId) store.updateTask(taskId, { claudeSessionId: r.sessionId });
  if (pausou(taskId)) return false;
  if (!r.success) {
    failOuPausa(taskId, r, "A sessão encontrou um erro. Tente de novo ou mande outra instrução.");
    return false;
  }
  // Mensagens novas chegaram enquanto trabalhava? Mais uma rodada.
  if ((steerQueue.get(taskId)?.length ?? 0) > 0) {
    return runLivre(taskId, "Continue levando em conta as mensagens do usuário abaixo.");
  }
  patch(taskId, { status: "aguardando" });
  return true;
}

// ---------- Porteiras humanas (com auto-avanço quando o workflow as desliga) ----------

/** Avança após a aprovação do plano: detalhamento (fluxo normal) ou execução. */
function avancarAposAprovacao(taskId: string, direto = false): void {
  const t = store.getTask(taskId);
  if (!t) return;
  const proximo = direto ? "execucao" : proximoStep(t, "aprovacao");
  if (proximo === "detalhamento") {
    patch(taskId, { step: "detalhamento", status: "rodando", error: undefined });
    sistema(taskId, "Detalhando o como…");
    fireAndForget(taskId, () => runDetalhamento(taskId));
  } else {
    patch(taskId, { step: "execucao", status: "rodando", gateFixRounds: 0, error: undefined });
    sistema(taskId, "Começando a execução.");
    fireAndForget(taskId, () => runExecucao(taskId, execucaoPrompt(t)));
  }
}

/** Avança após a aprovação do protótipo: execução de verdade. */
function avancarAposPrototipo(taskId: string): void {
  const t = store.getTask(taskId);
  if (!t) return;
  patch(taskId, { step: "execucao", status: "rodando", gateFixRounds: 0, error: undefined });
  sistema(taskId, "Implementando de verdade.");
  fireAndForget(taskId, () => runExecucao(taskId, execucaoPrompt(t)));
}

// ---------- Revisão da engenharia (PR + acompanhamento + ajustes) ----------

/**
 * Fecha um lote de ajustes da revisão: gates baratos do projeto → commit+push
 * no PR + aviso ao time. Gates reprovando → NÃO envia (avisa e mantém as
 * pendências para nova tentativa). Nunca sai da etapa.
 */
async function finalizarAjustesRevisao(taskId: string, voltarPara: Step): Promise<boolean> {
  const task = store.getTask(taskId);
  const project = task ? store.getProject(task.projectId) : undefined;
  if (!task || !project || cancelada(taskId)) return false;

  const results = await runGates(taskId, task.worktreePath, { pastaPrincipal: project.path, baseBranch: project.defaultBranch, cancelado: () => cancelada(taskId), falhaAceita: task.testesFalhaAceita });
  if (cancelada(taskId)) return false;
  const anteriores = (store.getTask(taskId)?.gates ?? []).filter((g) => !results.some((r) => r.name === g.name));
  patch(taskId, { gates: [...results, ...anteriores] });
  const falhasAjuste = results.filter((g) => !g.ok);
  // Testes que também falham na versão principal não são dos ajustes: o PR já
  // está com o time, que revisa — envia com o aviso (senão ficaria travado aqui).
  if (falhasAjuste.length > 0 && falhasAjuste.every((g) => g.falhaNaPrincipal)) {
    sistema(
      taskId,
      "Alguns testes do projeto falharam, mas os mesmos testes também falham na versão principal, sem os ajustes. Enviando os ajustes ao time mesmo assim, com este aviso.",
    );
  } else if (falhasAjuste.length > 0) {
    sistema(
      taskId,
      falhasAjuste.every((g) => g.timedOut)
        ? `${mensagemSoTempo(falhasAjuste)} Ainda NÃO enviei ao time — peça de novo para tentar outra vez.`
        : "Os ajustes quebraram uma verificação do projeto — ainda NÃO enviei ao time. Converse comigo aqui para corrigir e peça de novo.",
    );
    patch(taskId, { step: voltarPara, status: "aguardando" });
    return false;
  }

  try {
    await empurrarAjustesRevisao(task, project);
  } catch (err) {
    sistema(taskId, err instanceof Error ? err.message : "Não foi possível enviar os ajustes ao GitHub.");
    patch(taskId, { step: voltarPara, status: "aguardando" });
    return false;
  }
  patch(taskId, {
    step: voltarPara,
    status: "aguardando",
    revisao: {
      ...(store.getTask(taskId)?.revisao ?? { estado: "aguardando" as const }),
      estado: "aguardando" as const,
      pendencias: [],
      ajustadoEm: new Date().toISOString(),
    },
  });
  sistema(taskId, "✓ Ajustes enviados — o time foi avisado para olhar de novo.");
  return true;
}

/** "Pedir para o Claude ajustar": aplica os apontamentos do time e reenvia. */
async function runAjustesRevisao(taskId: string): Promise<boolean> {
  const task = store.getTask(taskId);
  if (!task || cancelada(taskId)) return false;
  const pendencias = task.revisao?.pendencias ?? [];
  if (pendencias.length === 0) return false;
  const voltarPara = task.step;
  patch(taskId, { status: "rodando", error: undefined });
  sistema(taskId, `Aplicando os ${pendencias.length === 1 ? "ajuste" : `${pendencias.length} ajustes`} que o time pediu…`);

  const r = await runPhase({
    taskId,
    cwd: task.worktreePath,
    prompt: ajustesRevisaoPrompt(pendencias),
    permissionMode: "acceptEdits",
    resume: store.getTask(taskId)?.claudeSessionId,
    canUseTool: createPreviewSetupGate(taskId, gateComStatus(taskId)),
    maxTurns: 40,
    ...previewPhaseOpts(taskId),
  });
  if (cancelada(taskId)) return false;
  if (r.sessionId) store.updateTask(taskId, { claudeSessionId: r.sessionId });
  if (pausou(taskId)) return false;
  if (!r.success) {
    sistema(taskId, "Os ajustes falharam no meio — tente pedir de novo.");
    patch(taskId, { step: voltarPara, status: "aguardando" });
    return false;
  }
  return finalizarAjustesRevisao(taskId, voltarPara);
}

/**
 * 🚀 O merge aconteceu (por você ou pelo time): conclui com a celebração —
 * o momento em que a mudança da pessoa entra no app de verdade.
 */
async function concluirComMerge(taskId: string, por: string, em: string, peloTime: boolean): Promise<void> {
  const task = store.getTask(taskId);
  if (!task || task.status === "concluida") return;
  const project = store.getProject(task.projectId);
  patch(taskId, {
    step: "concluida",
    status: "concluida",
    previewUrl: undefined,
    revisao: {
      ...(task.revisao ?? { estado: "aprovada" as const }),
      estado: "aprovada" as const,
      pendencias: [],
      mergePor: por,
      mergeEm: em,
    },
  });
  sistema(
    taskId,
    peloTime
      ? `🚀 Publicado! A mudança que você criou está no app — merge feito por ${por}.`
      : "🚀 Publicado! A mudança que você criou está no app.",
  );
  if (project) await limparAposMerge(task, project);
  registrarTarefaFinalizada(taskId, "concluida");
  verificarGatilhoAuto();
}

/**
 * Aplica UMA sondagem do PR à tarefa: noticia eventos novos no chat (dedupe
 * por assinatura), atualiza estado/pendências, avança para "publicar" quando
 * aprovada, conclui com festa no merge, e devolve ao teste se o PR fechar
 * sem merge. Exportada para os testes dirigirem estados sem gh real.
 */
export function aplicarSondagem(taskId: string, s: Sondagem): void {
  const task = store.getTask(taskId);
  if (!task || !task.revisao || task.status === "concluida") return;

  // Leu o PR: some o aviso de falha anterior (se cair de novo, avisa de novo).
  const vistos = new Set((task.revisao.vistos ?? []).filter((v) => !v.startsWith("falha-sondagem:")));
  for (const ev of s.eventos) {
    if (vistos.has(ev.chave)) continue;
    vistos.add(ev.chave);
    sistema(taskId, ev.texto);
  }

  if (s.merged) {
    fireAndForget(taskId, () => concluirComMerge(taskId, s.merged!.por, s.merged!.em, true));
    return;
  }
  if (s.fechadoSemMerge) {
    patch(taskId, { step: "teste", status: "aguardando", revisao: undefined });
    sistema(
      taskId,
      "O time fechou a revisão sem publicar. A tarefa voltou para o seu teste — converse aqui para entender o motivo ou ajustar.",
    );
    return;
  }

  const aprovouAgora = s.estado === "aprovada" && task.step === "revisao";
  patch(taskId, {
    revisao: { ...task.revisao, estado: s.estado, pendencias: s.pendencias, vistos: [...vistos].slice(-100) },
    ...(aprovouAgora ? { step: "publicar" as const, status: "aguardando" as const } : {}),
  });
  if (aprovouAgora) {
    sistema(taskId, "Revisão aprovada — clique em Publicar para levar a mudança ao app. 🚀");
  }
}

/**
 * A sondagem não consegue ler o PR (gh ausente, sem login, sem permissão):
 * avisa no chat UMA vez por motivo — sem isso o acompanhamento e as correções
 * automáticas da revisão param em silêncio.
 */
export function avisarFalhaSondagem(taskId: string, falha: FalhaSondagem): void {
  const task = store.getTask(taskId);
  if (!task?.revisao) return;
  const chave = `falha-sondagem:${falha.erro.tipo}`;
  const vistos = task.revisao.vistos ?? [];
  if (vistos.includes(chave)) return;
  patch(taskId, { revisao: { ...task.revisao, vistos: [...vistos, chave].slice(-100) } });
  sistema(
    taskId,
    `⚠ Não consigo acompanhar a revisão no GitHub: ${falha.erro.mensagem} Enquanto isso, os comentários do time não chegam aqui e os ajustes automáticos ficam parados.`,
  );
}

/** Sonda os PRs de todas as tarefas em Revisão/Publicar (uma passada). */
export async function sondarRevisoesPendentes(): Promise<void> {
  if (isFakeModelActive()) return;
  for (const t of store.listTasks()) {
    if ((t.step !== "revisao" && t.step !== "publicar") || t.status !== "aguardando") continue;
    if (!t.revisao || !t.prUrl || t.arquivadaEm) continue;
    const project = store.getProject(t.projectId);
    if (!project?.originUrl) continue;
    try {
      const s = await sondarRevisao(t, project);
      if (s) aplicarSondagem(t.id, s);
    } catch (err) {
      if (err instanceof FalhaSondagem) avisarFalhaSondagem(t.id, err);
      // próxima sondagem tenta de novo
    }
  }
}

/**
 * Liga o relógio da sondagem (chamado pelo index.ts — testes nunca ligam).
 * 60s é suficiente: revisão humana se mede em minutos/horas, não segundos.
 */
export function iniciarSondagemRevisoes(intervaloMs = 60_000): void {
  const timer = setInterval(() => void sondarRevisoesPendentes(), intervaloMs);
  timer.unref();
}

/**
 * Avança após o teste. Projeto com GitHub → etapa REVISÃO (o time olha antes);
 * sem GitHub → direto para "publicar" (SEMPRE humano — nada publica sozinho).
 */
function avancarAposTeste(taskId: string): void {
  const t = store.getTask(taskId);
  const project = t ? store.getProject(t.projectId) : undefined;
  if (project?.originUrl) {
    patch(taskId, { step: "revisao", status: "aguardando", temRevisao: true });
    sistema(
      taskId,
      "Pronto para a revisão — envie para o time de engenharia quando quiser. Nada muda no app até eles aprovarem.",
    );
    return;
  }
  patch(taskId, { step: "publicar", status: "aguardando" });
  sistema(taskId, "Pronto para publicar — clique em Publicar para levar as mudanças ao projeto.");
}

/** Chega na aprovação do plano: espera a pessoa, ou auto-aprova se o workflow desligou a porteira. */
function pousarAprovacao(taskId: string): void {
  const t = store.getTask(taskId);
  if (!t) return;
  if (activeGates(t.projectId).aprovacao) {
    patch(taskId, { step: "aprovacao", status: "aguardando" });
    sistema(taskId, "Plano de produto pronto — revise e aprove.");
  } else {
    sistema(taskId, "Plano pronto — aprovação automática (este workflow não pede a sua revisão aqui).");
    avancarAposAprovacao(taskId);
  }
}

/** Chega na aprovação do protótipo: espera a pessoa, ou auto-aprova se desligada. */
function pousarPrototipoGate(taskId: string): void {
  const t = store.getTask(taskId);
  if (!t) return;
  if (activeGates(t.projectId).aprovacao_prototipo) {
    patch(taskId, { step: "aprovacao_prototipo", status: "aguardando", temPrototipo: true });
    sistema(taskId, "Protótipo pronto — veja o mockup e aprove (ou peça mudanças).");
  } else {
    patch(taskId, { temPrototipo: true });
    sistema(taskId, "Protótipo pronto — aprovação automática; implementando.");
    avancarAposPrototipo(taskId);
  }
}

/** Chega no "Seu teste": espera a pessoa, ou auto-avança para publicar se desligada. */
function pousarTeste(taskId: string): void {
  const t = store.getTask(taskId);
  if (!t) return;
  if (activeGates(t.projectId).teste) {
    patch(taskId, { step: "teste", status: "aguardando" });
  } else {
    sistema(taskId, "Verificações concluídas — teste automático (este workflow não pede o seu teste).");
    avancarAposTeste(taskId);
  }
}

// ---------- API pública da máquina ----------

/** Cria a tarefa, prepara o espaço e dispara o pipeline automático (espec → plano). */
export async function startTask(
  projectId: string,
  title: string,
  description: string,
  anexos?: TaskAnexo[],
  modo: "esteira" | "livre" = "esteira",
): Promise<Task> {
  const project = store.getProject(projectId);
  if (!project) throw new Error("Projeto não encontrado.");

  const now = new Date().toISOString();
  // Livre nasce direto no passo de execução (sem espec/plano); a esteira começa na espec.
  const passoInicial: Step = modo === "livre" ? "execucao" : "espec";
  const task: Task = {
    id: store.newId(),
    projectId,
    ...(modo === "livre" ? { modo } : {}),
    title,
    description,
    step: passoInicial,
    status: "rodando",
    // Projeto com GitHub → a esteira desta task tem a etapa Revisão (o pino
    // aparece desde o início; a etapa em si só chega depois do Seu teste).
    ...(modo !== "livre" && project.originUrl ? { temRevisao: true } : {}),
    espaco: store.nextEspaco(projectId),
    // Preenchidos logo abaixo por ensureEspaco (se falhar, a tarefa fica "falhou" e dá retry).
    branch: "",
    worktreePath: "",
    gates: [],
    gateFixRounds: 0,
    ...(anexos && anexos.length > 0 ? { anexos } : {}),
    historico: [{ step: passoInicial, inicio: now }],
    createdAt: now,
    updatedAt: now,
  };
  store.addTask(task);
  broadcast({ type: "task_updated", task });
  usuario(task.id, description);
  if (anexos && anexos.length > 0) {
    sistema(task.id, `Arquivos anexados: ${anexos.map((a) => a.nome).join(", ")}.`);
  }
  if (modo === "livre") {
    sistema(task.id, "Modo livre: eu conduzo direto pelo que você pedir — sem plano nem porteiras. Peça /review, /qa etc. quando quiser, e publique quando estiver pronto.");
  }

  const ok = await ensureEspaco(task.id);
  if (ok) {
    fireAndForget(task.id, () => (modo === "livre" ? runLivre(task.id, description) : pipelineFromEspec(task.id)));
  }
  const atual = store.getTask(task.id);
  if (!atual) throw new Error("Tarefa não encontrada.");
  return atual;
}

/**
 * Setup guiado do repositório: uma tarefa especial (kind "preparacao") que roda
 * UMA fase no checkout PRINCIPAL do projeto (não num espaço) — sem esteira e sem
 * PR. Instala o do projeto, orienta o de sistema, e marca o projeto como pronto.
 */
export async function startPreparacao(projectId: string): Promise<Task> {
  const project = store.getProject(projectId);
  if (!project) throw new Error("Projeto não encontrado.");
  // Uma preparação em andamento já basta.
  const emAndamento = store
    .listTasks()
    .find((t) => t.projectId === projectId && t.kind === "preparacao" && t.status === "rodando");
  if (emAndamento) return emAndamento;

  const now = new Date().toISOString();
  const task: Task = {
    id: store.newId(),
    projectId,
    kind: "preparacao",
    title: "Preparar o projeto",
    description: "Preparar o ambiente do projeto para uso",
    step: "execucao",
    status: "rodando",
    espaco: 0,
    branch: project.defaultBranch,
    worktreePath: project.path, // roda no checkout principal
    gates: [],
    gateFixRounds: 0,
    historico: [{ step: "execucao" as Step, inicio: now }],
    createdAt: now,
    updatedAt: now,
  };
  store.addTask(task);
  broadcast({ type: "task_updated", task });
  sistema(task.id, "Preparando o projeto — auditando o que falta e instalando o que dá.");
  fireAndForget(task.id, () => runPreparacao(task.id));
  return task;
}

async function runPreparacao(taskId: string): Promise<boolean> {
  const task = store.getTask(taskId);
  if (!task) return false;
  patch(taskId, { step: "execucao", status: "rodando", error: undefined });

  // De propósito roda no checkout PRINCIPAL (não num worktree): preparar o
  // ambiente (instalar deps, copiar .env) SÓ faz sentido no próprio projeto.
  // acceptEdits libera as edições de arquivo; Bash continua com porteira de
  // permissão. É um clone gerenciado pelo Inhouse (git recupera), não a cópia
  // de trabalho de dev da pessoa.
  const r = await runPhase({
    taskId,
    cwd: task.worktreePath,
    // Orientações da pessoa (ex.: contorno após uma falha) entram no prompt.
    prompt: (() => {
      const extras = drainSteer(taskId);
      return extras.length > 0
        ? `${preparacaoPrompt()}\n\nMensagens que o usuário enviou (leve em conta):\n${extras.map((m) => `- ${m}`).join("\n")}`
        : preparacaoPrompt();
    })(),
    permissionMode: "acceptEdits",
    resume: store.getTask(taskId)?.claudeSessionId,
    canUseTool: gateComStatus(taskId),
    ...previewPhaseOpts(taskId),
  });

  if (cancelada(taskId)) return false;
  if (r.sessionId) store.updateTask(taskId, { claudeSessionId: r.sessionId });
  if (!r.success) {
    failOuPausa(taskId, r, "A preparação falhou. Tente de novo.");
    return false;
  }

  await arrumarAposPreparacao(taskId);
  patch(taskId, { step: "concluida", status: "concluida" });
  if (parsePreparado(r.finalText)) {
    const p = store.updateProject(task.projectId, { preparado: new Date().toISOString() });
    broadcast({ type: "project_updated", project: p });
    sistema(taskId, "Projeto preparado — já dá para criar tarefas.");
  } else {
    sistema(taskId, "Preparação concluída, mas ainda falta algo (veja o resumo acima). Rode de novo depois de resolver.");
  }
  return true;
}

/**
 * A preparação roda na pasta principal e deixa rastros (lockfile novo, .env
 * copiado). Sem arrumar, a pasta ficava suja para sempre e o publish recusava.
 * Segredos/gerados → ignorados localmente (.git/info/exclude, nunca commitados);
 * o resto, em app sem origin → commit "Preparação do InHouse". Em repo com
 * origin só ignora: o main local não ganha commits que o GitHub não tem (o
 * Caminho A publica por PR a partir do espaço e não olha a pasta principal).
 * Melhor esforço: a preparação já deu certo, e o publish tem a mesma rede.
 */
async function arrumarAposPreparacao(taskId: string): Promise<void> {
  const task = store.getTask(taskId);
  const project = task && store.getProject(task.projectId);
  if (!task || !project || isFakeModelActive()) return;
  try {
    // Mesmo lock do publish/createEspaco: uma operação git por vez no repo.
    const g = await withProjectLock(project.id, async () => {
      if (project.originUrl) {
        await protegerArquivosLocais(project.path);
        return null;
      }
      return guardarPendencias(project.path, "Preparação do InHouse");
    });
    if (g) sistema(taskId, `Salvei no histórico do projeto o que a preparação mudou (${listaCurta(g.arquivos)}).`);
  } catch {
    // o publish tenta de novo antes de juntar as mudanças
  }
}

/** Aplica uma ação humana, validando a transição pelo passo/status atual. */
export async function applyAction(taskId: string, action: TaskAction): Promise<Task> {
  const task = store.getTask(taskId);
  if (!task) throw new Error("Tarefa não encontrada.");

  switch (action.action) {
    case "approve_plan": {
      if (!(task.step === "aprovacao" && task.status === "aguardando")) {
        throw new Error("Esta tarefa não está aguardando a aprovação do plano.");
      }
      sistema(taskId, action.direto ? "Plano aprovado — indo direto pra execução." : "Plano aprovado.");
      avancarAposAprovacao(taskId, action.direto);
      break;
    }

    case "approve_prototype": {
      if (!(task.step === "aprovacao_prototipo" && task.status === "aguardando")) {
        throw new Error("Esta tarefa não está aguardando a aprovação do protótipo.");
      }
      sistema(taskId, "Protótipo aprovado.");
      avancarAposPrototipo(taskId);
      break;
    }

    case "set_design": {
      // Só antes do detalhamento: depois dele o fluxo (design/protótipo) já foi escolhido.
      const travado = ["detalhamento", "prototipo", "aprovacao_prototipo", "execucao", "verificacoes", "teste", "publicar", "concluida"].includes(task.step);
      if (travado) throw new Error("O design/protótipo já foi decidido nesta etapa.");
      patch(taskId, { design: action.valor });
      sistema(
        taskId,
        action.valor === "nao"
          ? "Design e protótipo DESLIGADOS nesta tarefa."
          : action.valor === "sim"
            ? "Design e protótipo LIGADOS nesta tarefa."
            : "Design/protótipo no automático (decide pela natureza da tarefa).",
      );
      break;
    }

    case "request_changes": {
      const msg = action.message?.trim();
      if (!msg) throw new Error("Escreva o que você quer mudar.");
      if (task.step === "aprovacao" && task.status === "aguardando") {
        usuario(taskId, msg);
        patch(taskId, { step: "plano", status: "rodando", error: undefined });
        fireAndForget(taskId, () => runPlano(taskId, msg));
      } else if (task.step === "aprovacao_prototipo" && task.status === "aguardando") {
        usuario(taskId, msg);
        patch(taskId, { step: "prototipo", status: "rodando", error: undefined });
        fireAndForget(taskId, () => runPrototipo(taskId, msg));
      } else if (task.step === "teste" && task.status === "aguardando") {
        usuario(taskId, msg);
        patch(taskId, { step: "execucao", status: "rodando", gateFixRounds: 0, error: undefined });
        // Recado no Seu teste = conversa/steering: se o agente não mexer em código,
        // volta pro teste sem re-rodar as verificações (não perde a resposta, não gasta minutos).
        // O agente recebe o estado do preview (URL/logs) e o gate de preview
        // (curl localhost auto-aprovado); mudança pequena → verificação LEVE
        // (gates do projeto + saúde do preview vivo, sem derrubar o iframe).
        const st = previewStatus(taskId);
        const ctx = {
          url: st.url,
          status: st.status,
          ...(st.status === "problema" ? { logsTail: lastLines(previewLogs(taskId), 40) } : {}),
        };
        fireAndForget(taskId, () =>
          runExecucao(taskId, changesPrompt(msg, ctx), {
            pularVerificacaoSemEdicao: true,
            verificacaoLeve: true,
            gate: createPreviewSetupGate(taskId, gateComStatus(taskId)),
          }),
        );
      } else if (task.status === "falhou" && !task.pausadaManual) {
        // CONTORNO em QUALQUER falha: a mensagem re-roda o passo certo com a
        // orientação da pessoa — ninguém fica refém do "Tentar de novo".
        usuario(taskId, msg);
        if (task.step === "espec") {
          // A espec nasce da descrição: a observação vira parte do pedido.
          store.updateTask(taskId, {
            description: `${task.description}\n\n[Observação do usuário após uma falha]: ${msg}`,
          });
          patch(taskId, { step: "espec", status: "rodando", error: undefined, pausadaPorTempo: undefined });
          fireAndForget(taskId, () => pipelineFromEspec(taskId));
        } else if (task.step === "plano") {
          patch(taskId, { step: "plano", status: "rodando", error: undefined, pausadaPorTempo: undefined });
          fireAndForget(taskId, () => runPlano(taskId, msg));
        } else if (task.step === "detalhamento") {
          // O detalhamento não recebe feedback direto: a orientação entra na fila
          // e é consumida na execução (o passo re-roda agora).
          const q = steerQueue.get(taskId) ?? [];
          q.push(msg);
          steerQueue.set(taskId, q);
          patch(taskId, { step: "detalhamento", status: "rodando", error: undefined, pausadaPorTempo: undefined });
          fireAndForget(taskId, () => runDetalhamento(taskId));
        } else if (task.step === "prototipo") {
          patch(taskId, { step: "prototipo", status: "rodando", error: undefined, pausadaPorTempo: undefined });
          fireAndForget(taskId, () => runPrototipo(taskId, msg));
        } else if (task.kind === "preparacao") {
          // Preparação roda no checkout PRINCIPAL com prompt próprio — a
          // orientação entra na fila e o passo re-roda agora.
          const q = steerQueue.get(taskId) ?? [];
          q.push(msg);
          steerQueue.set(taskId, q);
          patch(taskId, { status: "rodando", error: undefined, pausadaPorTempo: undefined });
          fireAndForget(taskId, () => runPreparacao(taskId));
        } else {
          // execução/verificações — e falhas em passos humanos (ex.: publicar com
          // conflito): volta pra execução com a orientação; mudança pequena segue
          // o caminho leve (sem derrubar preview nem re-rodar a esteira inteira).
          const leve = isHumanStep(task.step);
          patch(taskId, { step: "execucao", status: "rodando", gateFixRounds: 0, error: undefined, pausadaPorTempo: undefined });
          fireAndForget(taskId, () =>
            runExecucao(taskId, changesPrompt(msg), leve ? { pularVerificacaoSemEdicao: true, verificacaoLeve: true } : {}),
          );
        }
      } else {
        throw new Error("Esta tarefa não está num ponto em que dá para pedir mudanças.");
      }
      break;
    }

    case "approve_test": {
      if (!(task.step === "teste" && task.status === "aguardando")) {
        throw new Error("Esta tarefa não está aguardando o seu teste.");
      }
      // Mudanças da conversa ainda sem verificação: rodam AGORA (porteira de
      // segurança), sem derrubar o preview; verdes → segue para publicar.
      if (task.verificacoesPendentes) {
        sistema(taskId, "Teste aprovado — rodando as verificações das mudanças da conversa antes de seguir…");
        fireAndForget(taskId, () => runVerificacaoLeve(taskId, { depois: "publicar" }));
        break;
      }
      sistema(taskId, "Teste aprovado.");
      avancarAposTeste(taskId);
      break;
    }

    case "rodar_verificacoes": {
      if (!(task.step === "teste" && task.status === "aguardando" && task.verificacoesPendentes)) {
        throw new Error("Não há verificações pendentes para rodar agora.");
      }
      fireAndForget(taskId, () => runVerificacaoLeve(taskId, { depois: "teste" }));
      break;
    }

    case "enviar_revisao": {
      if (!(task.step === "revisao" && task.status === "aguardando" && !task.revisao)) {
        throw new Error("Esta tarefa não está pronta para ir à revisão.");
      }
      const project = store.getProject(task.projectId);
      if (!project) throw new Error("O projeto desta tarefa não foi encontrado.");
      patch(taskId, { status: "rodando", error: undefined });
      try {
        const { prUrl, erro } = await enviarParaRevisao(task, project);
        if (!prUrl) {
          // Sem PR não há "Ver no GitHub" nem acompanhamento da revisão: falha
          // VISÍVEL com o motivo (sem gh, sem login, sem permissão de escrita),
          // e "Tentar de novo" volta a aguardar o envio.
          fail(
            taskId,
            `A branch subiu, mas o Pull Request não abriu. ${erro?.mensagem ?? "Tente enviar de novo em instantes."}`,
          );
          break;
        }
        patch(taskId, {
          status: "aguardando",
          prUrl,
          revisao: { estado: "aguardando", pendencias: [], vistos: [] },
        });
        sistema(
          taskId,
          "📤 Enviado para revisão — o time foi avisado. Você acompanha tudo por aqui (e o preview segue no ar, se quiser continuar testando).",
        );
        // Primeira sondagem logo depois (o relógio de 60s cobre as seguintes).
        const t = setTimeout(() => void sondarRevisoesPendentes(), 15_000);
        t.unref();
      } catch (err) {
        fail(taskId, err instanceof Error ? err.message : "Não foi possível enviar para a revisão.");
      }
      break;
    }

    case "ajustar_revisao": {
      const podeAjustar =
        (task.step === "revisao" || task.step === "publicar") &&
        task.status === "aguardando" &&
        (task.revisao?.pendencias?.length ?? 0) > 0;
      if (!podeAjustar) {
        throw new Error("Não há apontamentos do time para ajustar agora.");
      }
      fireAndForget(taskId, () => runAjustesRevisao(taskId));
      break;
    }

    case "set_esforco": {
      const nivel = action.nivel as EsforcoNivel;
      if (!ESFORCO_NIVEIS.includes(nivel)) throw new Error("Nível de esforço inválido.");
      if (task.esforco === nivel) break;
      patch(taskId, { esforco: nivel });
      sistema(taskId, `Esforço desta tarefa: ${ESFORCO_LABEL[nivel]} — vale a partir do próximo passo.`);
      break;
    }

    case "set_modo": {
      if (action.modo !== "esteira" && action.modo !== "livre") throw new Error("Modo inválido.");
      if (task.kind === "preparacao") throw new Error("A preparação do projeto não muda de modo.");
      if (task.status === "concluida" || task.status === "cancelada" || task.arquivadaEm) {
        throw new Error("Esta tarefa já foi finalizada.");
      }
      if (task.status === "rodando") {
        throw new Error("Espere o Claude terminar este passo (ou clique em ■ para parar) antes de mudar o modo.");
      }
      const atualModo = task.modo ?? "esteira";
      if (atualModo === action.modo) break;

      pausaManual.delete(taskId);
      steerQueue.delete(taskId);
      if (action.modo === "livre") {
        // Esteira → Livre: as etapas deixam de valer; a pessoa conduz pelo chat.
        // Funciona em qualquer etapa PARADA — inclusive numa falha (contorno) e
        // nas porteiras. Espaço, sessão e trabalho feito ficam.
        patch(taskId, {
          modo: "livre",
          step: "execucao",
          status: "aguardando",
          error: undefined,
          pausadaManual: undefined,
          pausadaPorTempo: undefined,
          aguardandoPedido: undefined,
        });
        sistema(
          taskId,
          "Você mudou esta tarefa para o modo Livre. As etapas deixaram de valer — é só dizer o que fazer. O plano e o que já foi executado continuam valendo como contexto.",
        );
      } else {
        // Livre → Com etapas: NADA roda agora — o próximo pedido do chat vira a
        // descrição e entra em espec → plano → aprovação (mesmo espaço/sessão).
        patch(taskId, {
          modo: "esteira",
          step: "execucao",
          status: "aguardando",
          error: undefined,
          pausadaManual: undefined,
          pausadaPorTempo: undefined,
          aguardandoPedido: true,
        });
        sistema(
          taskId,
          "Você mudou esta tarefa para o modo Com etapas. Escreva o próximo pedido — ele vira o plano para a sua aprovação.",
        );
      }
      break;
    }

    case "fix_preview": {
      // Conserto do preview pedido pela PESSOA (botão da UI): sem cap/debounce —
      // é um pedido explícito. Vale nas porteiras de teste/publicar e no modo livre.
      const emPorteira =
        (task.step === "teste" || task.step === "publicar") && task.status === "aguardando";
      const livreOcioso = task.modo === "livre" && task.status === "aguardando";
      if (!emPorteira && !livreOcioso) {
        throw new Error("Espere a tarefa parar (no seu teste ou no modo livre) para pedir o conserto do preview.");
      }
      // `descricao` pode vir do detector (linha de log) ou do alerta — vai como
      // CAUSA do conserto, nunca como balão de "usuário" no chat (a pessoa não
      // digitou aquilo).
      const alerta = store.getTask(taskId)?.preview?.alerta;
      const rota = action.rota?.trim() || alerta?.rota || store.getTask(taskId)?.preview?.erro?.rota;
      const detalhe =
        action.descricao?.trim() ||
        alerta?.detalhe ||
        store.getTask(taskId)?.preview?.erro?.detalhe ||
        store.getTask(taskId)?.preview?.erro?.msg ||
        "A pessoa reportou que o preview está com problema.";
      const voltarPara = task.step;
      fireAndForget(taskId, () =>
        runConsertoPreview(
          taskId,
          { origem: "usuario", detalhe, ...(rota ? { rota } : {}) },
          task.modo === "livre" ? {} : { voltarPara },
        ),
      );
      break;
    }

    case "publish": {
      // Modo livre: publica quando quiser (desde que não esteja no meio de uma resposta).
      if (task.modo === "livre") {
        if (task.status !== "aguardando") {
          throw new Error("Espere o Claude terminar a resposta atual para publicar.");
        }
      } else if (!(task.step === "publicar" && task.status === "aguardando")) {
        throw new Error("Esta tarefa ainda não está pronta para publicar.");
      }
      const project = store.getProject(task.projectId);
      if (!project) throw new Error("O projeto desta tarefa não foi encontrado.");
      // Revisão aprovada (projeto com GitHub): publicar = MERGE do PR + festa.
      if (task.modo !== "livre" && task.temRevisao && task.revisao && project.originUrl) {
        patch(taskId, { status: "rodando", error: undefined });
        try {
          await mergeRevisao(task, project);
          await concluirComMerge(taskId, "você", new Date().toISOString(), false);
        } catch (err) {
          fail(taskId, err instanceof Error ? err.message : "Não foi possível publicar. Tente de novo.");
        }
        break;
      }
      patch(taskId, { status: "rodando", error: undefined });
      try {
        const { prUrl } = await publishTask(task, project, action.createPr ?? false);
        patch(taskId, {
          step: "concluida",
          status: "concluida",
          previewUrl: undefined,
          ...(prUrl ? { prUrl } : {}),
        });
        sistema(
          taskId,
          prUrl ? `Publicado no projeto! Pull request: ${prUrl}` : "Publicado no projeto com sucesso.",
        );
        registrarTarefaFinalizada(taskId, "concluida");
        verificarGatilhoAuto();
      } catch (err) {
        fail(taskId, err instanceof Error ? err.message : "Não foi possível publicar. Tente de novo.");
      }
      break;
    }

    case "retry": {
      if (task.status !== "falhou") {
        throw new Error("Só dá para tentar de novo quando a tarefa falhou.");
      }
      pausaManual.delete(taskId); // "Retomar" após pausa cai aqui; não deixa flag pendente
      if (aguardaGente(task.step)) {
        // Falha num passo humano ou na Revisão (ex.: publish/envio ao GitHub
        // falhou ou o server reiniciou):
        // volta a aguardar a ação da pessoa.
        patch(taskId, { status: "aguardando", error: undefined, pausadaPorTempo: undefined, pausadaManual: undefined });
        sistema(taskId, "Pronto — a tarefa voltou a aguardar a sua ação.");
      } else if (
        task.step === "espec" ||
        task.step === "plano" ||
        task.step === "detalhamento" ||
        task.step === "prototipo"
      ) {
        patch(taskId, { status: "rodando", error: undefined, pausadaPorTempo: undefined, pausadaManual: undefined });
        fireAndForget(taskId, () => {
          if (task.step === "espec") return pipelineFromEspec(taskId);
          if (task.step === "plano") return runPlano(taskId);
          if (task.step === "detalhamento") return runDetalhamento(taskId);
          return runPrototipo(taskId);
        });
      } else if (task.step === "execucao") {
        // Zera as rodadas de correção: sem isso, um gate com erro determinístico
        // falharia de novo na hora, sem nenhuma tentativa de auto-correção.
        patch(taskId, { status: "rodando", gateFixRounds: 0, error: undefined, pausadaPorTempo: undefined, pausadaManual: undefined });
        fireAndForget(taskId, () =>
          task.kind === "preparacao"
            ? runPreparacao(taskId)
            : task.modo === "livre"
              ? runLivre(taskId, task.description)
              : runExecucao(taskId, execucaoPrompt(task)),
        );
      } else if (task.step === "verificacoes") {
        patch(taskId, { status: "rodando", gateFixRounds: 0, error: undefined, pausadaPorTempo: undefined, pausadaManual: undefined });
        fireAndForget(taskId, () => runVerificacoes(taskId));
      } else {
        throw new Error("Este passo não pode ser re-executado.");
      }
      break;
    }

    case "aceitar_falha_principal": {
      const testes = (task.gates ?? []).find((g) => g.name === "Testes" && !g.ok && g.falhaNaPrincipal);
      if (task.status !== "falhou" || task.step !== "verificacoes" || !testes) {
        throw new Error("Só dá para seguir assim quando a verificação dos testes falhou com uma falha que também existe na versão principal.");
      }
      const aceito: GateResult = {
        ...testes,
        ok: true,
        falhaNaPrincipal: undefined,
        errosSoNaTarefa: undefined,
        testesInstaveis: undefined,
        comparacao: undefined,
        ressalva: RESSALVA_ACEITA,
        output: [
          "A pessoa escolheu seguir mesmo assim: estes testes também falham na versão principal do projeto, sem as mudanças da tarefa.",
          MARCA_SAIDA_ORIGINAL,
          testes.output ?? "",
        ].join("\n"),
      };
      const nomesProjeto = new Set(["TypeScript", "Lint", "Testes"]);
      const doProjeto = (task.gates ?? []).filter((g) => nomesProjeto.has(g.name)).map((g) => (g === testes ? aceito : g));
      pausaManual.delete(taskId);
      patch(taskId, {
        testesFalhaAceita: [...new Set([...(task.testesFalhaAceita ?? []), ...(testes.errosSoNaTarefa ?? [])])],
        gates: (task.gates ?? []).map((g) => (g === testes ? aceito : g)),
        status: "rodando",
        gateFixRounds: 0,
        error: undefined,
        pausadaPorTempo: undefined,
        pausadaManual: undefined,
      });
      broadcast({ type: "gate_result", taskId, gate: aceito });
      sistema(
        taskId,
        "Você escolheu seguir mesmo assim: os testes que falham também falham na versão principal do projeto (não foi a sua tarefa). Isso fica anotado na entrega para o time saber. Seguindo…",
      );
      // Preview no ar (a falha veio da verificação rápida do "Seu teste"): não derruba.
      const manterPreview = previewStatus(taskId).status === "no_ar";
      fireAndForget(taskId, () => runVerificacoes(taskId, { gatesDoProjeto: doProjeto, manterPreview }));
      break;
    }

    case "auto_mode": {
      if (task.status === "concluida" || task.status === "cancelada") {
        throw new Error("Esta tarefa já foi finalizada.");
      }
      patch(taskId, { autoAprovar: action.on });
      sistema(
        taskId,
        action.on
          ? "Modo auto LIGADO — as próximas ações serão permitidas sem perguntar (tudo fica registrado aqui)."
          : "Modo auto desligado — ações sensíveis voltam a pedir sua permissão.",
      );
      if (action.on) {
        // Pedidos já na fila também são liberados.
        for (const pr of store.listPermissions().filter((pr) => pr.taskId === taskId)) {
          resolvePermission(pr.id, true);
        }
      }
      break;
    }

    case "plano_rapido": {
      if (!(task.step === "plano" && task.status === "rodando")) {
        throw new Error("Só dá para ir direto ao plano enquanto ele está sendo montado.");
      }
      planoDireto.add(taskId);
      abortPhase(taskId); // interrompe a review em andamento agora
      sistema(taskId, "Pedido recebido — pulando os reviews e indo direto ao plano.");
      break;
    }

    case "pause": {
      // Só passos AUTOMÁTICOS em andamento têm o que interromper. (publicar chega a
      // "rodando" durante o merge, mas não é uma fase do Claude — não dá para pausar.)
      if (task.status !== "rodando" || isHumanStep(task.step) || task.step === "publicar") {
        throw new Error("Só dá para pausar enquanto o Claude está trabalhando neste passo.");
      }
      // Sinaliza a pausa ANTES de abortar (espelha o cancel): quem estiver em
      // runPhase vê o pedido e aterrissa em "pausado" (retomável) — não em "falhou".
      pausaManual.add(taskId);
      if (!abortPhase(taskId)) {
        pausaManual.delete(taskId);
        throw new Error("Não há nada em execução para pausar agora. Tente de novo em instantes.");
      }
      // Resolve pedidos de permissão pendentes para não deixar cards órfãos.
      finishAllForTask(taskId, "Passo pausado — pedido cancelado. Retome quando quiser.");
      sistema(taskId, "Pausando o passo… o Claude para em instantes e a tarefa fica pronta pra retomar.");
      break;
    }

    case "arquivar": {
      const terminal =
        task.status === "concluida" || task.status === "cancelada" || task.status === "falhou";
      if (!terminal) {
        throw new Error("Só dá para arquivar tarefas finalizadas. Cancele a tarefa antes, se precisar.");
      }
      if (!task.arquivadaEm) {
        patch(taskId, { arquivadaEm: new Date().toISOString() });
        await stopPreview(taskId);
        const project = store.getProject(task.projectId);
        // NUNCA remove o worktree de uma preparação: ela roda no checkout PRINCIPAL
        // (worktreePath === project.path); removeEspaco apagaria o projeto inteiro.
        if (project && task.kind !== "preparacao" && task.worktreePath !== project.path) {
          // Libera o espaço em disco; a branch (e o PR, se houver) ficam.
          // O worktree pode já não existir (ex.: tarefa publicada) — removeEspaco tolera.
          try {
            await removeEspaco(project, task.worktreePath, { keepBranch: true });
          } catch {
            // melhor esforço
          }
        }
        sistema(taskId, "Tarefa arquivada. O espaço foi liberado; a branch e o histórico ficam.");
      }
      break;
    }

    case "desarquivar": {
      if (!task.arquivadaEm) throw new Error("Esta tarefa não está arquivada.");
      patch(taskId, { arquivadaEm: undefined });
      sistema(taskId, "Tarefa desarquivada.");
      break;
    }

    case "cancel": {
      if (task.status === "concluida" || task.status === "cancelada") {
        throw new Error("Esta tarefa já foi finalizada.");
      }
      const motivo = action.motivo?.trim() || undefined;
      if (motivo) usuario(taskId, `Motivo do cancelamento: ${motivo}`);
      steerQueue.delete(taskId);
      pausaManual.delete(taskId);
      // Marca cancelada ANTES de abortar: quem estiver no meio de runPhase vê
      // o status novo e não sobrescreve com "falhou".
      patch(taskId, { status: "cancelada" });
      // Encerra a sessão do Claude em andamento (mata o processo filho) e
      // resolve os pedidos de permissão pendentes (não ficam órfãos na UI).
      abortPhase(taskId);
      finishAllForTask(taskId);
      await stopPreview(taskId);
      // O espaço fica no disco para inspeção (decisão da arquitetura).
      sistema(taskId, "Tarefa cancelada. O que já foi feito fica guardado no espaço da tarefa.");
      registrarTarefaFinalizada(taskId, "cancelada", motivo);
      verificarGatilhoAuto();
      break;
    }
  }

  const atual = store.getTask(taskId);
  if (!atual) throw new Error("Tarefa não encontrada.");
  return atual;
}

/**
 * Steering: mensagem do usuário durante a execução. Sempre vai para o transcript;
 * se a execução está em andamento, entra na fila e é enviada no próximo resume.
 */
export async function steer(taskId: string, text: string, anexos?: TaskAnexo[]): Promise<void> {
  const task = store.getTask(taskId);
  if (!task) throw new Error("Tarefa não encontrada.");
  const msg = text.trim();
  if (!msg) throw new Error("Escreva uma mensagem.");
  usuario(taskId, msg);

  // Anexos entram no acervo da tarefa (ficam acessíveis) e no texto que vai pro Claude.
  let msgFila = msg;
  if (anexos && anexos.length > 0) {
    const t2 = store.updateTask(taskId, { anexos: [...(task.anexos ?? []), ...anexos] });
    broadcast({ type: "task_updated", task: t2 });
    sistema(taskId, `Arquivos anexados: ${anexos.map((a) => a.nome).join(", ")}.`);
    msgFila = `${msg}\nArquivos anexados pelo usuário (leia com a ferramenta Read — abre imagens e PDFs): ${anexos
      .map((a) => `${a.nome} → ${a.path}`)
      .join("; ")}`;
  }

  // Modo livre: rodando → enfileira (a rodada atual consome no próximo ciclo);
  // ocioso/pausado/falhou → começa (ou retoma) um turno já com a mensagem.
  if (task.modo === "livre") {
    if (task.status === "rodando") {
      const q = steerQueue.get(taskId) ?? [];
      q.push(msgFila);
      steerQueue.set(taskId, q);
    } else if (task.status !== "concluida" && task.status !== "cancelada") {
      fireAndForget(taskId, () => runLivre(taskId, msgFila));
    }
    return;
  }

  // Trocou de Livre para Com etapas: o PRÓXIMO pedido é este — vira a descrição
  // e inicia a esteira (espec → plano → aprovação), no mesmo espaço e sessão.
  if (task.aguardandoPedido) {
    patch(taskId, {
      aguardandoPedido: undefined,
      description: msg,
      step: "espec",
      status: "rodando",
      error: undefined,
      gates: [],
      gateFixRounds: 0,
    });
    fireAndForget(taskId, async () => {
      if (!(await ensureEspaco(taskId))) return;
      if (!(await runEspec(taskId))) return;
      await runPlano(taskId);
    });
    return;
  }

  // PORTEIRA VIVA: tarefa parada numa porteira (ou numa falha elegível) → a
  // mensagem abre um turno de CONVERSA — pergunta vira resposta; a esteira só
  // se move se o agente de fato trabalhar (transição por ação).
  if (tipoDaPorteira(task)) {
    fireAndForget(taskId, () => runPorteiraChat(taskId, msgFila));
    return;
  }

  // Preparação falhada: a mensagem re-roda a preparação levando a orientação
  // no prompt (a preparação tem prompt próprio e roda no checkout principal).
  if (task.kind === "preparacao" && task.status === "falhou" && !task.pausadaManual) {
    const fila = steerQueue.get(taskId) ?? [];
    fila.push(msgFila);
    steerQueue.set(taskId, fila);
    patch(taskId, { status: "rodando", error: undefined, pausadaPorTempo: undefined });
    fireAndForget(taskId, () => runPreparacao(taskId));
    return;
  }

  // Exceção documentada: falha de ESPEC não tem sinal natural de trabalho — a
  // mensagem re-roda a espec com a observação incorporada (contorno direto).
  if (task.status === "falhou" && !task.pausadaManual && task.step === "espec") {
    store.updateTask(taskId, {
      description: `${task.description}\n\n[Observação do usuário após uma falha]: ${msgFila}`,
    });
    patch(taskId, { step: "espec", status: "rodando", error: undefined, pausadaPorTempo: undefined });
    fireAndForget(taskId, () => pipelineFromEspec(taskId));
    return;
  }

  // Esteira em movimento: a mensagem SEMPRE entra na fila (consumida no próximo
  // passo em que o Claude trabalhar — execução, correção de gates, conserto).
  const q = steerQueue.get(taskId) ?? [];
  q.push(msgFila);
  steerQueue.set(taskId, q);

  const naExecucao = task.step === "execucao" && (task.status === "rodando" || task.status === "aguardando");
  const pausadaNaExecucao = task.step === "execucao" && task.status === "falhou" && !!task.pausadaManual;
  if (!naExecucao && !pausadaNaExecucao) {
    // Honestidade: avisa que a mensagem espera o próximo passo (não some mais).
    sistema(
      taskId,
      "Recebi — levo em conta no próximo passo em que o Claude trabalhar.",
    );
  }
}
