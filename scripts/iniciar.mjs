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
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const CODIGO_REINICIAR = 75;
const ehWin = process.platform === "win32";
const raiz = process.env.INHOUSE_RAIZ || join(dirname(fileURLToPath(import.meta.url)), "..");
const marcador = process.env.INHOUSE_UPDATE_MARCADOR || join(homedir(), ".inhouse", "update.json");
const marcaDeps = join(raiz, "node_modules", ".inhouse-deps");
const janelaMs = Number(process.env.INHOUSE_SUPERVISOR_JANELA_MS || 60_000);

const log = (msg) => console.log(`[InHouse] ${msg}`);

// O git que o InHouse instala (Git portátil / winget no Windows) e o gh ficam
// fora do PATH do terminal: o servidor os acha por server/setup/ambiente.ts, e o
// supervisor precisa achar o git para voltar a versão. Mesmas pastas, em JS puro.
(function prepararPath() {
  const f = process.env.INHOUSE_TOOLS_DIR || join(homedir(), ".inhouse", "ferramentas");
  const antes = [join(homedir(), ".local", "bin")];
  if (ehWin) {
    antes.push(join(f, "git", "cmd"));
    const pf = [process.env.ProgramFiles, process.env.ProgramW6432, process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs")];
    for (const base of pf) if (base) antes.push(join(base, "Git", "cmd"));
  }
  const chave = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") || "PATH";
  const atual = (process.env[chave] || "").split(delimiter).filter(Boolean);
  const novas = antes.filter((d) => existsSync(d) && !atual.includes(d));
  if (novas.length) process.env[chave] = [...novas, ...atual].join(delimiter);
})();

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
    return readFileSync(marcaDeps, "utf8").trim() === marcaEsperada();
  } catch {
    return false;
  }
}

/**
 * O npm do MESMO Node que roda o InHouse, chamado direto (node npm-cli.js), sem
 * cmd.exe: no Windows o timeout do spawnSync com shell mataria só o cmd.exe e o
 * npm seguiria escrevendo em node_modules enquanto a volta instala de novo.
 */
