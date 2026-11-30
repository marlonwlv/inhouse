// Supervisor do InHouse: é o que o `npm start` roda (os lançadores inhouse.command
// e inhouse.cmd chamam `npm start`). Sobe o servidor como processo-filho e:
//   - filho saiu com o código 75 → foi o "Atualizar agora": instala as dependências
//     se o package-lock mudou (com o servidor PARADO — no Windows o esbuild.exe do
//     tsx fica travado enquanto o servidor roda) e sobe o servidor de novo;
//   - npm install falhou, ou o servidor novo caiu logo depois de atualizar → volta
//     o código ao commit anterior (git reset --hard), reinstala o que precisar,
//     grava o motivo em .inhouse-update.json (a UI avisa) e sobe a versão de antes;
//   - qualquer outro código → encerra com o mesmo código (fechar a janela/Ctrl+C).
// Node puro, sem dependências: precisa funcionar mesmo com node_modules quebrado.
//
// Variáveis só para testes: INHOUSE_RAIZ, INHOUSE_SUPERVISOR_FILHO (JSON com o
// comando do filho), INHOUSE_SUPERVISOR_NPM (JSON com o comando de instalar),
// INHOUSE_SUPERVISOR_JANELA_MS (quanto tempo depois de atualizar uma queda conta
// como "a versão nova não abre").
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const CODIGO_REINICIAR = 75;
const ehWin = process.platform === "win32";
const raiz = process.env.INHOUSE_RAIZ || join(dirname(fileURLToPath(import.meta.url)), "..");
const marcador = join(raiz, ".inhouse-update.json");
const janelaMs = Number(process.env.INHOUSE_SUPERVISOR_JANELA_MS || 60_000);

const log = (msg) => console.log(`[InHouse] ${msg}`);

function comandoFilho() {
  if (process.env.INHOUSE_SUPERVISOR_FILHO) return JSON.parse(process.env.INHOUSE_SUPERVISOR_FILHO);
  const tsx = createRequire(join(raiz, "package.json")).resolve("tsx/cli");
  return [process.execPath, tsx, "server/index.ts"];
}

/** Mesma marca do setup.sh/setup.ps1/deps-ok.mjs: sha256(package-lock) + "-" + Node maior. */
function marcaEsperada() {
  const lock = readFileSync(join(raiz, "package-lock.json"));
  return createHash("sha256").update(lock).digest("hex") + "-" + process.versions.node.split(".")[0];
}

function depsEmDia() {
  try {
    return readFileSync(join(raiz, "node_modules", ".inhouse-deps"), "utf8").trim() === marcaEsperada();
  } catch {
    return false;
  }
}

function instalarDeps() {
  log("Instalando as peças novas do InHouse (pode levar uns 2 minutos)…");
  const cmd = process.env.INHOUSE_SUPERVISOR_NPM
    ? JSON.parse(process.env.INHOUSE_SUPERVISOR_NPM)
    : ["npm", "install", "--include=dev", "--no-audit", "--no-fund", "--loglevel=error"];
  // npm é npm.cmd no Windows: só roda por cmd.exe (argumentos fixos, nada do usuário).
  const r = spawnSync(cmd[0], cmd.slice(1), {
    cwd: raiz,
    stdio: "inherit",
    shell: ehWin && !process.env.INHOUSE_SUPERVISOR_NPM,
    timeout: 15 * 60_000,
  });
  if (r.status !== 0) return false;
  try {
    writeFileSync(join(raiz, "node_modules", ".inhouse-deps"), marcaEsperada());
  } catch {
    return false;
  }
  return true;
}

function lerMarcador() {
  try {
    return JSON.parse(readFileSync(marcador, "utf8"));
  } catch {
    return null;
  }
}

/** Volta o código ao commit de antes da atualização e deixa as dependências dele. */
function voltarVersao(anterior, motivo) {
  log("A atualização não deu certo. Voltando para a versão de antes…");
  const prefixo = ehWin ? ["-c", "core.longpaths=true"] : [];
  const r = spawnSync("git", [...prefixo, "reset", "--hard", anterior], { cwd: raiz, stdio: "inherit" });
  if (r.status !== 0) log("Não consegui voltar a versão pelo git. Veja as mensagens acima.");
  if (!depsEmDia() && !instalarDeps()) log("Não consegui reinstalar as peças da versão de antes.");
  try {
    writeFileSync(marcador, JSON.stringify({ anterior, resultado: "voltou", motivo, em: new Date().toISOString() }));
  } catch {
    // sem o aviso na tela; o InHouse abre mesmo assim
  }
}

let filho = null;
let encerrando = false;
/** Commit de antes da última atualização, enquanto a versão nova ainda está "em prova". */
let anteriorEmProva = null;

function subir() {
  const [cmd, ...args] = comandoFilho();
  const inicio = Date.now();
  filho = spawn(cmd, args, {
    cwd: raiz,
    stdio: "inherit",
    env: { ...process.env, INHOUSE_SUPERVISOR: "1" },
  });
  filho.on("error", (err) => {
    log(`Não consegui abrir o servidor: ${err.message}`);
    process.exit(1);
  });
  filho.on("exit", (code, signal) => {
    filho = null;
    if (encerrando) process.exit(code ?? 0);

    if (code === CODIGO_REINICIAR) {
      const m = lerMarcador();
      anteriorEmProva = m && !m.resultado && m.anterior ? m.anterior : null;
      log("Reiniciando o InHouse com a versão nova…");
      if (!depsEmDia() && !instalarDeps()) {
        if (anteriorEmProva) voltarVersao(anteriorEmProva, "instalar");
        anteriorEmProva = null;
      }
      subir();
      return;
    }

    const caiuCedo = code !== 0 && Date.now() - inicio < janelaMs;
    if (caiuCedo && anteriorEmProva) {
      const anterior = anteriorEmProva;
      anteriorEmProva = null; // uma volta só: se a versão de antes também cair, encerra
      voltarVersao(anterior, "abrir");
      subir();
      return;
    }
    process.exit(code ?? (signal ? 1 : 0));
  });
  // Passou da janela de prova: a versão nova está de pé.
  if (anteriorEmProva) {
    const prova = anteriorEmProva;
    setTimeout(() => {
      if (anteriorEmProva === prova && filho) anteriorEmProva = null;
    }, janelaMs).unref();
  }
}

function encerrar(sinal) {
  encerrando = true;
  // Ctrl+C no terminal já chega ao filho pelo grupo de processos; repassar de novo
  // é inofensivo (o shutdown do servidor é idempotente) e cobre o kill direto.
  if (filho) {
    try {
      filho.kill(sinal);
    } catch {
      // já saiu
    }
  } else {
    process.exit(0);
  }
}
for (const s of ["SIGINT", "SIGTERM", "SIGHUP", ...(ehWin ? ["SIGBREAK"] : [])]) {
  process.on(s, () => encerrar(s));
}

if (!existsSync(join(raiz, "package.json"))) {
  log(`Pasta do InHouse não encontrada: ${raiz}`);
  process.exit(1);
}
subir();
