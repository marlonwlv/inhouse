/**
 * Testes instáveis fora da tarefa não travam o gate "Testes": extração dos
 * arquivos que falharam (vitest/jest/turbo, POSIX e Windows), resolução do
 * runner em monorepo, regra de decisão e a integração real com runGates.
 */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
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
  RESSALVA_ACEITA,
  RESSALVA_INSTAVEIS,
  RESSALVA_JA_FALHAVA,
  argsIsolado,
  assinaturaDaLinha,
  compararComBase,
  espelharNodeModules,
  mudaAmbienteDosTestes,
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

  it("pnpm -r (monorepo pnpm): tira o prefixo 'pasta script:' e guarda a pasta do pacote", () => {
    // Formato real do pnpm 9 com 2+ pacotes (caso leapy-edtech/leapy, vitest com projects).
    expect(falhaDaLinha("apps/web test:  FAIL  |unit| tests/unit/client/menu.test.tsx > Menu > abre")).toEqual({
      arquivo: "tests/unit/client/menu.test.tsx",
      pacote: "apps/web",
    });
    expect(falhaDaLinha("apps/web test:  ❯ |unit| tests/unit/b.test.tsx (3 tests | 1 failed) 20ms")).toEqual({
      arquivo: "tests/unit/b.test.tsx",
      pacote: "apps/web",
    });
    expect(falhaDaLinha("packages/core test:unit: \u001b[31m FAIL \u001b[39m src/x.test.ts")).toEqual({
      arquivo: "src/x.test.ts",
      pacote: "packages/core",
    });
    expect(falhaDaLinha("apps/web test:  ✓ |unit| tests/unit/c.test.tsx (2 tests) 5ms")).toBeNull();
    // "apps/web test: Failed" marca o pacote que falhou (para bloquear falha sem arquivo).
    expect([...coletorDe("apps/web test:  FAIL  |unit| tests/unit/a.test.tsx\napps/web test: Failed\n").pacotesFalhos]).toEqual(["apps/web"]);
    expect([...coletorDe("packages/db test: Failed\n").pacotesFalhos]).toEqual(["packages/db"]);
  });

  it("Unhandled Errors com arquivo de origem: o arquivo entra na lista (não é erro solto)", () => {
    // Trecho real (leapy apps/web, project unit com isolate:false, main 08e9ea4c), com o prefixo do pnpm -r.
    const saida = [
      "apps/web test:  FAIL  |unit| tests/unit/client-pulsos/send-lembrete.test.tsx > envia",
      "apps/web test: ⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯",
      "apps/web test: Vitest caught 2 unhandled errors during the test run.",
      "apps/web test: ⎯⎯⎯⎯⎯ Uncaught Exception ⎯⎯⎯⎯⎯",
      "apps/web test: TypeError: toast.info is not a function",
      'apps/web test: This error originated in "tests/unit/client-pulsos/send-lembrete.test.tsx" test file. It doesn\'t mean the error was thrown inside the file itself, but while it was running.',
      "apps/web test: ⎯⎯⎯⎯ Unhandled Rejection ⎯⎯⎯⎯⎯",
      "apps/web test: TypeError: Cannot read properties of undefined (reading 'filter')",
      'apps/web test: This error originated in "tests/unit/client/client-shell.regression-1.test.tsx" test file. It doesn\'t mean the error was thrown inside the file itself, but while it was running.',
      "apps/web test: Failed",
    ].join("\n");
    const c = coletorDe(saida);
    expect(c.erroSolto).toBeNull();
    expect(c.falhas()).toEqual([
      { arquivo: "tests/unit/client-pulsos/send-lembrete.test.tsx", pacote: "apps/web" },
      { arquivo: "tests/unit/client/client-shell.regression-1.test.tsx", pacote: "apps/web" },
    ]);
  });

  it("Unhandled Errors sem origem (ou com menos origens que erros) continua erro solto", () => {
    expect(coletorDe("⎯⎯ Unhandled Errors ⎯⎯\nVitest caught 1 unhandled error during the test run.\n⎯⎯ Unhandled Rejection ⎯⎯\nError: x\n").erroSolto).toContain("Unhandled");
    const parcial = [
      "⎯⎯ Unhandled Errors ⎯⎯",
      "Vitest caught 2 unhandled errors during the test run.",
      "⎯⎯ Uncaught Exception ⎯⎯",
      'This error originated in "src/a.test.ts" test file.',
      "⎯⎯ Uncaught Exception ⎯⎯",
      "Error: sem origem",
    ].join("\n");
    expect(coletorDe(parcial).erroSolto).toContain("Unhandled");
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

  it("monorepo pnpm: acha o pacote pela pasta do prefixo do pnpm -r", () => {
    const dir = fixture({
      "package.json": JSON.stringify({ name: "raiz", scripts: { test: "pnpm -r --if-present test" } }),
      "apps/web/package.json": JSON.stringify({
        name: "@leapy/web",
        scripts: { "test:unit": "node scripts/test-unit.mjs", "test:integration": "vitest run --project integration --isolate" },
      }),
      "apps/web/tests/unit/a.test.tsx": "",
      "packages/core/package.json": JSON.stringify({ name: "@leapy/core", scripts: { test: "vitest run" } }),
      "packages/core/tests/unit/a.test.tsx": "",
      "apps/web/node_modules/vitest/package.json": JSON.stringify({ name: "vitest", bin: { vitest: "vitest.mjs" } }),
      "apps/web/node_modules/vitest/vitest.mjs": "",
    });
    const alvo = resolverAlvo(dir, { arquivo: "tests/unit/a.test.tsx", pacote: "apps/web" }, listarPacotes(dir));
    expect(alvo).toMatchObject({
      dirPacote: join(dir, "apps/web"),
      relWorktree: "apps/web/tests/unit/a.test.tsx",
      runner: "vitest",
      extras: [],
    });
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
      `${saida}packages/db test: Failed\n`, // pnpm -r: pacote falhou sem apontar arquivo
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

  it("monorepo pnpm (pnpm -r com prefixo 'apps/web test:') → Testes ok com ressalva", async () => {
    // Reproduz o caso real: a saída vem prefixada pelo pnpm -r e o vitest marca o project (|unit|).
    const suitePnpm =
      'console.log("apps/web test:  FAIL  |unit| tests/unit/menu.test.tsx > Menu > abre");' +
      'console.log("apps/web test: Failed");' +
      'console.log("ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL"); process.exit(1);';
    const dir = repoComTarefa(
      {
        "package.json": JSON.stringify({ name: "raiz", version: "1.0.0", scripts: { test: "node suite.cjs" } }),
        "suite.cjs": suitePnpm,
        "apps/web/package.json": JSON.stringify({ name: "@leapy/web", scripts: { "test:integration": "vitest run --isolate" } }),
        "apps/web/tests/unit/menu.test.tsx": "",
        "apps/web/node_modules/vitest/package.json": JSON.stringify({ name: "vitest", bin: { vitest: "vitest.mjs" } }),
        "apps/web/node_modules/vitest/vitest.mjs": "process.exit(0)\n",
      },
      { "apps/web/src/calculadora.ts": "" },
    );
    const [r] = await runGates("t-pnpm", dir, { baseBranch: "main" });
    expect(r).toMatchObject({ name: "Testes", ok: true, ressalva: RESSALVA_INSTAVEIS });
    expect(r!.output).toContain("apps/web/tests/unit/menu.test.tsx");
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

describe("comparação da suíte inteira com a versão principal", () => {
  it("assinatura: sem cores, sem pasta do projeto, posição e tempos viram #, pilha fica de fora", () => {
    const raiz = "/home/x/proj";
    expect(assinaturaDaLinha("\u001b[31mError\u001b[39m: Cannot find module './a.js' imported from '/home/x/proj/src/setup.ts:12:3'", [raiz])).toBe(
      "Error: Cannot find module './a.js' imported from '<raiz>/src/setup.ts:#:#'",
    );
    expect(assinaturaDaLinha("    at Object.<anonymous> (/home/x/proj/a.ts:1:1)", [raiz])).toBeNull();
    expect(assinaturaDaLinha(" ❯ src/setup.ts:1:1", [raiz])).toBeNull();
    expect(assinaturaDaLinha(" Test Files  2 failed (2)", [raiz])).toBeNull();
    expect(assinaturaDaLinha("SyntaxError: Unexpected token (3:4)", [raiz])).toBe("SyntaxError: Unexpected token (#:#)");
    // Valores da asserção ficam: outra asserção quebrada no mesmo arquivo é outra falha.
    expect(assinaturaDaLinha("AssertionError: expected 5 to be 6 // Object.is equality")).not.toBe(
      assinaturaDaLinha("AssertionError: expected 1 to be 2 // Object.is equality"),
    );
    expect(assinaturaDaLinha("Error: Test timed out in 5000ms.")).toBe("Error: Test timed out in #ms.");
    // Mesma linha vinda de pastas diferentes (tarefa x base temporária) → mesma assinatura.
    const a = new ColetorFalhas("/tmp/tarefa");
    const b = new ColetorFalhas("/tmp/base-123/base");
    a.add("Error: falhou em /tmp/tarefa/src/db.ts\n");
    b.add("Error: falhou em /tmp/base-123/base/src/db.ts\n");
    a.fim();
    b.fim();
    expect([...a.assinaturas]).toEqual([...b.assinaturas]);
  });

  const col = (raiz: string, texto: string) => {
    const c = new ColetorFalhas(raiz);
    c.add(texto);
    c.fim();
    return c;
  };

  it("monorepo pnpm com testes instáveis (caso Matheus, leapy): arquivos lidos pelo prefixo do pnpm -r → botão 'Seguir mesmo assim'", () => {
    // Sem reconhecer o prefixo "apps/web test: ", o coletor não achava arquivo nenhum
    // e a comparação nunca chegava ao caso "instável" do #27.
    const rodada = (arqs: string[]) =>
      [
        ...arqs.map((a) => `apps/web test:  FAIL  |unit| tests/unit/${a}.test.tsx > X > y`),
        "apps/web test: ⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯",
        "apps/web test: Vitest caught 1 unhandled error during the test run.",
        "apps/web test: ⎯⎯⎯⎯⎯ Uncaught Exception ⎯⎯⎯⎯⎯",
        "apps/web test: TypeError: toast.info is not a function",
        `apps/web test: This error originated in "tests/unit/${arqs[0]}.test.tsx" test file. It doesn't mean the error was thrown inside the file itself, but while it was running.`,
        "apps/web test: Failed",
        " ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL  @leapy/web@0.0.0 test: `pnpm test:unit && pnpm test:integration`",
      ].join("\n") + "\n";
    const tarefa = col("/t", rodada(["a", "b", "c", "d"]));
    const base = col("/b", rodada(["c", "e", "f", "g", "h"]));
    expect(tarefa.erroSolto).toBeNull();
    expect(tarefa.falhas().map((f) => f.arquivo)).toEqual(["tests/unit/a.test.tsx", "tests/unit/b.test.tsx", "tests/unit/c.test.tsx", "tests/unit/d.test.tsx"]);
    expect(compararComBase(tarefa, base, new Set(["apps/web/src/plano-recuperacao.tsx"]))).toMatchObject({
      igual: false,
      jaNaPrincipal: true,
      instavel: true,
      reaceitavel: false,
    });
  });

  it("compararComBase: igual, erro novo (dúvida), arquivo novo, teste mexido, pacote novo, erro solto só na tarefa", () => {
    const base = col("/b", " FAIL  src/a.test.ts\nError: banco indisponível\n");
    expect(compararComBase(col("/t", " FAIL  /t/src/a.test.ts\nError: banco indisponível\n"), base, new Set(["src/x.ts"]))).toEqual({ igual: true, jaNaPrincipal: true });
    expect(compararComBase(col("/t", " FAIL  src/a.test.ts\nError: outra coisa\n"), base, new Set())).toMatchObject({
      igual: false,
      jaNaPrincipal: true,
      errosSoNaTarefa: ["Error: outra coisa"],
    });
    // Falha tudo o que falha na principal e mais um arquivo: provável regressão da tarefa → sem botão (o Claude conserta).
    expect(compararComBase(col("/t", " FAIL  src/a.test.ts\n FAIL  src/b.test.ts\n"), base, new Set())).toMatchObject({ igual: false, jaNaPrincipal: false });
    // Testes instáveis: cada lado derruba arquivos que o outro não derrubou → só o botão (nunca sozinho).
    expect(compararComBase(col("/t", " FAIL  src/b.test.ts\n"), base, new Set())).toMatchObject({
      igual: false,
      jaNaPrincipal: true,
      instavel: true,
      reaceitavel: false,
      errosSoNaTarefa: ["§arquivo:::src/b.test.ts"],
    });
    expect(compararComBase(col("/t", " FAIL  src/a.test.ts\n"), base, new Set(["apps/web/src/a.test.ts"]))).toMatchObject({ igual: false, jaNaPrincipal: false });
    expect(compararComBase(col("/t", " Failed:    web#test\n"), col("/b", "Error: x\n"), new Set())).toMatchObject({ igual: false, jaNaPrincipal: false });
    expect(compararComBase(col("/t", "⎯⎯ Unhandled Errors ⎯⎯\n"), col("/b", "Error: x\n"), new Set())).toMatchObject({
      igual: false,
      jaNaPrincipal: true,
      errosSoNaTarefa: expect.arrayContaining(["§erro-solto"]),
    });
    const muitos = Array.from({ length: 60 }, (_, i) => `Error: novo ${i}`).join("\n");
    expect(compararComBase(col("/t", ` FAIL  src/a.test.ts\n${muitos}\n`), base, new Set())).toMatchObject({ igual: false, jaNaPrincipal: true, reaceitavel: false });
    expect(compararComBase(col("/t", "⎯⎯ Unhandled Errors ⎯⎯\n"), col("/b", "⎯⎯ Unhandled Errors ⎯⎯\n"), new Set())).toMatchObject({ igual: true });
  });

  it("compararComBase: testes instáveis (grupos diferentes a cada rodada, monorepo turbo) → botão; teste mexido pela tarefa → nunca", () => {
    const base = col("/b", "web:test:  FAIL  src/exportar.test.tsx > menu\nweb:test:  FAIL  src/vagas.test.tsx\nweb:test: Error: timeout\n Failed:    web#test\n");
    const tarefa = col(
      "/t",
      "web:test:  FAIL  src/secretaria.test.tsx\nweb:test:  FAIL  src/candidatos.test.tsx\nweb:test:  FAIL  src/coletas.test.tsx\nweb:test: Error: outro\n Failed:    web#test\n",
    );
    const c = compararComBase(tarefa, base, new Set(["apps/web/src/backoffice/aprendizes.tsx", "apps/web/src/backoffice/aprendizes.test.tsx"]));
    expect(c).toMatchObject({ igual: false, jaNaPrincipal: true, instavel: true });
    expect(c.errosSoNaTarefa).toEqual(["§arquivo:web::src/secretaria.test.tsx", "§arquivo:web::src/candidatos.test.tsx", "§arquivo:web::src/coletas.test.tsx"]);
    expect(c.motivo).toContain("mudam de uma rodada para outra");
    // Um dos que falham foi mexido pela tarefa: é dela, sem botão — mesmo com a principal falhando.
    expect(
      compararComBase(tarefa, base, new Set(["apps/web/src/coletas.test.tsx"])),
    ).toMatchObject({ igual: false, jaNaPrincipal: false });
    // Pacote que só falha com a tarefa: não vira "instável".
    expect(
      compararComBase(col("/t", "api:test:  FAIL  src/x.test.ts\n Failed:    api#test\n"), base, new Set()),
    ).toMatchObject({ jaNaPrincipal: false, motivo: expect.stringContaining("api") });
    // Mesmo teste mexido, e ele também falha na principal: continua sendo da tarefa.
    expect(compararComBase(col("/t", " FAIL  src/a.test.ts\n"), col("/b", " FAIL  src/a.test.ts\n"), new Set(["src/a.test.ts"]))).toMatchObject({ jaNaPrincipal: false });
  });

  it("mudaAmbienteDosTestes: dependências, lockfiles, tsconfig, turbo e a config dos testes", () => {
    for (const f of ["package.json", "apps/web/package.json", "package-lock.json", "pnpm-lock.yaml", "tsconfig.base.json", "turbo.json", "vitest.config.ts", "src/setupTests.ts"]) {
      expect(mudaAmbienteDosTestes(f), f).toBe(true);
    }
    for (const f of ["src/calc.ts", "apps/web/src/page.tsx", "README.md"]) expect(mudaAmbienteDosTestes(f), f).toBe(false);
  });

  it("espelharNodeModules: links de workspace apontam para o pacote DA BASE; o resto, para o da tarefa", () => {
    const tarefa = fixture({
      "packages/ui/package.json": JSON.stringify({ name: "@app/ui" }),
      "packages/ui/index.js": "tarefa",
      "node_modules/vitest/package.json": "{}",
      "node_modules/.package-lock.json": "{}",
    });
    mkdirSync(join(tarefa, "node_modules/@app"), { recursive: true });
    symlinkSync(join(tarefa, "packages/ui"), join(tarefa, "node_modules/@app/ui"), process.platform === "win32" ? "junction" : "dir");
    const base = fixture({ "packages/ui/package.json": JSON.stringify({ name: "@app/ui" }), "packages/ui/index.js": "base" });
    const links = espelharNodeModules(join(tarefa, "node_modules"), join(base, "node_modules"), tarefa, base);
    expect(realpathSync(join(base, "node_modules/@app/ui"))).toBe(realpathSync(join(base, "packages/ui")));
    expect(realpathSync(join(base, "node_modules/vitest"))).toBe(realpathSync(join(tarefa, "node_modules/vitest")));
    expect(lstatSync(join(base, "node_modules/.package-lock.json")).isFile()).toBe(true);
    expect(links.length).toBeGreaterThanOrEqual(2);
  });
});

describe("runGates + comparação com a versão principal (de verdade)", () => {
  // Suíte que quebra no "setup" compartilhado: nenhuma linha FAIL, só o erro.
  const suite = `const fs=require("fs"); if (fs.existsSync("src/ambiente.txt")) { console.error("Error: " + fs.readFileSync("src/ambiente.txt","utf8").trim()); console.log("Test Files  no tests"); process.exit(1); } process.exit(0);`;
  const pkg = JSON.stringify({ name: "fx", version: "1.0.0", scripts: { test: "node suite.cjs" }, devDependencies: { vitest: "*" } });
  const baseFiles = { "package.json": pkg, "suite.cjs": suite, "src/ambiente.txt": "banco de testes indisponível", ...fakeVitest };

  it("falha de setup igual na principal e a tarefa não mexeu nela → Testes ✓ com ressalva", async () => {
    const dir = repoComTarefa(baseFiles, { "src/calc.ts": "export const soma = 1;" });
    const [r] = await runGates("t-principal", dir, { baseBranch: "main" });
    expect(r).toMatchObject({ name: "Testes", ok: true, ressalva: RESSALVA_JA_FALHAVA });
    expect(r!.output).toContain("versão principal");
    expect(r!.falhaNaPrincipal).toBeUndefined();
    expect(notaRessalvas({ gates: [r!] })).toContain("já falhavam na versão principal");
  });

  it("projeto numa subpasta do repositório: a principal roda na mesma subpasta", async () => {
    const prefixar = (o: Record<string, string>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [`app/${k}`, v]));
    const dir = repoComTarefa(prefixar(baseFiles), { "app/src/calc.ts": "export const soma = 1;" });
    const [r] = await runGates("t-sub", join(dir, "app"), { baseBranch: "main" });
    expect(r).toMatchObject({ name: "Testes", ok: true, ressalva: RESSALVA_JA_FALHAVA });
  });

  it("principal também falha, mas com erro diferente → ✗ marcado falhaNaPrincipal; aceita pela pessoa → ✓ com ressalva", async () => {
    const dir = repoComTarefa(baseFiles, { "src/ambiente.txt": "porta 5432 recusada" });
    const [r] = await runGates("t-duvida", dir, { baseBranch: "main" });
    expect(r).toMatchObject({ name: "Testes", ok: false, falhaNaPrincipal: true });
    expect(r!.output).toContain("também falham lá");
    expect(r!.errosSoNaTarefa).toEqual(["Error: porta 5432 recusada"]);
    const [aceito] = await runGates("t-duvida", dir, { baseBranch: "main", falhaAceita: r!.errosSoNaTarefa });
    expect(aceito).toMatchObject({ ok: true, ressalva: RESSALVA_ACEITA });
    // Depois do aceite, um erro NOVO da tarefa volta a bloquear.
    writeFileSync(join(dir, "src/ambiente.txt"), "outro erro novo");
    const [novo] = await runGates("t-duvida", dir, { baseBranch: "main", falhaAceita: r!.errosSoNaTarefa });
    expect(novo).toMatchObject({ ok: false, falhaNaPrincipal: true });
  });

  it("os testes passam na principal → a tarefa quebrou: ✗ sem botão de aceitar (mesmo aceito antes)", async () => {
    const semErro = { ...baseFiles } as Record<string, string>;
    delete semErro["src/ambiente.txt"];
    const dir = repoComTarefa(semErro, { "src/ambiente.txt": "quebrei" });
    const [r] = await runGates("t-quebrou", dir, { baseBranch: "main", falhaAceita: ["Error: quebrei", "Error: banco de testes indisponível"] });
    expect(r!.ok).toBe(false);
    expect(r!.falhaNaPrincipal).toBeUndefined();
    expect(r!.output).toContain("passam na versão principal");
  });

  it("testes instáveis: cada rodada derruba arquivos diferentes (na principal também) → ✗ com botão; nunca libera sozinho", async () => {
    // Contador fora do repositório: a 1ª rodada (tarefa) e a 2ª (principal) derrubam grupos diferentes.
    const contador = join(mkdtempSync(join(tmpdir(), "inhouse-rodada-")), "n");
    const grupos = [["exportar", "secretaria"], ["vagas", "candidatos"], ["coletas", "secretaria"], ["vagas", "exportar"]];
    const flaky =
      `const fs=require("fs"); const c=${JSON.stringify(contador)}; const n=fs.existsSync(c)?Number(fs.readFileSync(c,"utf8")):0; fs.writeFileSync(c,String(n+1));` +
      `const g=${JSON.stringify(grupos)}[n%4]; for (const x of g) console.log(" FAIL  src/"+x+".test.ts > tela > carrega"); ` +
      `console.log("⎯⎯ Unhandled Errors ⎯⎯"); console.error("Error: worker "+n+" interrompido"); process.exit(1);`;
    const arquivos = {
      "package.json": pkg,
      "suite.cjs": flaky,
      ...fakeVitest,
      ...Object.fromEntries(["exportar", "secretaria", "vagas", "candidatos", "coletas", "aprendizes"].map((x) => [`src/${x}.test.ts`, "// teste\n"])),
    };
    const dir = repoComTarefa(arquivos, { "src/aprendizes.ts": "export const tag = 'plano de recuperação';" });
    const [r] = await runGates("t-flaky", dir, { baseBranch: "main" });
    expect(r).toMatchObject({ name: "Testes", ok: false, falhaNaPrincipal: true, testesInstaveis: true });
    expect(r!.errosSoNaTarefa).toEqual(["§arquivo:::src/exportar.test.ts", "§arquivo:::src/secretaria.test.ts"]);
    expect(r!.comparacao).toContain("mudam de uma rodada para outra");
    expect(r!.output).toContain("versão principal");
    // Aceito pela pessoa: rodada seguinte com arquivo novo (coletas) → botão de novo, não libera sozinho.
    const [depois] = await runGates("t-flaky", dir, { baseBranch: "main", falhaAceita: r!.errosSoNaTarefa });
    expect(depois).toMatchObject({ ok: false, falhaNaPrincipal: true });
  });

  it("testes instáveis, mas um dos que falham foi mexido pela tarefa → ✗ sem botão", async () => {
    const contador = join(mkdtempSync(join(tmpdir(), "inhouse-rodada-")), "n");
    const flaky =
      `const fs=require("fs"); const c=${JSON.stringify(contador)}; const n=fs.existsSync(c)?Number(fs.readFileSync(c,"utf8")):0; fs.writeFileSync(c,String(n+1));` +
      `console.log(" FAIL  src/"+(n%2?"vagas":"aprendizes")+".test.ts"); console.log("⎯⎯ Unhandled Errors ⎯⎯"); process.exit(1);`;
    const arquivos = { "package.json": pkg, "suite.cjs": flaky, ...fakeVitest, "src/vagas.test.ts": "//\n", "src/aprendizes.test.ts": "//\n" };
    const dir = repoComTarefa(arquivos, { "src/aprendizes.test.ts": "// mexido pela tarefa\n" });
    const [r] = await runGates("t-flaky-tocado", dir, { baseBranch: "main" });
    expect(r!.ok).toBe(false);
    expect(r!.falhaNaPrincipal).toBeUndefined();
    expect(r!.comparacao).toContain("aprendizes.test.ts");
  });

  it("a tarefa mexeu nas dependências/config → não compara e não oferece aceitar", async () => {
    const dir = repoComTarefa(baseFiles, { "turbo.json": "{}" });
    const [r] = await runGates("t-config", dir, { baseBranch: "main", falhaAceita: ["Error: quebrei", "Error: banco de testes indisponível"] });
    expect(r!.ok).toBe(false);
    expect(r!.falhaNaPrincipal).toBeUndefined();
    expect(r!.output).toContain("turbo.json");
  });
});
