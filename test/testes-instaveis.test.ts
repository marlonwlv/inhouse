/**
 * Testes instáveis fora da tarefa não travam o gate "Testes": extração dos
 * arquivos que falharam (vitest/jest/turbo, POSIX e Windows), resolução do
 * runner em monorepo, regra de decisão e a integração real com runGates.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../server/events.js", () => ({ broadcast: vi.fn(), addClient: vi.fn() }));
vi.mock("../server/store.js", () => ({ transcriptAppend: vi.fn() }));

import { runGates } from "../server/services/gates.js";
import { notaRessalvas } from "../server/services/publish.js";
import {
  ColetorFalhas,
  MAX_ARQUIVOS_ISOLADOS,
  RESSALVA_INSTAVEIS,
  argsIsolado,
  extrairFalhas,
  ehInfraDeTeste,
  falhaDaLinha,
  listarPacotes,
  reconferirFalhas,
  resolverAlvo,
  type Executor,
  type ResultadoIsolado,
} from "../server/services/testesInstaveis.js";

function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "inhouse-instaveis-"));
  for (const [name, content] of Object.entries(files)) {
    const p = join(dir, name);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
  return dir;
}

const fakeVitest = {
  "node_modules/vitest/package.json": JSON.stringify({ name: "vitest", bin: { vitest: "vitest.mjs" } }),
  "node_modules/vitest/vitest.mjs": "process.exit(0)\n",
};

function gitIn(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8" });
}

/** Repo git: main com os testes, branch da tarefa com `mudar` aplicado. */
function repoComTarefa(base: Record<string, string>, mudar: Record<string, string>): string {
  const dir = fixture({ ...base, ".gitignore": "node_modules\n" });
  gitIn(dir, "init", "-q", "-b", "main");
  gitIn(dir, "add", "-A");
  gitIn(dir, "commit", "-q", "-m", "base");
  gitIn(dir, "checkout", "-q", "-b", "tarefa");
  for (const [n, c] of Object.entries(mudar)) {
    mkdirSync(dirname(join(dir, n)), { recursive: true });
    writeFileSync(join(dir, n), c);
  }
  gitIn(dir, "add", "-A");
  gitIn(dir, "commit", "-q", "-m", "tarefa");
  return dir;
}

function coletorDe(texto: string): ColetorFalhas {
  const c = new ColetorFalhas();
  c.add(texto);
  c.fim();
  return c;
}

describe("falhaDaLinha / extrairFalhas", () => {
  it("vitest: FAIL com caso, suíte que nem carregou e a lista com ❯", () => {
    expect(falhaDaLinha(" FAIL  src/app/page.test.tsx > Home > renderiza")).toEqual({ arquivo: "src/app/page.test.tsx" });
    expect(falhaDaLinha(" FAIL  src/lib/x.spec.ts [ src/lib/x.spec.ts ]")).toEqual({ arquivo: "src/lib/x.spec.ts" });
    expect(falhaDaLinha(" ❯ src/components/Menu.test.tsx (4 tests | 2 failed) 120ms")).toEqual({
      arquivo: "src/components/Menu.test.tsx",
    });
  });

  it("jest: FAIL com e sem nome de projeto", () => {
    expect(falhaDaLinha("FAIL src/a.test.js")).toEqual({ arquivo: "src/a.test.js" });
    expect(falhaDaLinha("FAIL web src/__tests__/b.tsx (5.2 s)")).toEqual({ arquivo: "src/__tests__/b.tsx" });
  });

  it("turbo: guarda o pacote do prefixo e tira as cores ANSI", () => {
    expect(falhaDaLinha("web:test:unit: \u001b[31m FAIL \u001b[39m src/a.test.ts > x")).toEqual({
      arquivo: "src/a.test.ts",
      pacote: "web",
    });
    expect(falhaDaLinha("@leapy/web:test: FAIL  app/[id]/(grupo)/page.test.tsx > y")).toEqual({
      arquivo: "app/[id]/(grupo)/page.test.tsx",
      pacote: "@leapy/web",
    });
  });

  it("caminhos do Windows (relativo com \\ e absoluto com letra de unidade)", () => {
    expect(falhaDaLinha(" FAIL  src\\app\\page.test.tsx > Home")).toEqual({ arquivo: "src/app/page.test.tsx" });
    expect(falhaDaLinha(" FAIL  C:\\Users\\ana\\proj\\src\\a.test.ts")).toEqual({ arquivo: "C:/Users/ana/proj/src/a.test.ts" });
    expect(falhaDaLinha("web:test: FAIL  src\\b.spec.mts\r")).toEqual({ arquivo: "src/b.spec.mts", pacote: "web" });
  });

  it("ignora linhas que não são falha de arquivo", () => {
    expect(falhaDaLinha(" ✓ src/a.test.ts (3 tests) 10ms")).toBeNull();
    expect(falhaDaLinha(" ❯ src/a.test.ts (3 tests) 10ms")).toBeNull();
    expect(falhaDaLinha("Test Files  2 failed | 10 passed (12)")).toBeNull();
    expect(falhaDaLinha("FAIL")).toBeNull();
  });

  it("deduplica e junta pedaços quebrados no meio da linha", () => {
    const c = new ColetorFalhas();
    c.add(" FAIL  src/a.te");
    c.add("st.ts > um\n FAIL  src/a.test.ts > dois\n FAIL  src/b.test.ts");
    c.fim();
    expect(c.falhas().map((f) => f.arquivo)).toEqual(["src/a.test.ts", "src/b.test.ts"]);
  });

  it("marca erro solto (Unhandled Errors) e pacotes falhos do turbo", () => {
    const c = coletorDe("⎯⎯ Unhandled Errors ⎯⎯\n Failed:    api#test\n");
    expect(c.erroSolto).toContain("Unhandled");
    expect([...c.pacotesFalhos]).toEqual(["api"]);
    expect([...coletorDe(" Failed:    web#test:unit, api#test\n").pacotesFalhos]).toEqual(["web", "api"]);
    expect(coletorDe("FAIL src/meus testes/a.test.ts\n").erroSolto).toBeNull(); // pega "testes/a.test.ts" → arquivo não existe → bloqueia depois
    expect(coletorDe("FAIL tests/checkout.js\n").erroSolto).toContain("checkout.js");
    expect(ehInfraDeTeste("apps/web/vitest.config.mts")).toBe(true);
    expect(ehInfraDeTeste("src/app/page.test.tsx")).toBe(false);
    expect(extrairFalhas("tudo bem\n")).toEqual([]);
  });
});