function comandoNpm() {
  const args = ["install", "--include=dev", "--no-audit", "--no-fund", "--loglevel=error"];
  if (process.env.INHOUSE_SUPERVISOR_NPM) return { cmd: JSON.parse(process.env.INHOUSE_SUPERVISOR_NPM), shell: false };
  const dir = dirname(process.execPath);
  const candidatos = ehWin
    ? [join(dir, "node_modules", "npm", "bin", "npm-cli.js")]
    : [join(dir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")];
  const cli = candidatos.find((c) => existsSync(c));
  if (cli) return { cmd: [process.execPath, cli, ...args], shell: false };
  // Último recurso: npm do PATH (npm.cmd no Windows só roda por cmd.exe; argumentos fixos).
  return { cmd: ["npm", ...args], shell: ehWin };
}

function instalarDeps() {
  log("Instalando as peças novas do InHouse (pode levar uns 2 minutos)…");
  // Apaga a marca ANTES: se o npm cair no meio, node_modules pode ficar pela
  // metade — sem a marca, a volta e a próxima abertura sabem que precisam instalar.
  rmSync(marcaDeps, { force: true });
  const { cmd, shell } = comandoNpm();
  const r = spawnSync(cmd[0], cmd.slice(1), { cwd: raiz, stdio: "inherit", shell, timeout: 15 * 60_000 });
  if (r.error || r.status !== 0) return false;
  try {
    writeFileSync(marcaDeps, marcaEsperada());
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

function gravarMarcador(valor) {
  mkdirSync(dirname(marcador), { recursive: true });
  const tmp = `${marcador}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(valor));
  renameSync(tmp, marcador);
}

function esperar(ms) {
  const ate = Date.now() + ms;
  while (Date.now() < ate) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(50, ate - Date.now()));
}

function renomearComRetry(origem, destino) {
  let ultimo;
  for (let i = 0; i < 8; i++) {
    try {
      renameSync(origem, destino);
      return;
    } catch (err) {
      ultimo = err;
      if (!ehWin || !["EPERM", "EBUSY", "EACCES"].includes(err?.code)) break;
      esperar(40 * (i + 1));
    }
  }
  throw ultimo;
}

const localPreservado = (nome) =>
  nome === "node_modules" || nome === ".inhouse-local.json" ||
  (nome === ".env" || (nome.startsWith(".env.") && !/^\.env\.(example|sample|template|dist)$/.test(nome)));

function marcadorZipValido(m) {
  if (!m || m.protocolo !== 1 || m.tipo !== "zip") return false;
  const root = resolve(raiz);
  const pai = dirname(root);
  const temp = resolve(String(m.raizTemporaria || ""));
  const staging = resolve(String(m.staging || ""));
  const backup = resolve(String(m.backup || ""));
  return resolve(String(m.raiz || "")) === root && dirname(temp) === pai && basename(temp).startsWith(".inhouse-update-") &&
    staging.startsWith(temp + sep) && dirname(backup) === pai && basename(backup).startsWith(".inhouse-backup-");
}

function passoMovido(m, tipo, nome) {
  const chave = tipo === "antigo" ? "antigos" : "novos";
  m[chave] = [...new Set([...(m[chave] || []), nome])];
  delete m.operacao;
  gravarMarcador(m);
}

function moverComDiario(m, tipo, nome, origem, destino) {
  m.operacao = { tipo, nome };
  gravarMarcador(m);
  renomearComRetry(origem, destino);
  passoMovido(m, tipo, nome);
}

function aplicarPermissoes(dir) {
  if (ehWin) return;
  const visitar = (p) => {
    for (const nome of readdirSync(p)) {
      const alvo = join(p, nome);
      const st = statSync(alvo);
      if (st.isDirectory()) visitar(alvo);
      else if (nome.endsWith(".sh") || nome.endsWith(".command")) chmodSync(alvo, 0o755);
    }
  };
  for (const nome of ["inhouse.command", "setup.command"]) {
    const alvo = join(dir, nome);
    if (existsSync(alvo)) chmodSync(alvo, 0o755);
  }
  const scripts = join(dir, "scripts");
  if (existsSync(scripts)) visitar(scripts);
}

function trocarZip(m) {
  if (!marcadorZipValido(m) || !existsSync(m.staging)) throw new Error("marcador ZIP inválido");
  mkdirSync(m.backup);
  m.fase = "trocando";
  m.antigos ||= [];
  m.novos ||= [];
  gravarMarcador(m);
  for (const nome of readdirSync(raiz)) {
    if (localPreservado(nome) || nome === ".git") continue;
    moverComDiario(m, "antigo", nome, join(raiz, nome), join(m.backup, nome));
  }
  for (const nome of readdirSync(m.staging)) {
    if (localPreservado(nome)) continue;
    moverComDiario(m, "novo", nome, join(m.staging, nome), join(raiz, nome));
  }
  aplicarPermissoes(raiz);
  m.fase = "instalada";
  gravarMarcador(m);
}

function completarOperacaoInterrompida(m) {
  const op = m.operacao;
  if (!op?.nome || !["antigo", "novo"].includes(op.tipo)) return;
  const destino = op.tipo === "antigo" ? join(m.backup, op.nome) : join(raiz, op.nome);
  if (existsSync(destino)) passoMovido(m, op.tipo, op.nome);
  else delete m.operacao;
}

function voltarZip(m, motivo) {
  log("A atualização não deu certo. Voltando para a versão de antes…");
  let voltou = marcadorZipValido(m);
  try {
    completarOperacaoInterrompida(m);
    for (const nome of [...(m.novos || [])].reverse()) rmSync(join(raiz, nome), { recursive: true, force: true });
    for (const nome of [...(m.antigos || [])].reverse()) {
      const origem = join(m.backup, nome);
      if (existsSync(origem)) renomearComRetry(origem, join(raiz, nome));
    }
    aplicarPermissoes(raiz);
  } catch (err) {
    voltou = false;
    log(`Não consegui restaurar todos os arquivos (${err?.message || err}).`);
  }
  if (voltou && !depsEmDia() && !instalarDeps()) voltou = false;
  m.resultado = voltou ? "voltou" : "nao_voltou";
  m.motivo = motivo;
  m.fase = "finalizada";
  m.em = new Date().toISOString();
  try { gravarMarcador(m); } catch { /* a próxima abertura ainda tenta preparar */ }
  if (voltou) {
    rmSync(m.backup, { recursive: true, force: true });
    rmSync(m.raizTemporaria, { recursive: true, force: true });
  }
  return voltou;
}

function finalizarZip(m) {
  rmSync(m.backup, { recursive: true, force: true });
  rmSync(m.raizTemporaria, { recursive: true, force: true });
  rmSync(marcador, { force: true });
}

/**
 * Volta o código ao commit de antes da atualização e deixa as dependências dele.
 * Grava o resultado REAL para a tela: "voltou" só se o git voltou e as peças
 * estão em dia; senão "nao_voltou" (a tela pede para fechar e abrir de novo).
 */
function voltarVersao(atualizacao, motivo) {
  if (atualizacao?.tipo === "zip") return voltarZip(atualizacao, motivo);
  const anterior = typeof atualizacao === "string" ? atualizacao : atualizacao?.anterior;
  log("A atualização não deu certo. Voltando para a versão de antes…");
  const prefixo = ehWin ? ["-c", "core.longpaths=true"] : [];
  const r = spawnSync("git", [...prefixo, "reset", "--hard", anterior], { cwd: raiz, stdio: "inherit" });
  let voltou = !r.error && r.status === 0;
  if (!voltou) log(`Não consegui voltar a versão pelo git${r.error ? ` (${r.error.message})` : ""}.`);
  if (voltou && !depsEmDia() && !instalarDeps()) {
    log("Não consegui reinstalar as peças da versão de antes.");
    voltou = false;
  }
  try {
    gravarMarcador({ protocolo: 1, tipo: "git", anterior, resultado: voltou ? "voltou" : "nao_voltou", motivo, em: new Date().toISOString() });
  } catch {
    // sem o aviso na tela; o InHouse abre mesmo assim
  }
  return voltou;
}

let filho = null;
let encerrando = false;
/** Atualização enquanto a versão nova ainda está "em prova". */
let atualizacaoEmProva = null;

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
      atualizacaoEmProva = m && !m.resultado && m.anterior ? m : null;
      log("Reiniciando o InHouse com a versão nova…");
      if (m?.tipo === "zip") {
        try {
          trocarZip(m);
        } catch (err) {
          log(`Não consegui trocar os arquivos (${err?.message || err}).`);
          voltarZip(m, "trocar");
          atualizacaoEmProva = null;
          subir();
          return;
        }
      }
      if (!depsEmDia() && !instalarDeps()) {
        if (atualizacaoEmProva) voltarVersao(atualizacaoEmProva, "instalar");
        atualizacaoEmProva = null;
      }
      subir();
      return;
    }

    const caiuCedo = code !== 0 && Date.now() - inicio < janelaMs;
    if (caiuCedo && atualizacaoEmProva) {
      const atualizacao = atualizacaoEmProva;
      atualizacaoEmProva = null; // uma volta só: se a versão de antes também cair, encerra
      voltarVersao(atualizacao, "abrir");
      subir();
      return;
    }
    process.exit(code ?? (signal ? 1 : 0));
  });
  // Passou da janela de prova: a versão nova está de pé.
  if (atualizacaoEmProva) {
    const prova = atualizacaoEmProva;
    setTimeout(() => {
      if (atualizacaoEmProva === prova && filho) {
        if (prova.tipo === "zip") finalizarZip(prova);
        else rmSync(marcador, { force: true });
        atualizacaoEmProva = null;
      }
    }, janelaMs).unref();
  }
}

function encerrar(sinal) {
  encerrando = true;
  if (!filho) process.exit(0);
  // Windows: o filho está no mesmo console e recebe o Ctrl+C/fechar sozinho;
  // kill() lá é TerminateProcess na hora (o servidor não limparia os previews).
  if (ehWin) return;
  // POSIX: o Ctrl+C já chega pelo grupo de processos; repassar cobre o kill
  // direto. O tsx só repassa SIGINT/SIGTERM ao servidor, então SIGHUP vira SIGTERM.
  try {
    filho.kill(sinal === "SIGINT" ? "SIGINT" : "SIGTERM");
  } catch {
    // já saiu
  }
}
for (const s of ["SIGINT", "SIGTERM", "SIGHUP", ...(ehWin ? ["SIGBREAK"] : [])]) {
  process.on(s, () => encerrar(s));
}

if (!existsSync(join(raiz, "package.json"))) {
  log(`Pasta do InHouse não encontrada: ${raiz}`);
  process.exit(1);
}
// Se a máquina parou no meio da troca, recupera antes de abrir qualquer servidor.
const pendente = lerMarcador();
if (pendente?.tipo === "zip" && !pendente.resultado) {
  try {
    if (pendente.fase === "preparado") trocarZip(pendente);
    else if (pendente.fase === "trocando") {
      voltarZip(pendente, "interrompida");
    }
    if (pendente.fase === "instalada") {
      atualizacaoEmProva = pendente;
      if (!depsEmDia() && !instalarDeps()) {
        voltarZip(pendente, "instalar");
        atualizacaoEmProva = null;
      }
    }
  } catch (err) {
    log(`Recuperando atualização interrompida (${err?.message || err})…`);
    voltarZip(pendente, "interrompida");
  }
}
subir();
