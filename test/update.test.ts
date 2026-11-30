/**
 * Versão nova do InHouse (via git), com o proc mockado: detecta commits atrás,
 * degrada quando não é clone git, recusa no meio de uma tarefa e com a pasta
 * mexida, volta o commit se o pull falhar e, com supervisor, grava o marcador e
 * pede o reinício (código 75) — avisando quando as dependências mudaram.
 */
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  class RunError extends Error {
    constructor(public stdout = "", public stderr = "") {
      super(stderr || "run error");
    }
  }
  const state = {
    isRepo: true,
    hasOrigin: true,
    dirty: false,
    atras: 0,
    pullFails: false,
    pullMoveHead: false,
    lockMudou: false,
    head: "aaaaaaa1111111",
    calls: [] as string[][],
  };
  return { RunError, state };
});

vi.mock("../server/services/proc.js", () => ({
  RunError: h.RunError,
  tryGit: async (_cwd: string, ...args: string[]) => {
    h.state.calls.push(args);
    // ehRepoInhouse compara o show-toplevel com o REPO_ROOT (a raiz do repo = cwd do vitest).
    if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return h.state.isRepo ? process.cwd() : null;
    if (args[0] === "remote" && args[1] === "get-url") return h.state.hasOrigin ? "https://github.com/x/y.git" : null;
    if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return "main";
    if (args[0] === "rev-parse" && args[1] === "HEAD") return h.state.head;
    if (args[0] === "status") return h.state.dirty ? " M arquivo.ts" : "";
    if (args[0] === "fetch") return "";
    if (args[0] === "rev-list") return String(h.state.atras);
    if (args[0] === "diff") return h.state.lockMudou ? "package-lock.json" : "";
    if (args[0] === "reset") {
      h.state.head = args[2]!;
      return "";
    }
    return "";
  },
  git: async (_cwd: string, ...args: string[]) => {
    h.state.calls.push(args);
    if (args[0] === "pull") {
      if (h.state.pullFails) {
        if (h.state.pullMoveHead) h.state.head = "ccccccc3333333";
        throw new h.RunError("", "Automatic merge failed");
      }
      h.state.head = "bbbbbbb2222222";
    }
    return "";
  },
}));

import {
  CODIGO_REINICIAR,
  MARCADOR,
  agendarReinicio,
  aplicarUpdate,
  checarUpdate,
  checarUpdateComFolga,
  configurarUpdate,
  lerResultadoAtualizacao,
  limparFalha,
  ultimoUpdate,
} from "../server/services/update.js";

const comSupervisor = (sim: boolean, rodando: string[] = []) =>
  configurarUpdate({ supervisor: () => sim, tarefasRodando: () => rodando });

afterEach(() => {
  Object.assign(h.state, {
    isRepo: true,
    hasOrigin: true,
    dirty: false,
    atras: 0,
    pullFails: false,
    pullMoveHead: false,
    lockMudou: false,
    head: "aaaaaaa1111111",
  });
  h.state.calls = [];
  comSupervisor(false);
  limparFalha();
  rmSync(MARCADOR, { force: true });
  vi.useRealTimers();
});

describe("checarUpdate", () => {
  it("clone git com commits atrás → disponível, com a versão atual", async () => {
    h.state.atras = 3;
    expect(await checarUpdate()).toMatchObject({ suportado: true, disponivel: true, atras: 3, versao: "aaaaaaa" });
  });

  it("em dia → não disponível", async () => {
    h.state.atras = 0;
    expect((await checarUpdate()).disponivel).toBe(false);
  });

  it("não é clone git → não suportado (degrada em silêncio)", async () => {
    h.state.isRepo = false;
    const u = await checarUpdate();
    expect(u.suportado).toBe(false);
    expect(u.disponivel).toBe(false);
  });

  it("sem origin → não suportado", async () => {
    h.state.hasOrigin = false;
    expect((await checarUpdate()).suportado).toBe(false);
  });

  it("diz se reinicia sozinho (há supervisor)", async () => {
    comSupervisor(true);
    expect((await checarUpdate()).reiniciaSozinho).toBe(true);
    comSupervisor(false);
    expect(ultimoUpdate().reiniciaSozinho).toBe(false);
  });

  it("checagem pedida pela página respeita a folga de 5 min", async () => {
    h.state.atras = 1;
    await checarUpdate();
    h.state.calls = [];
    await checarUpdateComFolga(Date.now() + 60_000);
    expect(h.state.calls.some((c) => c[0] === "fetch")).toBe(false);
    await checarUpdateComFolga(Date.now() + 6 * 60_000);
    expect(h.state.calls.some((c) => c[0] === "fetch")).toBe(true);
  });
});

