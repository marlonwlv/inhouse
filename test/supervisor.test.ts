/**
 * Supervisor do `npm start` (scripts/iniciar.mjs) de ponta a ponta, com processos
 * e repositório git de verdade: o "servidor" e o "npm" são scripts fingidos que
 * seguem um roteiro. Cobre: reiniciar no código 75, encerrar com outro código,
 * instalar dependências só quando o package-lock mudou, e voltar para a versão de
 * antes quando o npm install falha ou quando a versão nova cai logo ao abrir.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SUPERVISOR = join(import.meta.dirname, "..", "scripts", "iniciar.mjs");

// Servidor fingido: a cada subida lê o próximo passo do roteiro, anota no log a
// versão em que está (versao.txt) e sai com o código do passo. "atualizar" imita
// o servidor de verdade: move o HEAD (como o git pull) e grava o marcador.
const FILHO = `
import { readFileSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
const raiz = process.cwd();
const bin = process.env.TESTE_BIN;
const nFile = join(bin, "n");
const n = existsSync(nFile) ? Number(readFileSync(nFile, "utf8")) : 0;
writeFileSync(nFile, String(n + 1));
const roteiro = JSON.parse(readFileSync(join(bin, "roteiro.json"), "utf8"));
const passo = roteiro[n] ?? { codigo: 0 };
const versao = readFileSync(join(raiz, "versao.txt"), "utf8").trim();
appendFileSync(join(bin, "log"), "servidor " + versao + " sup=" + process.env.INHOUSE_SUPERVISOR + "\\n");
if (passo.atualizar) {
  const anterior = passo.anteriorFalso || spawnSync("git", ["rev-parse", "HEAD"], { cwd: raiz, encoding: "utf8" }).stdout.trim();
  spawnSync("git", ["reset", "--hard", passo.atualizar], { cwd: raiz });
  writeFileSync(process.env.INHOUSE_UPDATE_MARCADOR, JSON.stringify({ protocolo: 1, tipo: "git", anterior }));
}
process.exit(passo.codigo);
`;

// npm fingido: mexe em node_modules (como um install de verdade, mesmo quando
// cai no meio) e sai com o próximo código da lista.
const NPM = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const bin = process.env.TESTE_BIN;
appendFileSync(join(bin, "log"), "npm\\n");
writeFileSync(join(process.cwd(), "node_modules", "pela-metade"), "x");
const nFile = join(bin, "npm-n");
const n = existsSync(nFile) ? Number(readFileSync(nFile, "utf8")) : 0;
writeFileSync(nFile, String(n + 1));
const codigos = readFileSync(join(bin, "npm-codigo"), "utf8").split(",").map(Number);
process.exit(codigos[Math.min(n, codigos.length - 1)]);
`;

let base: string;
let raiz: string;
let bin: string;
let marcadorPath: string;

const git = (...args: string[]) =>
  spawnSync("git", args, { cwd: raiz, encoding: "utf8" }).stdout.trim();

function marca(): string {
  const lock = readFileSync(join(raiz, "package-lock.json"));
  return createHash("sha256").update(lock).digest("hex") + "-" + process.versions.node.split(".")[0];
}

function commit(versao: string, lock: string): string {
  writeFileSync(join(raiz, "versao.txt"), versao + "\n");
  writeFileSync(join(raiz, "package-lock.json"), lock);
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", versao);
  return git("rev-parse", "HEAD");
}

function rodar(roteiro: unknown[], npmCodigos: number[] = [0]) {
  writeFileSync(join(bin, "roteiro.json"), JSON.stringify(roteiro));
  writeFileSync(join(bin, "npm-codigo"), npmCodigos.join(","));
  const r = spawnSync(process.execPath, [SUPERVISOR], {
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      INHOUSE_RAIZ: raiz,
      INHOUSE_UPDATE_MARCADOR: marcadorPath,
      TESTE_BIN: bin,
      INHOUSE_SUPERVISOR_FILHO: JSON.stringify([process.execPath, join(bin, "filho.mjs")]),
      INHOUSE_SUPERVISOR_NPM: JSON.stringify([process.execPath, join(bin, "npm.mjs")]),
      INHOUSE_SUPERVISOR_JANELA_MS: "20000",
    },
  });
  const log = existsSync(join(bin, "log")) ? readFileSync(join(bin, "log"), "utf8").trim().split(/\r?\n/) : [];
  return { codigo: r.status, log, saida: r.stdout + r.stderr };
}

const marcador = () => {
  return existsSync(marcadorPath) ? JSON.parse(readFileSync(marcadorPath, "utf8")) : null;
};

let v1: string;
let v2: string; // mesma lista de dependências
let v3: string; // package-lock diferente

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "inhouse-sup-"));
  raiz = join(base, "inhouse");
  bin = join(base, "bin");
  marcadorPath = join(base, "update.json");
  mkdirSync(raiz);
  mkdirSync(bin);
  writeFileSync(join(bin, "filho.mjs"), FILHO);
  writeFileSync(join(bin, "npm.mjs"), NPM);
  git("init", "-q");
  writeFileSync(join(raiz, "package.json"), '{"name":"x"}');
  writeFileSync(join(raiz, ".gitignore"), "node_modules/\n.inhouse-update.json\n");
  v1 = commit("v1", '{"lock":1}');
  v2 = commit("v2", '{"lock":1}');
  v3 = commit("v3", '{"lock":3}');
  git("reset", "-q", "--hard", v1);
  mkdirSync(join(raiz, "node_modules"));
  writeFileSync(join(raiz, "node_modules", ".inhouse-deps"), marca());
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("supervisor do npm start", () => {
  it("encerra com o mesmo código do servidor (fechar a janela, erro) sem reiniciar", () => {
    const r = rodar([{ codigo: 3 }]);
    expect(r.codigo).toBe(3);
    expect(r.log).toEqual(["servidor v1 sup=1"]);
  });

  it("código 75 → sobe o servidor de novo, na versão nova, sem npm se o lock não mudou", () => {
    const r = rodar([{ codigo: 75, atualizar: v2 }, { codigo: 0 }]);
    expect(r.codigo).toBe(0);
    expect(r.log).toEqual(["servidor v1 sup=1", "servidor v2 sup=1"]);
  });

  it("package-lock mudou → instala com o servidor parado e grava a marca das dependências", () => {
    const r = rodar([{ codigo: 75, atualizar: v3 }, { codigo: 0 }]);
    expect(r.log).toEqual(["servidor v1 sup=1", "npm", "servidor v3 sup=1"]);
    expect(readFileSync(join(raiz, "node_modules", ".inhouse-deps"), "utf8")).toBe(marca());
    expect(marcador()).toMatchObject({ anterior: v1 }); // o servidor de verdade apaga no boot
  });

  it("npm install caiu no meio → volta para a versão de antes e REINSTALA as peças dela", () => {
    const r = rodar([{ codigo: 75, atualizar: v3 }, { codigo: 0 }], [1, 0]);
    // A marca foi apagada antes do 1º npm: a volta sabe que node_modules pode estar pela metade.
    expect(r.log).toEqual(["servidor v1 sup=1", "npm", "npm", "servidor v1 sup=1"]);
    expect(git("rev-parse", "HEAD")).toBe(v1);
    expect(readFileSync(join(raiz, "node_modules", ".inhouse-deps"), "utf8")).toBe(marca());
    expect(marcador()).toMatchObject({ anterior: v1, resultado: "voltou", motivo: "instalar" });
  });

  it("npm falha também na volta → diz a verdade (nao_voltou) e deixa sem marca, para a próxima abertura instalar", () => {
    const r = rodar([{ codigo: 75, atualizar: v3 }, { codigo: 0 }], [1, 1]);
    expect(r.log).toEqual(["servidor v1 sup=1", "npm", "npm", "servidor v1 sup=1"]);
    expect(marcador()).toMatchObject({ resultado: "nao_voltou", motivo: "instalar" });
    expect(existsSync(join(raiz, "node_modules", ".inhouse-deps"))).toBe(false);
  });

  it("git não consegue voltar → nao_voltou (nunca finge que voltou)", () => {
    const r = rodar([{ codigo: 75, atualizar: v2, anteriorFalso: "0".repeat(40) }, { codigo: 1 }, { codigo: 0 }]);
    expect(r.codigo).toBe(0);
    expect(marcador()).toMatchObject({ resultado: "nao_voltou", motivo: "abrir" });
  });

  it("versão nova cai logo ao abrir → volta para a de antes e sobe de novo", () => {
    const r = rodar([{ codigo: 75, atualizar: v2 }, { codigo: 1 }, { codigo: 0 }]);
    expect(r.codigo).toBe(0);
    expect(r.log).toEqual(["servidor v1 sup=1", "servidor v2 sup=1", "servidor v1 sup=1"]);
    expect(git("rev-parse", "HEAD")).toBe(v1);
    expect(marcador()).toMatchObject({ resultado: "voltou", motivo: "abrir" });
  });

  it("volta uma vez só: se a versão de antes também cair, encerra com o erro", () => {
    const r = rodar([{ codigo: 75, atualizar: v2 }, { codigo: 1 }, { codigo: 2 }]);
    expect(r.codigo).toBe(2);
    expect(r.log).toHaveLength(3);
  });

  it("queda sem ter atualizado não mexe no código", () => {
    const r = rodar([{ codigo: 1 }]);
    expect(r.codigo).toBe(1);
    expect(git("rev-parse", "HEAD")).toBe(v1);
    expect(marcador()).toBeNull();
  });

  it("recupera marcador ZIP preparado, troca os arquivos e preserva configuração local", () => {
    const temporaria = join(base, ".inhouse-update-zip");
    const staging = join(temporaria, "extraido", "release");
    const backup = join(base, ".inhouse-backup-zip");
    mkdirSync(staging, { recursive: true });
    writeFileSync(join(staging, "package.json"), '{"name":"inhouse","version":"0.3.0"}');
    writeFileSync(join(staging, "package-lock.json"), '{"lock":1}');
    writeFileSync(join(staging, "versao.txt"), "zip-nova\n");
    writeFileSync(join(staging, "novo.txt"), "novo");
    writeFileSync(join(raiz, ".env"), "SEGREDO=preservado");
    writeFileSync(join(raiz, "antigo.txt"), "antigo");
    writeFileSync(marcadorPath, JSON.stringify({
      protocolo: 1, tipo: "zip", raiz, staging, backup, raizTemporaria: temporaria,
      anterior: "0.2.0", nova: "0.3.0", fase: "preparado",
    }));

    const r = rodar([{ codigo: 0 }]);
    expect(r.codigo).toBe(0);
    expect(r.log).toEqual(["servidor zip-nova sup=1"]);
    expect(readFileSync(join(raiz, ".env"), "utf8")).toBe("SEGREDO=preservado");
    expect(readFileSync(join(raiz, "novo.txt"), "utf8")).toBe("novo");
    expect(existsSync(join(raiz, "antigo.txt"))).toBe(false);
    expect(marcador()).toMatchObject({ tipo: "zip", fase: "instalada" });
  });

  it("versão ZIP nova cai ao abrir → restaura arquivos e dados locais automaticamente", () => {
    const temporaria = join(base, ".inhouse-update-zip");
    const staging = join(temporaria, "extraido", "release");
    const backup = join(base, ".inhouse-backup-zip");
    mkdirSync(staging, { recursive: true });
    writeFileSync(join(staging, "package.json"), '{"name":"inhouse","version":"0.3.0"}');
    writeFileSync(join(staging, "package-lock.json"), '{"lock":1}');
    writeFileSync(join(staging, "versao.txt"), "zip-com-defeito\n");
    writeFileSync(join(staging, "novo.txt"), "novo");
    writeFileSync(join(raiz, ".env"), "SEGREDO=preservado");
    writeFileSync(join(raiz, "antigo.txt"), "antigo");
    writeFileSync(marcadorPath, JSON.stringify({
      protocolo: 1, tipo: "zip", raiz, staging, backup, raizTemporaria: temporaria,
      anterior: "0.2.0", nova: "0.3.0", fase: "preparado",
    }));

    const r = rodar([{ codigo: 1 }, { codigo: 0 }]);
    expect(r.codigo).toBe(0);
    expect(r.log).toEqual(["servidor zip-com-defeito sup=1", "servidor v1 sup=1"]);
    expect(readFileSync(join(raiz, ".env"), "utf8")).toBe("SEGREDO=preservado");
    expect(readFileSync(join(raiz, "antigo.txt"), "utf8")).toBe("antigo");
    expect(existsSync(join(raiz, "novo.txt"))).toBe(false);
    expect(marcador()).toMatchObject({ tipo: "zip", resultado: "voltou", motivo: "abrir" });
  });
});
