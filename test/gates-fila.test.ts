/**
 * Fila das verificações entre espaços: com INHOUSE_MAX_VERIFICACOES=1, duas
 * tarefas verificando ao mesmo tempo rodam uma depois da outra (caso real: 10
 * espaços rodando a suíte juntos num Mac de 10 CPUs deixavam os testes instáveis).
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../server/events.js", () => ({ broadcast: vi.fn(), addClient: vi.fn() }));
vi.mock("../server/store.js", () => ({ transcriptAppend: vi.fn() }));

describe("runGates: fila global das verificações", () => {
  it("com teto 1, duas tarefas não rodam as verificações ao mesmo tempo; a segunda avisa que espera a vez", async () => {
    process.env.INHOUSE_MAX_VERIFICACOES = "1";
    vi.resetModules();
    const { runGates } = await import("../server/services/gates.js");
    const { transcriptAppend } = await import("../server/store.js");
    const log = join(mkdtempSync(join(tmpdir(), "inhouse-fila-")), "log.txt");
    writeFileSync(log, "");
    const projeto = (nome: string) => {
      const dir = mkdtempSync(join(tmpdir(), `inhouse-fila-${nome}-`));
      const script =
        `const fs=require('fs');fs.appendFileSync(${JSON.stringify(log)},'ini ${nome}\\n');` +
        `setTimeout(()=>fs.appendFileSync(${JSON.stringify(log)},'fim ${nome}\\n'),400)`;
      writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: `node -e "${script.replace(/"/g, '\\"')}"` } }));
      return dir;
    };
    try {
      const [a, b] = await Promise.all([runGates("t-a", projeto("a")), runGates("t-b", projeto("b"))]);
      expect(a.every((g) => g.ok) && b.every((g) => g.ok)).toBe(true);
      const linhas = readFileSync(log, "utf8").trim().split("\n");
      // ini X, fim X, ini Y, fim Y — nunca intercalado.
      expect(linhas).toHaveLength(4);
      expect(linhas[0]!.slice(4)).toBe(linhas[1]!.slice(4));
      expect(linhas[0]!.startsWith("ini") && linhas[1]!.startsWith("fim")).toBe(true);
      const avisos = vi.mocked(transcriptAppend).mock.calls.map((c) => (c[1] as { text: string }).text);
      expect(avisos.some((t) => t.startsWith("Esperando a vez"))).toBe(true);
    } finally {
      delete process.env.INHOUSE_MAX_VERIFICACOES;
      vi.resetModules();
    }
  }, 30_000);
});