describe("resolverAlvo", () => {
  it("monorepo: acha o pacote pelo prefixo do turbo e o vitest içado na raiz", () => {
    const dir = fixture({
      "package.json": JSON.stringify({ name: "raiz", scripts: { test: "turbo run test" } }),
      "apps/web/package.json": JSON.stringify({
        name: "web",
        scripts: { "test:unit": "vitest run --config vitest.unit.config.ts" },
      }),
      "apps/web/src/app/page.test.tsx": "",
      "apps/api/package.json": JSON.stringify({ name: "api" }),
      ...fakeVitest,
    });
    const alvo = resolverAlvo(dir, { arquivo: "src/app/page.test.tsx", pacote: "web" }, listarPacotes(dir));
    expect(alvo).toMatchObject({
      dirPacote: join(dir, "apps/web"),
      relWorktree: "apps/web/src/app/page.test.tsx",
      relPacote: "src/app/page.test.tsx",
      runner: "vitest",
      binJs: join(dir, "node_modules/vitest/vitest.mjs"),
      extras: ["--config", "vitest.unit.config.ts"],
    });
    expect(argsIsolado(alvo!)).toEqual(["run", "--config", "vitest.unit.config.ts", "src/app/page.test.tsx"]);
  });

  it("caminho com \\ (Windows) e caminho absoluto dentro do projeto", () => {
    const dir = fixture({
      "package.json": JSON.stringify({ devDependencies: { vitest: "*" } }),
      "src/a.test.ts": "",
      ...fakeVitest,
    });
    expect(resolverAlvo(dir, { arquivo: "src\\a.test.ts".replace(/\\/g, "/") }, [])?.relWorktree).toBe("src/a.test.ts");
    expect(resolverAlvo(dir, { arquivo: join(dir, "src/a.test.ts") }, [])?.relPacote).toBe("src/a.test.ts");
  });

  it("jest: argumentos por caminho exato", () => {
    const dir = fixture({
      "package.json": JSON.stringify({ scripts: { test: "jest" } }),
      "src/a.test.js": "",
      "node_modules/jest/package.json": JSON.stringify({ name: "jest", bin: "./bin/jest.js" }),
      "node_modules/jest/bin/jest.js": "",
    });
    const alvo = resolverAlvo(dir, { arquivo: "src/a.test.js" }, []);
    expect(alvo?.runner).toBe("jest");
    expect(argsIsolado(alvo!)).toEqual(["--ci", "--runTestsByPath", "src/a.test.js"]);
  });

  it("devolve null quando não dá para rodar sozinho (fallback seguro)", () => {
    const semRunner = fixture({ "package.json": "{}", "src/a.test.ts": "" });
    expect(resolverAlvo(semRunner, { arquivo: "src/a.test.ts" }, [])).toBeNull();
    const semArquivo = fixture({ "package.json": JSON.stringify({ devDependencies: { vitest: "*" } }), ...fakeVitest });
    expect(resolverAlvo(semArquivo, { arquivo: "src/sumiu.test.ts" }, [])).toBeNull();
    expect(resolverAlvo(semArquivo, { arquivo: "/fora/do/projeto/a.test.ts" }, [])).toBeNull();
    // pasta "irmã" com o mesmo prefixo (proj vs proj2) também é fora
    expect(resolverAlvo(semArquivo, { arquivo: `${semArquivo}2/src/a.test.ts` }, [])).toBeNull();
  });
});