describe("aplicarUpdate", () => {
  it("tarefa trabalhando → recusa e NÃO faz pull", async () => {
    comSupervisor(true, ["Botão azul"]);
    const r = await aplicarUpdate();
    expect(r).toMatchObject({ ok: false, codigo: "tarefa_rodando" });
    expect(r.mensagem).toMatch(/Botão azul/);
    expect(r.mensagem).toMatch(/espere/i);
    expect(h.state.calls.some((c) => c[0] === "pull")).toBe(false);
  });

  it("pasta mexida → recusa e NÃO faz pull (não engole alterações locais)", async () => {
    h.state.dirty = true;
    const r = await aplicarUpdate();
    expect(r).toMatchObject({ ok: false, codigo: "pasta_mexida" });
    expect(h.state.calls.some((c) => c[0] === "pull")).toBe(false);
  });

  it("não é clone git → sem_suporte", async () => {
    h.state.isRepo = false;
    expect(await aplicarUpdate()).toMatchObject({ ok: false, codigo: "sem_suporte" });
  });

  it("sem supervisor → git pull --ff-only e pede fechar e abrir (sem marcador)", async () => {
    const r = await aplicarUpdate();
    expect(r.ok).toBe(true);
    expect(r.reiniciar).toBeFalsy();
    expect(r.mensagem).toMatch(/feche a janela preta/i);
    expect(h.state.calls.some((c) => c[0] === "pull" && c.includes("--ff-only"))).toBe(true);
    expect(existsSync(MARCADOR)).toBe(false);
  });

  it("com supervisor, sem mudar dependências → reinicia e grava o commit de antes", async () => {
    comSupervisor(true);
    const r = await aplicarUpdate();
    expect(r).toMatchObject({ ok: true, reiniciar: true, instalarDeps: false, versaoAntes: "aaaaaaa" });
    expect(existsSync(MARCADOR)).toBe(true);
    const { readFileSync } = await import("node:fs");
    expect(JSON.parse(readFileSync(MARCADOR, "utf8")).anterior).toBe("aaaaaaa1111111");
  });

  it("com supervisor, package-lock mudou → avisa que vai instalar as peças novas", async () => {
    comSupervisor(true);
    h.state.lockMudou = true;
    const r = await aplicarUpdate();
    expect(r).toMatchObject({ ok: true, reiniciar: true, instalarDeps: true });
    expect(h.state.calls.some((c) => c[0] === "diff" && c.includes("package-lock.json"))).toBe(true);
  });

  it("pull falha → mensagem simples, não reinicia, não grava marcador", async () => {
    comSupervisor(true);
    h.state.pullFails = true;
    const r = await aplicarUpdate();
    expect(r).toMatchObject({ ok: false, codigo: "falha_download" });
    expect(r.mensagem).toMatch(/internet/i);
    expect(r.reiniciar).toBeFalsy();
    expect(existsSync(MARCADOR)).toBe(false);
  });

  it("pull falha depois de mexer no HEAD → volta para o commit de antes", async () => {
    h.state.pullFails = true;
    h.state.pullMoveHead = true;
    await aplicarUpdate();
    expect(h.state.calls).toContainEqual(["reset", "--hard", "aaaaaaa1111111"]);
    expect(h.state.head).toBe("aaaaaaa1111111");
  });
});

describe("reinício e resultado", () => {
  it("agendarReinicio sai com o código 75 combinado com o supervisor", () => {
    vi.useFakeTimers();
    const reiniciar = vi.fn();
    configurarUpdate({ reiniciar });
    agendarReinicio(100);
    expect(reiniciar).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(reiniciar).toHaveBeenCalledWith(CODIGO_REINICIAR);
    expect(CODIGO_REINICIAR).toBe(75);
  });

  it("boot depois de o supervisor voltar a versão → aviso de falha e apaga o marcador", () => {
    writeFileSync(MARCADOR, JSON.stringify({ anterior: "x", resultado: "voltou", motivo: "instalar" }));
    lerResultadoAtualizacao();
    expect(ultimoUpdate().falha).toMatch(/voltou para a versão de antes/i);
    expect(existsSync(MARCADOR)).toBe(false);
    limparFalha();
    expect(ultimoUpdate().falha).toBeUndefined();
  });

  it("boot depois de uma atualização que deu certo → sem aviso, marcador apagado", () => {
    writeFileSync(MARCADOR, JSON.stringify({ anterior: "x" }));
    lerResultadoAtualizacao();
    expect(ultimoUpdate().falha).toBeUndefined();
    expect(existsSync(MARCADOR)).toBe(false);
  });
});
