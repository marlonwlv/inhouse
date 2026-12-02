/**
 * Versão nova do InHouse (via git), com o proc mockado: detecta commits atrás,
 * degrada quando não é clone git, recusa no meio de uma tarefa e com a pasta
 * mexida, volta o commit se o pull falhar e, com supervisor, grava o marcador e
 * pede o reinício (código 75) — avisando quando as dependências mudaram.
 */
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

// Marcador numa pasta temporária: o teste nunca mexe no da instalação real.
vi.hoisted(() => {
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const { join } = require("node:path") as typeof import("node:path");
  process.env.INHOUSE_UPDATE_MARCADOR = join(mkdtempSync(join(tmpdir(), "inhouse-upd-")), "marcador.json");
});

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
    release: null as null | { versao: string; url: string },
    prepararFalha: "" as "" | "pacote_invalido" | "falha_download" | "permissao_negada",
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

vi.mock("../server/services/updatePackage.js", () => ({
  buscarReleaseZip: async () => h.state.release,
  prepararPacoteZip: async () => {
    if (h.state.prepararFalha === "permissao_negada") throw Object.assign(new Error("sem permissão"), { code: "EACCES" });
    if (h.state.prepararFalha) throw new Error(h.state.prepararFalha);
    return {
      staging: "/tmp/.inhouse-update-teste/extraido/release",
      backup: "/tmp/.inhouse-backup-teste",
      raizTemporaria: "/tmp/.inhouse-update-teste",
      instalarDeps: true,
    };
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
  _zerarParaTestes,
} from "../server/services/update.js";

const comSupervisor = (sim: boolean, ocupado: string[] = []) =>
  configurarUpdate({ supervisor: () => sim, ocupacoes: () => ocupado });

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
    release: null,
    prepararFalha: "",
  });
  h.state.calls = [];
  comSupervisor(false);
  _zerarParaTestes();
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

  it("não é clone git → instalação ZIP suportada, sem aviso quando não há release nova", async () => {
    h.state.isRepo = false;
    const u = await checarUpdate();
    expect(u.suportado).toBe(true);
    expect(u.disponivel).toBe(false);
    expect(u.tipo).toBe("zip");
  });

  it("sem origin → usa o provedor ZIP", async () => {
    h.state.hasOrigin = false;
    expect((await checarUpdate()).tipo).toBe("zip");
  });

  it("ZIP com release posterior → disponível e informa a versão nova", async () => {
    h.state.isRepo = false;
    h.state.release = { versao: "0.3.1", url: "https://api.github.com/x.zip" };
    expect(await checarUpdate()).toMatchObject({ suportado: true, disponivel: true, tipo: "zip", novaVersao: "0.3.1" });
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
    comSupervisor(true, ["a tarefa “Botão azul”"]);
    const r = await aplicarUpdate();
    expect(r).toMatchObject({ ok: false, codigo: "tarefa_rodando" });
    expect(r.mensagem).toMatch(/Botão azul/);
    expect(r.mensagem).toMatch(/espere/i);
    expect(h.state.calls.some((c) => c[0] === "pull")).toBe(false);
  });

  it("projeto baixando em segundo plano também segura a atualização", async () => {
    comSupervisor(true, ["baixando o projeto “loja”"]);
    const r = await aplicarUpdate();
    expect(r).toMatchObject({ ok: false, codigo: "tarefa_rodando" });
    expect(r.mensagem).toMatch(/loja/);
  });

  it("dois cliques ao mesmo tempo → um pull só, mesma resposta", async () => {
    comSupervisor(true);
    const [a, b] = await Promise.all([aplicarUpdate(), aplicarUpdate()]);
    expect(a).toEqual(b);
    expect(h.state.calls.filter((c) => c[0] === "pull")).toHaveLength(1);
  });

  it("recusa não trava: dá para tentar de novo depois", async () => {
    comSupervisor(true, ["a tarefa “X”"]);
    expect((await aplicarUpdate()).ok).toBe(false);
    comSupervisor(true);
    expect((await aplicarUpdate()).ok).toBe(true);
  });

  it("com supervisor, o servidor antigo segue dizendo a versão de antes até sair", async () => {
    comSupervisor(true);
    await checarUpdate();
    expect(ultimoUpdate().versao).toBe("aaaaaaa");
    await aplicarUpdate(); // o pull move o HEAD para bbbbbbb
    expect(ultimoUpdate().versao).toBe("aaaaaaa");
    expect(ultimoUpdate().iniciadoEm).toBeTruthy();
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

  it("ZIP com supervisor → prepara pacote, grava marcador externo e reinicia", async () => {
    h.state.isRepo = false;
    h.state.release = { versao: "0.3.1", url: "https://api.github.com/x.zip" };
    comSupervisor(true);
    const r = await aplicarUpdate();
    expect(r).toMatchObject({ ok: true, reiniciar: true, instalarDeps: true, versaoAntes: "0.3.0" });
    const marcador = JSON.parse((await import("node:fs")).readFileSync(MARCADOR, "utf8"));
    expect(marcador).toMatchObject({ protocolo: 1, tipo: "zip", anterior: "0.3.0", nova: "0.3.1", fase: "preparado" });
  });

  it("ZIP inválido → não reinicia e explica que a conferência falhou", async () => {
    h.state.isRepo = false;
    h.state.release = { versao: "0.3.1", url: "https://api.github.com/x.zip" };
    h.state.prepararFalha = "pacote_invalido";
    comSupervisor(true);
    const r = await aplicarUpdate();
    expect(r).toMatchObject({ ok: false, codigo: "pacote_invalido" });
    expect(r.mensagem).toMatch(/conferência de segurança/i);
    expect(existsSync(MARCADOR)).toBe(false);
  });

  it("pasta sem permissão → não reinicia e orienta mover para Documentos", async () => {
    h.state.isRepo = false;
    h.state.release = { versao: "0.3.1", url: "https://api.github.com/x.zip" };
    h.state.prepararFalha = "permissao_negada";
    comSupervisor(true);
    const r = await aplicarUpdate();
    expect(r).toMatchObject({ ok: false, codigo: "permissao_negada" });
    expect(r.mensagem).toMatch(/Documentos/);
    expect(existsSync(MARCADOR)).toBe(false);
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

  it("segundo clique com o reinício já agendado → não faz pull de novo nem regrava o marcador", async () => {
    comSupervisor(true);
    const r1 = await aplicarUpdate();
    expect(JSON.parse((await import("node:fs")).readFileSync(MARCADOR, "utf8")).anterior).toBe("aaaaaaa1111111");
    h.state.calls = [];
    const r2 = await aplicarUpdate();
    expect(r2).toEqual(r1);
    expect(h.state.calls.some((c) => c[0] === "pull")).toBe(false);
    expect(JSON.parse((await import("node:fs")).readFileSync(MARCADOR, "utf8")).anterior).toBe("aaaaaaa1111111");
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
    agendarReinicio(100); // clique duplo: um reinício só
    expect(reiniciar).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(reiniciar).toHaveBeenCalledTimes(1);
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

  it("boot depois de uma volta que falhou → aviso honesto, pedindo para fechar e abrir", () => {
    writeFileSync(MARCADOR, JSON.stringify({ anterior: "x", resultado: "nao_voltou", motivo: "abrir" }));
    lerResultadoAtualizacao();
    expect(ultimoUpdate().falha).toMatch(/não conseguiu voltar/i);
    expect(ultimoUpdate().falha).toMatch(/feche a janela preta/i);
  });

  it("boot durante a janela de prova → sem aviso e mantém marcador para o supervisor", () => {
    writeFileSync(MARCADOR, JSON.stringify({ anterior: "x" }));
    lerResultadoAtualizacao();
    expect(ultimoUpdate().falha).toBeUndefined();
    expect(existsSync(MARCADOR)).toBe(true);
  });
});