describe("reconferirFalhas (regra de decisão)", () => {
  const baseFiles = {
    "package.json": JSON.stringify({ devDependencies: { vitest: "*" } }),
    "src/a.test.ts": "a",
    "src/b.test.ts": "b",
    ...fakeVitest,
  };
  const saida = " FAIL  src/a.test.ts > x\n FAIL  src/b.test.ts > y\n";
  const P = "passou" as const;
  const F = "falhou" as const;
  /** Executor falso: decide pelo arquivo e por estar ou não na base. */
  const exec = (r: (arq: string, naBase: boolean) => ResultadoIsolado): Executor =>
    async (_bin, args, cwd) => r(args[args.length - 1]!, cwd.includes("base-falsa"));
  /** Diretório que faz o papel da base (com os arquivos de teste). */
  const baseFalsa = () => {
    const dir = `${fixture({ "src/a.test.ts": "a", "src/b.test.ts": "b" })}-base-falsa`;
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/a.test.ts"), "a");
    writeFileSync(join(dir, "src/b.test.ts"), "b");
    return async () => ({ dir, limpar: async () => {} });
  };
  const semMudanca = { "src/outro.ts": "novo" };

  it("todos passam sozinhos → aprovado com a lista dos que oscilam", async () => {
    const dir = repoComTarefa(baseFiles, semMudanca);
    const r = await reconferirFalhas({ baseBranch: "main", worktree: dir, coletor: coletorDe(saida), orcamentoMs: 60_000, executor: exec(() => P) });
    expect(r.aprovado).toBe(true);
    expect(r.instaveis).toEqual(["src/a.test.ts", "src/b.test.ts"]);
    expect(r.detalhe).toContain("passaram sozinhos");
  });

  it("dá uma segunda chance a quem falha sozinho uma vez", async () => {
    const dir = repoComTarefa(baseFiles, semMudanca);
    let n = 0;
    const r = await reconferirFalhas({ baseBranch: "main",
      worktree: dir,
      coletor: coletorDe(" FAIL  src/a.test.ts\n"),
      orcamentoMs: 60_000,
      executor: async () => (++n > 1 ? P : F),
    });
    expect(r.aprovado).toBe(true);
    expect(n).toBe(2);
  });

  it("sem git (não dá para saber o que a tarefa mudou) → bloqueia", async () => {
    const dir = fixture(baseFiles);
    const r = await reconferirFalhas({ baseBranch: "main", worktree: dir, coletor: coletorDe(saida), orcamentoMs: 60_000, executor: exec(() => P) });
    expect(r.aprovado).toBe(false);
  });

  it("tarefa mexeu na configuração/setup dos testes → bloqueia mesmo se oscilam", async () => {
    for (const arq of ["vitest.config.ts", "src/setupTests.ts", "apps/web/vitest.setup.mts", "src/__mocks__/next/navigation.ts"]) {
      const dir = repoComTarefa(baseFiles, { [arq]: "x" });
      const r = await reconferirFalhas({ baseBranch: "main", worktree: dir, coletor: coletorDe(saida), orcamentoMs: 60_000, executor: exec(() => P) });
      expect(r.aprovado, arq).toBe(false);
      expect(r.motivo).toContain("configuração dos testes");
    }
  });

  it("mudança sem commit num teste também conta como mexido pela tarefa", async () => {
    const dir = repoComTarefa(baseFiles, semMudanca);
    writeFileSync(join(dir, "src/a.test.ts"), "a mexido sem commit");
    const r = await reconferirFalhas({
      worktree: dir,
      coletor: coletorDe(saida),
      baseBranch: "main",
      orcamentoMs: 60_000,
      executor: exec((arq) => (arq === "src/a.test.ts" ? F : P)),
      prepararBase: baseFalsa(),
    });
    expect(r.aprovado).toBe(false);
    expect(r.motivo).toContain("mexido pela tarefa");
  });

  it("falha sozinho num teste mexido pela tarefa → continua bloqueando", async () => {
    const dir = repoComTarefa(baseFiles, { "src/a.test.ts": "a mudado" });
    const r = await reconferirFalhas({
      worktree: dir,
      coletor: coletorDe(saida),
      baseBranch: "main",
      orcamentoMs: 60_000,
      executor: exec((arq) => (arq === "src/a.test.ts" ? F : P)),
      prepararBase: baseFalsa(),
    });
    expect(r.aprovado).toBe(false);
    expect(r.motivo).toContain("src/a.test.ts");
  });

  it("falha sozinho, não foi mexido e também falha na base (2x) → aprovado (já quebrado antes)", async () => {
    const dir = repoComTarefa(baseFiles, semMudanca);
    const r = await reconferirFalhas({
      worktree: dir,
      coletor: coletorDe(saida),
      baseBranch: "main",
      orcamentoMs: 60_000,
      executor: exec((arq) => (arq === "src/b.test.ts" ? F : P)),
      prepararBase: baseFalsa(),
    });
    expect(r).toMatchObject({ aprovado: true, instaveis: ["src/a.test.ts"], jaQuebrados: ["src/b.test.ts"] });
  });

  it("falha sozinho e PASSA na base → a tarefa quebrou: bloqueia", async () => {
    const dir = repoComTarefa(baseFiles, semMudanca);
    const r = await reconferirFalhas({
      worktree: dir,
      coletor: coletorDe(saida),
      baseBranch: "main",
      orcamentoMs: 60_000,
      executor: exec((arq, naBase) => (naBase || arq !== "src/b.test.ts" ? P : F)),
      prepararBase: baseFalsa(),
    });
    expect(r.aprovado).toBe(false);
    expect(r.motivo).toContain("passa sem as mudanças");
  });

  it("na base, estourar o tempo/não abrir NÃO conta como 'já quebrado'", async () => {
    const dir = repoComTarefa(baseFiles, semMudanca);
    const r = await reconferirFalhas({
      worktree: dir,
      coletor: coletorDe(" FAIL  src/b.test.ts\n"),
      baseBranch: "main",
      orcamentoMs: 60_000,
      executor: exec((_arq, naBase) => (naBase ? "erro" : F)),
      prepararBase: baseFalsa(),
    });
    expect(r.aprovado).toBe(false);
    expect(r.motivo).toContain("não terminou");
  });

  it("monorepo: tarefa mexeu em OUTRO pacote → não compara com a base (links de workspace mentiriam)", async () => {
    const mono = {
      "package.json": JSON.stringify({ name: "raiz", workspaces: ["apps/*", "packages/*"] }),
      "apps/web/package.json": JSON.stringify({ name: "web", devDependencies: { vitest: "*" } }),
      "apps/web/src/a.test.ts": "a",
      "packages/ui/package.json": JSON.stringify({ name: "@x/ui" }),
      "packages/ui/index.ts": "export const x = 1;",
      ...fakeVitest,
    };
    const dir = repoComTarefa(mono, { "packages/ui/index.ts": "export const x = 2;" });
    const r = await reconferirFalhas({
      worktree: dir,
      coletor: coletorDe("web:test: FAIL  src/a.test.ts\n"),
      baseBranch: "main",
      orcamentoMs: 60_000,
      executor: exec(() => F),
      prepararBase: baseFalsa(),
    });
    expect(r.aprovado).toBe(false);
    expect(r.motivo).toContain("outro pacote");
  });

  it("base real (worktree temporário + node_modules emprestado + .env copiado): compara de verdade", async () => {
    const dir = repoComTarefa(baseFiles, semMudanca);
    writeFileSync(join(dir, ".env.local"), "SEGREDO=1"); // ignorado? não: só não versionado
    gitIn(dir, "add", "-A");
    gitIn(dir, "commit", "-q", "-m", "env versionado só para o teste não acusar arquivo novo");
    gitIn(dir, "rm", "-q", "--cached", ".env.local");
    writeFileSync(join(dir, ".gitignore"), "node_modules\n.env*\n");
    gitIn(dir, "commit", "-q", "-am", "ignora env");
    const vistos: string[] = [];
    let envNaBase = false;
    const r = await reconferirFalhas({
      worktree: dir,
      coletor: coletorDe(" FAIL  src/b.test.ts\n"),
      baseBranch: "main",
      orcamentoMs: 60_000,
      executor: async (_bin, _args, cwd) => {
        vistos.push(cwd);
        if (cwd.includes("inhouse-base-")) envNaBase = existsSync(join(cwd, ".env.local"));
        return F; // falha sozinho e na base
      },
    });
    expect(r.aprovado).toBe(true);
    expect(vistos.some((c) => c.includes("inhouse-base-"))).toBe(true);
    expect(envNaBase).toBe(true);
    // o worktree temporário foi removido e o node_modules da tarefa continua lá
    expect(gitIn(dir, "worktree", "list")).not.toContain("inhouse-base-");
    expect(existsSync(join(dir, "node_modules/vitest/vitest.mjs"))).toBe(true);
  });

  it("cancelada no meio: para e não aprova", async () => {
    const dir = repoComTarefa(baseFiles, semMudanca);
    let chamadas = 0;
    const r = await reconferirFalhas({ baseBranch: "main",
      worktree: dir,
      coletor: coletorDe(saida),
      orcamentoMs: 60_000,
      executor: async () => {
        chamadas++;
        return P;
      },
      cancelado: () => true,
    });
    expect(r.aprovado).toBe(false);
    expect(chamadas).toBe(0);
  });

  it("fallback seguro: sem arquivos, erro solto, cobertura, FAIL ilegível, pacote sem arquivo, arquivos demais", async () => {
    const dir = repoComTarefa(baseFiles, semMudanca);
    const ok = exec(() => P);
    const casos = [
      "Error: não compilou\n",
      `${saida}⎯⎯ Unhandled Errors ⎯⎯\n`,
      `${saida}ERROR: Coverage for lines (70%) does not meet global threshold (80%)\n`,
      `${saida}FAIL tests/checkout.js\n`,
      `web:test: FAIL  src/a.test.ts\n Failed:    web#test, api#test\n`,
      Array.from({ length: MAX_ARQUIVOS_ISOLADOS + 1 }, (_, i) => ` FAIL  src/t${i}.test.ts`).join("\n"),
    ];
    for (const texto of casos) {
      const r = await reconferirFalhas({ baseBranch: "main", worktree: dir, coletor: coletorDe(texto), orcamentoMs: 60_000, executor: ok });
      expect(r.aprovado, texto.slice(-60)).toBe(false);
    }
  });
});

