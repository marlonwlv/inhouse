/**
 * Testes do runner (wrapper do Agent SDK), com o SDK mockado:
 * - abortPhase(taskId) interrompe a fase em andamento (cancel da esteira);
 * - o timeout de 20 min da fase NÃO corre enquanto uma permissão espera o humano;
 * - sem permissão pendente, o timeout de 20 min continua valendo.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CanUseTool,
  Options,
  PermissionResult,
  SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";

const h = vi.hoisted(() => {
  class MockAbortError extends Error {}
  const state: { impl: ((props: unknown) => AsyncGenerator<unknown, void>) | undefined } = {
    impl: undefined,
  };
  return { MockAbortError, state };
});

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  AbortError: h.MockAbortError,
  query: (props: unknown) => h.state.impl!(props),
}));
vi.mock("../server/config.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../server/config.js")>();
  return {
    ...orig,
    claudePath: () => "C:\\Users\\User\\AppData\\Local\\nod\\node\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
    claudeEnv: () => ({}),
  };
});
vi.mock("../server/store.js", () => ({ transcriptAppend: () => {}, getTask: () => undefined }));
vi.mock("../server/events.js", () => ({ broadcast: () => {}, addClient: () => {} }));

import { abortPhase, runPhase } from "../server/claude/runner.js";

interface QueryProps {
  prompt: string;
  options: Options;
}

function setQuery(impl: (props: QueryProps) => AsyncGenerator<SDKMessage, void>): void {
  h.state.impl = impl as unknown as (props: unknown) => AsyncGenerator<unknown, void>;
}

const initMsg = { type: "system", subtype: "init", session_id: "sess-1" } as unknown as SDKMessage;
function resultMsg(result: string): SDKMessage {
  return { type: "result", subtype: "success", result, is_error: false } as unknown as SDKMessage;
}

/** Promise que rejeita com AbortError (do mock) quando o signal da fase aborta. */
function rejectOnAbort(options: Options): Promise<never> {
  const signal = options.abortController!.signal;
  return new Promise((_, reject) => {
    const boom = (): void => reject(new h.MockAbortError("The operation was aborted"));
    if (signal.aborted) {
      boom();
      return;
    }
    signal.addEventListener("abort", boom, { once: true });
  });
}

afterEach(() => {
  vi.useRealTimers();
  h.state.impl = undefined;
});

