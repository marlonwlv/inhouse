/**
 * Verificações automáticas ("gates") rodadas no worktree após a execução:
 * TypeScript, Lint e Testes — conforme o que o projeto tiver configurado.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { GateResult } from "../../shared/types.js";
import { claudeEnv } from "../config.js";
import { matarFilho, spawnOpcoes, spawnPortatil } from "../platform.js";
import { fakeGateResults } from "../debug/fakeModel.js";
import { isFakeModelActive } from "../debug/flag.js";
import { broadcast } from "../events.js";
import { transcriptAppend } from "../store.js";
import { timeoutVerificacoesMs } from "../workflow/config.js";
import { acquire, limiteInfo } from "./limiter.js";
import { lastLines } from "./proc.js";
import {
  ColetorFalhas,
  compararSuiteComPrincipal,
  MARCA_SAIDA_ORIGINAL,
  RESSALVA_ACEITA,
  RESSALVA_JA_FALHAVA,
  RESSALVA_INSTAVEIS,
  reconferirFalhas,
} from "./testesInstaveis.js";

/** Minutos legíveis para as mensagens ("30 minutos", "1 minuto", "90 segundos"). */
export function duracaoLegivel(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)} segundos`;
  const min = Math.round(ms / 60_000);
  return min === 1 ? "1 minuto" : `${min} minutos`;
}

/** Texto que acompanha uma verificação interrompida por tempo (não é falha do comando). */
export function mensagemTempoEsgotado(ms: number): string {
  return (
    `Tempo esgotado: a verificação passou do limite de ${duracaoLegivel(ms)} e foi interrompida. ` +
    "Isso NÃO quer dizer que algo falhou — ela só não terminou a tempo."
  );
}

export function detectGates(worktreePath: string): { name: string; command: string[] }[] {
  let scripts: Record<string, string> = {};
  const pkgPath = join(worktreePath, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> };
      scripts = pkg.scripts ?? {};
    } catch {
      // package.json inválido: segue sem scripts (gate nenhum via npm)
    }
  }

  const gates: { name: string; command: string[] }[] = [];
  if (scripts["typecheck"]) {
    gates.push({ name: "TypeScript", command: ["npm", "run", "typecheck"] });
  } else if (existsSync(join(worktreePath, "tsconfig.json"))) {
    // Projeto TS sem script typecheck: roda o tsc direto.
    const tscLocal = existsSync(join(worktreePath, "node_modules", ".bin", "tsc"));
    gates.push({
      name: "TypeScript",
      command: tscLocal ? ["node_modules/.bin/tsc", "--noEmit"] : ["npx", "tsc", "--noEmit"],
    });
  }
  if (scripts["lint"]) gates.push({ name: "Lint", command: ["npm", "run", "lint"] });
  if (scripts["test"]) gates.push({ name: "Testes", command: ["npm", "run", "test"] });
  return gates;
}

/** Anuncia um resultado de gate (SSE + transcript), como a UI espera. */
function reportarGate(taskId: string, result: GateResult): void {
  broadcast({ type: "gate_result", taskId, gate: result });
  const item = {
    kind: "system" as const,
    text: `Verificação ${result.name}: ${
      result.ok ? (result.ressalva ? `passou com ressalva — ${result.ressalva}` : "passou") : result.timedOut ? "não terminou a tempo (limite de tempo esgotado)" : "falhou"
    }`,
    at: new Date().toISOString(),
  };
  transcriptAppend(taskId, item);
  broadcast({ type: "transcript", taskId, item });
}

/**
 * Roda todos os gates em sequência (não para no primeiro que falhar). Cada um tem
 * o seu limite de tempo: `opts.timeoutMs` ou `verificacoes.timeoutMinutos` do
 * inhouse.config.json (espaço → pasta principal → global), padrão 30 min.
 */
export async function runGates(
  taskId: string,
  worktreePath: string,
  opts: {
    pastaPrincipal?: string;
    timeoutMs?: number;
    /** Branch principal do projeto (base para "já falhava antes da tarefa"). */
    baseBranch?: string;
    /** Tarefa cancelada: a reconferência dos testes para de abrir processos. */
    cancelado?: () => boolean;
    /**
     * A pessoa já aceitou seguir com a falha que existe na versão principal (os
     * erros que só a tarefa tinha naquele momento): se a comparação confirmar de
     * novo a falha na principal, sem erro novo, o gate passa com ressalva.
     */
    falhaAceita?: string[];
  } = {},
): Promise<GateResult[]> {
  // Modo debug: resultados canned por cenário (null = o cenário pede gates reais).
  const canned = isFakeModelActive() ? fakeGateResults(taskId) : null;
  if (canned) {
    for (const result of canned) reportarGate(taskId, result);
    return canned;
  }

  const timeoutMs = opts.timeoutMs ?? timeoutVerificacoesMs(worktreePath, opts.pastaPrincipal);
  const gates = detectGates(worktreePath);
  if (gates.length === 0) return [];
  // Vários espaços verificando ao mesmo tempo derrubam a máquina e deixam os
  // testes instáveis: espera a vez (a espera não conta no limite de tempo).
  const fila = limiteInfo("verificacoes");
  if (fila.emUso >= fila.max) {
    avisar(
      taskId,
      `Esperando a vez: outras ${fila.emUso} tarefas estão rodando as verificações agora. Rodar todas juntas deixa o computador lento e faz os testes falharem à toa.`,
    );
  }
  const liberar = await acquire("verificacoes");
  const results: GateResult[] = [];
  try {
    for (const gate of gates) {
      if (opts.cancelado?.()) break;
      let result = await runGate(gate, worktreePath, timeoutMs);
      if (gate.name === "Testes" && !result.ok && !result.timedOut && result.coletor) {
        result = await reconferirTestes(taskId, worktreePath, result, timeoutMs, opts);
      }
      delete result.coletor;
      results.push(result);
      reportarGate(taskId, result);
    }
  } finally {
    liberar();
  }
  return results;
}

/** Mensagem de sistema no transcript (progresso da reconferência). */
function avisar(taskId: string, text: string): void {
  const item = { kind: "system" as const, text, at: new Date().toISOString() };
  transcriptAppend(taskId, item);
  broadcast({ type: "transcript", taskId, item });
}

/**
 * O gate de testes falhou. 1) Reexecuta sozinhos só os arquivos que falharam: se
 * a falha é de teste que oscila (ou já quebrado antes, fora do que a tarefa
 * mexeu), aprova com ressalva. 2) Se isso não deu para decidir (erro de setup
 * compartilhado, falha fora de arquivo de teste, muitos arquivos, monorepo…),
 * roda a suíte inteira na versão principal e compara. Senão devolve a falha
 * original — marcada com `falhaNaPrincipal` quando a principal também falha.
 */
async function reconferirTestes(
  taskId: string,
  cwd: string,
  falha: GateComColetor,
  timeoutMs: number,
  opts: { baseBranch?: string; cancelado?: () => boolean; falhaAceita?: string[] },
): Promise<GateComColetor> {
  const inicio = Date.now();
  // O que sobrou do limite da verificação, com um piso (até 10 min) para a suíte
  // que demorou quase o limite todo ainda poder ser reconferida.
  const orcamentoMs = Math.max(timeoutMs - falha.durationMs, Math.min(timeoutMs, 10 * 60_000));
  const r = await reconferirFalhas({
    worktree: cwd,
    coletor: falha.coletor!,
    baseBranch: opts.baseBranch,
    orcamentoMs,
    aviso: (t) => avisar(taskId, t),
    cancelado: opts.cancelado,
  });
  if (r.aprovado) {
    return {
      name: falha.name,
      command: falha.command,
      ok: true,
      durationMs: falha.durationMs + (Date.now() - inicio),
      ressalva: r.jaQuebrados.length ? RESSALVA_JA_FALHAVA : RESSALVA_INSTAVEIS,
      // O detalhe vem antes da marca; a saída original fica para quem quiser conferir.
      output: [r.detalhe, MARCA_SAIDA_ORIGINAL, lastLines(falha.output ?? "", 40)].join("\n"),
    };
  }
  const notas = [`Reconferência dos testes que falharam: não deu para liberar arquivo por arquivo (${r.motivo ?? "motivo desconhecido"}).`];
  let jaNaPrincipal = false;
  let errosSoNaTarefa: string[] | undefined;
  let instavel = false;
  if (!r.definitivo && !opts.cancelado?.()) {
    // A suíte na principal leva o mesmo tempo que a da tarefa: o que sobrou do
    // limite, com piso de 2x o que ela levou (+2 min) e teto de um limite inteiro.
    const sobra = timeoutMs - (Date.now() - inicio) - falha.durationMs;
    const orcamentoSuite = Math.min(timeoutMs, Math.max(sobra, 2 * falha.durationMs + 120_000));
    const s = await compararSuiteComPrincipal({
      worktree: cwd,
      comando: falha.command.split(" "),
      coletor: falha.coletor!,
      baseBranch: opts.baseBranch,
      orcamentoMs: orcamentoSuite,
      aviso: (t) => avisar(taskId, t),
      cancelado: opts.cancelado,
      errosAceitos: opts.falhaAceita,
    });
    if (s.aprovado) {
      return {
        name: falha.name,
        command: falha.command,
        ok: true,
        durationMs: falha.durationMs + (Date.now() - inicio),
        ressalva: s.aceitoAntes ? RESSALVA_ACEITA : RESSALVA_JA_FALHAVA,
        output: [s.detalhe, MARCA_SAIDA_ORIGINAL, lastLines(falha.output ?? "", 40)].join("\n"),
      };
    }
    jaNaPrincipal = s.jaNaPrincipal;
    instavel = !!s.instavel;
    errosSoNaTarefa = s.errosSoNaTarefa;
    notas.push(
      !jaNaPrincipal
        ? `Comparação com a versão principal: não deu para liberar (${s.motivo ?? "motivo desconhecido"}).`
        : instavel
          ? `Comparação com a versão principal: lá também falham testes, e a tarefa não mexeu nos que falharam aqui — ${s.motivo}. A pessoa pode seguir mesmo assim.`
          : `Comparação com a versão principal: os mesmos testes também falham lá, mas não deu para ter certeza de que é a mesma falha (${s.motivo}).`,
    );
  }
  const durationMs = falha.durationMs + (Date.now() - inicio);
  return {
    ...falha,
    durationMs,
    output: lastLines([falha.output, ...notas].filter(Boolean).join("\n"), 60),
    // A última nota (por que não liberou) também fica separada, para a mensagem
    // da tarefa parada: o output pode ser cortado e a pessoa precisa ver isto.
    comparacao: notas[notas.length - 1],
    ...(jaNaPrincipal ? { falhaNaPrincipal: true, errosSoNaTarefa: errosSoNaTarefa ?? [], ...(instavel ? { testesInstaveis: true } : {}) } : {}),
  };
}

type GateComColetor = GateResult & { coletor?: ColetorFalhas };

function runGate(gate: { name: string; command: string[] }, cwd: string, timeoutMs: number): Promise<GateComColetor> {
  return new Promise((resolve) => {
    const inicio = Date.now();
    const [cmd, ...args] = gate.command;
    // CI=1 evita que test runners (vitest etc.) entrem em modo watch e nunca terminem.
    // claudeEnv(): os scripts do projeto rodam código arbitrário — não podem
    // ver ANTHROPIC_API_KEY/AUTH_TOKEN (decisão 1 da arquitetura).
    // spawnOpcoes(): grupo próprio no POSIX — no estouro de tempo derruba a árvore
    // inteira (npm → sh → vitest/turbo e workers). Matar só o npm deixava os
    // filhos rodando e segurando o stdout: o "close" só vinha quando a suíte
    // terminava sozinha, e o limite nem cortava de verdade.
    const child = spawnPortatil(cmd ?? "", args, {
      ...spawnOpcoes(),
      cwd,
      env: { ...claudeEnv(), CI: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    // Testes: guarda (de TODO o output, não só do final) quais arquivos falharam.
    const coletor = gate.name === "Testes" ? new ColetorFalhas(cwd) : undefined;
    const coleta = (d: Buffer) => {
      const texto = String(d);
      coletor?.add(texto);
      // Mantém só o final do output para não acumular memória em logs longos.
      out = lastLines(out + texto, 200);
    };
    child.stdout?.on("data", coleta);
    child.stderr?.on("data", coleta);

    let estourou = false;
    const timer = setTimeout(() => {
      estourou = true;
      matarFilho(child, "SIGKILL", true); // grupo no POSIX; Windows: taskkill /T (npm.cmd → cmd.exe → node)
    }, timeoutMs);

    const fim = (ok: boolean, extra?: string) => {
      clearTimeout(timer);
      const result: GateComColetor = {
        name: gate.name,
        command: gate.command.join(" "),
        ok,
        durationMs: Date.now() - inicio,
      };
      if (!ok) result.output = lastLines([out, extra].filter(Boolean).join("\n"), 60);
      if (estourou) result.timedOut = true;
      if (!ok && coletor) {
        coletor.fim();
        result.coletor = coletor;
      }
      resolve(result);
    };

    child.on("error", (err) => fim(false, `Não foi possível rodar o comando: ${err.message}`));
    child.on("close", (code) => {
      if (estourou) fim(false, mensagemTempoEsgotado(timeoutMs));
      else fim(code === 0);
    });
  });
}