describe("runGates + reconferência (de verdade, sem mocks de processo)", () => {
  const suite = (sai: number) =>
    `console.log(" FAIL  src/a.test.ts > oscila"); console.log("Test Files  1 failed"); process.exit(${sai});`;
  const pkg = JSON.stringify({ name: "fx", version: "1.0.0", scripts: { test: "node suite.cjs" }, devDependencies: { vitest: "*" } });

  it("suíte falha só por teste que passa sozinho → Testes ok com ressalva", async () => {
    const dir = repoComTarefa({ "package.json": pkg, "suite.cjs": suite(1), "src/a.test.ts": "", ...fakeVitest }, { "src/x.ts": "" });
    const [r] = await runGates("t-instavel", dir, { baseBranch: "main" });
    expect(r).toMatchObject({ name: "Testes", ok: true, ressalva: RESSALVA_INSTAVEIS });
    expect(r!.output).toContain("src/a.test.ts");
    expect(r!.output).toContain("oscila"); // saída original preservada para conferência
    expect(r).not.toHaveProperty("coletor");
    const nota = notaRessalvas({ gates: [r!] });
    expect(nota).toContain("Verificações com ressalva");
    expect(nota).not.toContain("Saída da rodada completa");
  });

  it("teste novo da tarefa que falha sozinho → Testes continua ✗ com o motivo", async () => {
    const dir = repoComTarefa(
      {
        "package.json": pkg,
        "suite.cjs": suite(1),
        "node_modules/vitest/package.json": JSON.stringify({ name: "vitest", bin: { vitest: "vitest.mjs" } }),
        "node_modules/vitest/vitest.mjs": "process.exit(1)\n",
      },
      { "src/a.test.ts": "" },
    );
    const [r] = await runGates("t-real", dir, { baseBranch: "main" });
    expect(r!.ok).toBe(false);
    expect(r!.ressalva).toBeUndefined();
    expect(r!.output).toContain("oscila");
    expect(r!.output).toContain("mexido pela tarefa");
  });

  it("falha sem arquivo identificável → comportamento antigo (✗)", async () => {
    const dir = fixture({
      "package.json": JSON.stringify({ name: "fx", version: "1.0.0", scripts: { test: "node -e \"process.exit(1)\"" } }),
    });
    const [r] = await runGates("t-sem-arquivo", dir);
    expect(r!.ok).toBe(false);
    expect(notaRessalvas({ gates: [r!] })).toBe("");
  });
});