describe("runPhase", () => {
  it("não força no SDK o alvo interno do claude.cmd global", async () => {
    let captured: Options | undefined;
    setQuery(async function* (props) {
      captured = props.options;
      yield initMsg;
      yield resultMsg("ok");
    });

    const r = await runPhase({ taskId: "t-sdk-bin", cwd: "/tmp", prompt: "x", permissionMode: "default" });

    expect(r.success).toBe(true);
    expect(captured && "pathToClaudeCodeExecutable" in captured).toBe(false);
  });

  it("extrai métricas do result do SDK (custo/turnos/tokens/negações)", async () => {
    setQuery(async function* () {
      yield initMsg;
      yield {
        type: "result",
        subtype: "success",
        result: "ok",
        is_error: false,
        total_cost_usd: 0.42,
        num_turns: 5,
        duration_ms: 60_000,
        duration_api_ms: 40_000,
        usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 50, output_tokens: 200 },
        permission_denials: [{}, {}],
      } as unknown as SDKMessage;
    });
    const r = await runPhase({ taskId: "t-metricas", cwd: "/tmp", prompt: "x", permissionMode: "default" });
    expect(r.success).toBe(true);
    expect(r.metricas).toEqual({
      custoUsd: 0.42, turnos: 5, msTotal: 60_000, msApi: 40_000, tokensIn: 1050, tokensOut: 200, negacoesAuto: 2,
    });
  });

  it("result sem campos de usage (formato mínimo) → metricas ausente, sem erro", async () => {
    setQuery(async function* () {
      yield initMsg;
      yield resultMsg("ok");
    });
    const r = await runPhase({ taskId: "t-sem-metricas", cwd: "/tmp", prompt: "x", permissionMode: "default" });
    expect(r.success).toBe(true);
    expect(r.metricas).toBeUndefined();
  });

  it("mcpServers e systemPromptAppend chegam às Options do SDK (preset+append)", async () => {
    let captured: Options | undefined;
    setQuery(async function* (props) {
      captured = props.options;
      yield initMsg;
      yield resultMsg("ok");
    });
    const fakeMcp = { type: "sdk", name: "inhouse", instance: {} } as unknown as NonNullable<
      Options["mcpServers"]
    >[string];
    await runPhase({
      taskId: "t-mcp",
      cwd: "/tmp",
      prompt: "x",
      permissionMode: "acceptEdits",
      mcpServers: { inhouse: fakeMcp },
      systemPromptAppend: "APPEND DE TESTE",
    });
    expect(captured?.mcpServers).toEqual({ inhouse: fakeMcp });
    expect(captured?.systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: "APPEND DE TESTE" });
  });

  it("sem systemPromptAppend, o systemPrompt NÃO é definido (juiz/gerar intocados)", async () => {
    let captured: Options | undefined;
    setQuery(async function* (props) {
      captured = props.options;
      yield initMsg;
      yield resultMsg("ok");
    });
    await runPhase({ taskId: "t-sem-append", cwd: "/tmp", prompt: "x", permissionMode: "default" });
    expect(captured && "systemPrompt" in captured ? captured.systemPrompt : undefined).toBeUndefined();
  });

  it("abortPhase interrompe a sessão em andamento (usado pelo cancel)", async () => {
    setQuery(async function* (props) {
      yield initMsg;
      await rejectOnAbort(props.options);
    });

    const promessa = runPhase({
      taskId: "t-abort",
      cwd: "/tmp",
      prompt: "faça algo",
      permissionMode: "acceptEdits",
    });
    expect(abortPhase("t-abort")).toBe(true);

    const r = await promessa;
    expect(r.success).toBe(false);
    expect(r.errorMessage).toContain("interrompido");
    // Fase encerrada: não há mais o que abortar (registro limpo no finally).
    expect(abortPhase("t-abort")).toBe(false);
  });

  it("o timeout da fase não corre enquanto uma permissão espera decisão humana", async () => {
    vi.useFakeTimers();
    let decide!: (r: PermissionResult) => void;
    let chegouNoPedido!: () => void;
    const pedidoFeito = new Promise<void>((r) => {
      chegouNoPedido = r;
    });
    const canUseTool: CanUseTool = () => {
      chegouNoPedido();
      return new Promise<PermissionResult>((resolve) => {
        decide = resolve;
      });
    };

    setQuery(async function* (props) {
      yield initMsg;
      // O SDK abortaria a espera se o abortController da fase disparasse.
      const res = await Promise.race([
        props.options.canUseTool!("Bash", { command: "npm install" }, {
          signal: new AbortController().signal,
          toolUseID: "tu-1",
          requestId: "rq-1",
        }),
        rejectOnAbort(props.options),
      ]);
      yield resultMsg(res?.behavior === "allow" ? "feito" : "negado");
    });

    const promessa = runPhase({
      taskId: "t-perm",
      cwd: "/tmp",
      prompt: "faça algo",
      permissionMode: "acceptEdits",
      canUseTool,
    });

    // Deixa a fase chegar ao pedido de permissão (só microtasks, sem timers)…
    await pedidoFeito;
    // …e o humano demora 25 min "de relógio" — mais que os 20 min da fase.
    await vi.advanceTimersByTimeAsync(25 * 60 * 1000);
    decide({ behavior: "allow", updatedInput: { command: "npm install" } });

    const r = await promessa;
    expect(r.success).toBe(true);
    expect(r.finalText).toBe("feito");
  });

  it("sem permissão pendente, a fase estoura o teto de 1 hora", async () => {
    vi.useFakeTimers();
    setQuery(async function* (props) {
      yield initMsg;
      await rejectOnAbort(props.options); // fase "pendurada" para sempre
    });

    const promessa = runPhase({
      taskId: "t-timeout",
      cwd: "/tmp",
      prompt: "faça algo",
      permissionMode: "acceptEdits",
    });
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);

    const r = await promessa;
    expect(r.success).toBe(false);
    expect(r.errorMessage).toContain("1 hora");
    expect(r.timedOut).toBe(true);
  });

  it("re-tenta uma falha transitória de spawn antes do processo iniciar e conclui", async () => {
    vi.useFakeTimers();
    let calls = 0;
    setQuery(async function* () {
      calls++;
      if (calls === 1) {
        throw new Error(
          "Claude Code native binary at C:\\sdk\\claude.exe exists but failed to launch. This usually means…",
        );
      }
      yield initMsg;
      yield resultMsg("ok");
    });

    const promessa = runPhase({ taskId: "t-respawn", cwd: "/tmp", prompt: "x", permissionMode: "default" });
    // Deixa a 1ª tentativa falhar e o retry aguardar o backoff+jitter (attempt 1 = 400–800ms).
    await vi.advanceTimersByTimeAsync(800);

    const r = await promessa;
    expect(calls).toBe(2); // re-spawnou exatamente uma vez
    expect(r.success).toBe(true);
    expect(r.finalText).toBe("ok");
  });

  it("captura o(s) modelo(s) da fase (init + modelUsage) e o effort via hook", async () => {
    setQuery(async function* (props) {
      yield { type: "system", subtype: "init", session_id: "s", model: "claude-opus-4-8" } as unknown as SDKMessage;
      // Simula o SDK chamando o hook in-process com o effort ativo do turno.
      const hook = props.options.hooks?.PreToolUse?.[0]?.hooks?.[0];
      if (hook) {
        await hook({ effort: { level: "high" } } as never, undefined, { signal: new AbortController().signal });
      }
      yield {
        type: "result",
        subtype: "success",
        result: "ok",
        is_error: false,
        total_cost_usd: 0.1,
        num_turns: 1,
        duration_ms: 10,
        duration_api_ms: 5,
        usage: { input_tokens: 1, output_tokens: 1 },
        // modelUsage lista TODOS os modelos da fase (inclui sub-agent de modelo diferente).
        modelUsage: {
          "claude-opus-4-8": { canonicalModel: "claude-opus-4-8" },
          "claude-haiku-4-5": { canonicalModel: "claude-haiku-4-5" },
        },
      } as unknown as SDKMessage;
    });
    const r = await runPhase({ taskId: "t-modelo", cwd: "/tmp", prompt: "x", permissionMode: "default" });
    expect(r.success).toBe(true);
    expect(r.metricas?.modelos).toEqual(["claude-opus-4-8", "claude-haiku-4-5"]);
    expect(r.metricas?.effort).toBe("high");
  });

  it("NÃO re-tenta erros que não são de lançamento (ex.: rede) — falha na 1ª", async () => {
    let calls = 0;
    setQuery(async function* () {
      calls++;
      throw new Error("getaddrinfo ENOTFOUND api.anthropic.com");
      // eslint-disable-next-line no-unreachable
      yield initMsg;
    });
    const r = await runPhase({ taskId: "t-noretry", cwd: "/tmp", prompt: "x", permissionMode: "default" });
    expect(calls).toBe(1);
    expect(r.success).toBe(false);
  });

  it("não re-tenta se a sessão já começou — só spawn puro (nada feito ainda) é seguro", async () => {
    let calls = 0;
    setQuery(async function* () {
      calls++;
      yield initMsg; // sessão iniciou: re-rodar deixaria de ser idempotente
      throw new Error("Claude Code native binary at C:\\sdk\\claude.exe exists but failed to launch.");
    });
    const r = await runPhase({ taskId: "t-started", cwd: "/tmp", prompt: "x", permissionMode: "default" });
    expect(calls).toBe(1); // não re-tentou, apesar da mensagem de spawn
    expect(r.success).toBe(false);
  });
});
