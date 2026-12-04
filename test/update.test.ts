/**
 * Aviso de versão nova (via git), com o proc mockado: detecta commits atrás,
 * degrada quando não é clone git, guarda alterações versionadas num stash e
 * nunca mexe em arquivos novos (projetos do usuário dentro da pasta, no Mac).
 */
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
    untracked: false,
    atras: 0,
    pullFails: false,
    pullErro: "Automatic merge failed",
    stashFails: false,
    stashes: [] as string[],
    head: "aaaaaaa1111111111111111111111111111111111",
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
    if (args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") return h.state.isRepo ? "true" : null;
    if (args[0] === "remote" && args[1] === "get-url") return h.state.hasOrigin ? "https://github.com/x/y.git" : null;
    if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return "main";
    if (args[0] === "rev-parse" && args[1] === "HEAD") return h.state.isRepo ? `${h.state.head}\n` : null;
    if (args[0] === "status") {
      const linhas: string[] = [];
      if (h.state.dirty) linhas.push(" M package-lock.json");
      if (h.state.untracked && !args.includes("--untracked-files=no")) linhas.push("?? meu-projeto/");
      return linhas.join("\n");
    }
    const i = args.indexOf("stash");
    if (i >= 0 && args[i + 1] === "list") return h.state.stashes.map((m, n) => `sha${n} ${args[i + 2]?.includes("%gd") ? `stash@{${n}}` : m}`).join("\n");
    if (i >= 0 && args[i + 1] === "apply") return "";
    if (i >= 0 && args[i + 1] === "drop") {
      h.state.stashes.splice(0, 1);
      return "";
    }
    if (args[0] === "fetch") return "";
    if (args[0] === "rev-list") return String(h.state.atras);
    return "";
  },
  git: async (_cwd: string, ...args: string[]) => {
    h.state.calls.push(args);
    if (args[0] === "pull" && h.state.pullFails) throw new h.RunError("", h.state.pullErro);
    if (args[0] === "pull" && h.state.atras > 0) {
      h.state.head = "bbbbbbb2222222222222222222222222222222222";
      h.state.atras = 0;
    }
    const i = args.indexOf("stash");
    if (i >= 0 && args[i + 1] === "push") {
      if (h.state.stashFails) throw new h.RunError("", "fatal: stash falhou");
      h.state.stashes.unshift(args[args.indexOf("-m") + 1] ?? "");
    }
    return "";
  },
}));

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _esquecerVersaoRodando, _usarArquivoVersao, aplicarUpdate, checarReabrir, checarUpdate, registrarVersaoRodando, ultimoUpdate, versaoDoConteudo } from "../server/services/update.js";

const ARQ_VERSAO_REAL = join(process.cwd(), "VERSAO");
/** Simula o VERSAO de um ZIP (ou do repo) com o conteúdo dado. */
function versaoNoArquivo(conteudo: string): void {
  const p = join(mkdtempSync(join(tmpdir(), "inhouse-versao-")), "VERSAO");
  writeFileSync(p, conteudo);
  _usarArquivoVersao(p);
}

afterEach(() => {
  Object.assign(h.state, {
    isRepo: true,
    hasOrigin: true,
    dirty: false,
    untracked: false,
    atras: 0,
    pullFails: false,
    pullErro: "Automatic merge failed",
    stashFails: false,
    stashes: [],
    head: "aaaaaaa1111111111111111111111111111111111",
  });
  h.state.calls = [];
  _esquecerVersaoRodando();
  _usarArquivoVersao(ARQ_VERSAO_REAL);
  delete process.env.INHOUSE_REINICIAVEL;
});

describe("versão em uso numa instalação pelo ZIP (sem git)", () => {
  it("lê o commit do VERSAO preenchido pelo GitHub e mostra em Configurações", async () => {
    h.state.isRepo = false;
    versaoNoArquivo("de86737\n");
    await registrarVersaoRodando();
    expect(ultimoUpdate().versao).toBe("de86737");
    const u = await checarUpdate();
    expect(u).toMatchObject({ suportado: false, disponivel: false, versao: "de86737" });
    expect(u.reabrir).toBeUndefined();
    expect(await checarReabrir()).toMatchObject({ versao: "de86737" });
    expect((await checarReabrir()).reabrir).toBeUndefined();
  });

  it("CRLF (Windows) e hash longo → versão curta", async () => {
    h.state.isRepo = false;
    versaoNoArquivo("DE86737AB12\r\n");
    expect((await checarUpdate()).versao).toBe("de86737");
  });

  it("placeholder sem substituir, vazio ou sem arquivo → versão desconhecida (não mostra)", async () => {
    h.state.isRepo = false;
    for (const conteudo of ["$Format:%h$\n", "", "lixo qualquer"]) {
      _esquecerVersaoRodando();
      versaoNoArquivo(conteudo);
      expect((await checarUpdate()).versao).toBeUndefined();
      expect(ultimoUpdate().versao).toBeUndefined();
    }
    _esquecerVersaoRodando();
    _usarArquivoVersao(join(tmpdir(), "nao-existe-inhouse", "VERSAO"));
    expect((await checarUpdate()).versao).toBeUndefined();
  });

  it("clone git ignora o VERSAO e segue usando o commit do git", async () => {
    versaoNoArquivo("1234567\n");
    expect((await checarUpdate()).versao).toBe("aaaaaaa");
  });

  it("o VERSAO do repositório tem o placeholder do git archive e o .gitattributes pede a troca", async () => {
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(ARQ_VERSAO_REAL, "utf8").trim()).toBe("$Format:%h$");
    expect(versaoDoConteudo(readFileSync(ARQ_VERSAO_REAL, "utf8"))).toBeNull();
    expect(readFileSync(join(process.cwd(), ".gitattributes"), "utf8")).toMatch(/^VERSAO export-subst$/m);
  });
});

describe("versão em uso × versão do disco", () => {
  it("logo ao subir (antes da checagem com rede) o estado já traz a versão em uso", async () => {
    await registrarVersaoRodando();
    expect(ultimoUpdate().versao).toBe("aaaaaaa");
  });

  it("guarda o commit que subiu e mostra a versão curta", async () => {
    expect(await checarUpdate()).toMatchObject({ versao: "aaaaaaa" });
    expect((await checarUpdate()).reabrir).toBeUndefined();
  });

  it("depois do Atualizar o disco muda mas o processo não: pede reabrir (a pílula não some)", async () => {
    h.state.atras = 3;
    await checarUpdate();
    const r = await aplicarUpdate();
    expect(r).toMatchObject({ ok: true, reabrir: true, reabreSozinho: false });
    const u = await checarUpdate();
    expect(u).toMatchObject({ disponivel: false, reabrir: true, versao: "aaaaaaa" });
  });

  it("atualizado por fora (git pull) → a checagem local percebe que falta reabrir", async () => {
    await checarUpdate();
    expect((await checarReabrir()).reabrir).toBeUndefined();
    h.state.head = "ccccccc3333333333333333333333333333333333";
    expect(await checarReabrir()).toMatchObject({ reabrir: true, versao: "aaaaaaa" });
    expect(h.state.calls.some((c) => c[0] === "fetch")).toBe(true); // só o do checarUpdate
  });

  it("já em dia → não pede reabrir nem diz para fechar", async () => {
    await checarUpdate();
    const r = await aplicarUpdate();
    expect(r).toMatchObject({ ok: true, reabrir: false });
    expect(r.mensagem).toMatch(/versão mais nova/);
  });

  it("aberto pelo npm start com dependências em dia → reabre sozinho", async () => {
    process.env.INHOUSE_REINICIAVEL = "1";
    h.state.atras = 1;
    await checarUpdate();
    const r = await aplicarUpdate();
    // deps-ok.mjs roda de verdade contra o node_modules deste repo (npm ci).
    expect(r.reabrir).toBe(true);
    expect(typeof r.reabreSozinho).toBe("boolean");
  });
});

describe("checarUpdate", () => {
  it("clone git com commits atrás → disponível", async () => {
    h.state.atras = 3;
    expect(await checarUpdate()).toMatchObject({ suportado: true, disponivel: true, atras: 3 });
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
});

const fez = (sub: string) => h.state.calls.some((c) => c.includes(sub) && c.indexOf(sub) === c.indexOf("stash") + 1 && c.includes("stash"));
const pullou = () => h.state.calls.some((c) => c[0] === "pull" && c.includes("--ff-only"));

describe("aplicarUpdate", () => {
  it("arquivo versionado alterado → guarda num stash nomeado e atualiza", async () => {
    h.state.dirty = true;
    h.state.atras = 2;
    const r = await aplicarUpdate();
    expect(r.ok).toBe(true);
    expect(r.reabrir).toBe(true);
    expect(r.mensagem).toMatch(/reabrir o InHouse/i);
    const push = h.state.calls.find((c) => c.includes("stash") && c.includes("push"))!;
    expect(push).toBeDefined();
    expect(push.join(" ")).toMatch(/-m inhouse-auto-update \d{4}-/);
    expect(push).not.toContain("-u"); // nunca guarda (some) arquivos novos do usuário
    expect(pullou()).toBe(true);
    expect(fez("apply")).toBe(false); // continua guardado; não reaplica sobre a versão nova
    expect(h.state.stashes).toHaveLength(1);
  });

  it("só arquivos novos (projetos dentro da pasta, no Mac) → atualiza sem stash nem clean", async () => {
    h.state.untracked = true;
    const r = await aplicarUpdate();
    expect(r.ok).toBe(true);
    expect(h.state.calls.some((c) => c.includes("stash"))).toBe(false);
    expect(h.state.calls.some((c) => c.includes("clean"))).toBe(false);
    expect(pullou()).toBe(true);
  });

  it("árvore limpa → git pull --ff-only e pede reiniciar", async () => {
    h.state.atras = 1;
    const r = await aplicarUpdate();
    expect(r.ok).toBe(true);
    expect(r.reabrir).toBe(true);
    expect(r.mensagem).toMatch(/abra o InHouse de novo/i);
    expect(pullou()).toBe(true);
    expect(h.state.calls.some((c) => c.includes("stash"))).toBe(false);
  });

  it("pull falha com alterações guardadas → devolve as alterações (apply + drop) e não lança", async () => {
    h.state.dirty = true;
    h.state.pullFails = true;
    const r = await aplicarUpdate();
    expect(r.ok).toBe(false);
    expect(fez("apply")).toBe(true);
    expect(fez("drop")).toBe(true);
    expect(h.state.stashes).toHaveLength(0);
    expect(r.mensagem).not.toMatch(/\bgit\b|pull|stash/i);
    expect(r.mensagem).toMatch(/nada foi apagado/i);
  });

  it("sem internet → mensagem simples, sem jargão", async () => {
    h.state.pullFails = true;
    h.state.pullErro = "fatal: unable to access 'https://github.com/x/y.git/': Could not resolve host: github.com";
    const r = await aplicarUpdate();
    expect(r.ok).toBe(false);
    expect(r.mensagem).toMatch(/internet/i);
    expect(r.mensagem).not.toMatch(/\bgit\b|pull/i);
  });

  it("stash falha → não faz pull e explica sem jargão", async () => {
    h.state.dirty = true;
    h.state.stashFails = true;
    const r = await aplicarUpdate();
    expect(r.ok).toBe(false);
    expect(pullou()).toBe(false);
    expect(r.mensagem).not.toMatch(/\bgit\b|pull|stash/i);
  });

  it("não é clone git → aponta o ZIP", async () => {
    h.state.isRepo = false;
    const r = await aplicarUpdate();
    expect(r.ok).toBe(false);
    expect(r.mensagem).toContain("archive/refs/heads/main.zip");
  });
});
