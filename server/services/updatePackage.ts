import {
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { dirname, join, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const RELEASE_URL = "https://api.github.com/repos/marlonwlv/inhouse/releases/latest";
const MAX_ZIP_BYTES = 100 * 1024 * 1024;
const GITHUB_HOSTS = new Set(["api.github.com", "github.com", "codeload.github.com", "objects.githubusercontent.com"]);
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export interface ReleaseZip {
  versao: string;
  url: string;
}

export interface PacotePreparado {
  staging: string;
  backup: string;
  raizTemporaria: string;
  instalarDeps: boolean;
}

function versaoLocal(raiz = REPO_ROOT): string | null {
  try {
    const pkg = JSON.parse(readFileSync(join(raiz, "package.json"), "utf8")) as { name?: string; version?: string };
    return pkg.name === "inhouse" && typeof pkg.version === "string" && SEMVER.test(pkg.version) ? pkg.version : null;
  } catch {
    return null;
  }
}

export function compararSemver(a: string, b: string): number {
  const ma = SEMVER.exec(a);
  const mb = SEMVER.exec(b);
  if (!ma || !mb) throw new Error("versão inválida");
  for (let i = 1; i <= 3; i++) {
    const d = Number(ma[i]) - Number(mb[i]);
    if (d) return Math.sign(d);
  }
  if (ma[4] === mb[4]) return 0;
  if (!ma[4]) return 1;
  if (!mb[4]) return -1;
  return ma[4].localeCompare(mb[4], "en", { numeric: true });
}

function urlGithub(valor: unknown): string | null {
  if (typeof valor !== "string") return null;
  try {
    const u = new URL(valor);
    return u.protocol === "https:" && GITHUB_HOSTS.has(u.hostname) ? u.href : null;
  } catch {
    return null;
  }
}

export async function buscarReleaseZip(fetcher: typeof fetch = fetch, raiz = REPO_ROOT): Promise<ReleaseZip | null> {
  const atual = versaoLocal(raiz);
  if (!atual) return null;
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), 15_000);
  timeout.unref();
  try {
    const r = await fetcher(RELEASE_URL, {
      signal: ctrl.signal,
      headers: { Accept: "application/vnd.github+json", "User-Agent": "InHouse-Updater" },
    });
    if (!r.ok) return null;
    const o = (await r.json()) as Record<string, unknown>;
    if (o["draft"] === true || o["prerelease"] === true) return null;
    const tag = typeof o["tag_name"] === "string" ? o["tag_name"] : "";
    const nova = tag.startsWith("v") ? tag.slice(1) : "";
    const semver = SEMVER.exec(nova);
    const url = urlGithub(o["zipball_url"]);
    if (!semver || semver[4] || !url || compararSemver(nova, atual) <= 0) return null;
    return { versao: nova, url };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function entradaSegura(nome: string): boolean {
  const normal = nome.replaceAll("\\", "/");
  if (!normal || normal.startsWith("/") || /^[A-Za-z]:\//.test(normal)) return false;
  const partes = normal.split("/").filter(Boolean);
  return partes.length > 0 && !partes.some((p) => p === "." || p === "..");
}

function listarZip(arquivo: string): string[] {
  const r = spawnSync("tar", ["-tf", arquivo], { encoding: "utf8", timeout: 60_000, windowsHide: true });
  if (r.error || r.status !== 0) throw new Error("pacote_invalido");
  const entradas = r.stdout.split(/\r?\n/).filter(Boolean);
  if (!entradas.length || entradas.length > 20_000 || entradas.some((e) => !entradaSegura(e))) {
    throw new Error("pacote_invalido");
  }
  const raizes = new Set(entradas.map((e) => e.replaceAll("\\", "/").split("/")[0]).filter(Boolean));
  if (raizes.size !== 1) throw new Error("pacote_invalido");
  return entradas;
}

function validarExtraido(staging: string, versao: string): void {
  const obrigatorios = ["package.json", "package-lock.json", "inhouse.command", "inhouse.cmd", "server", "scripts"];
  if (obrigatorios.some((p) => !existsSync(join(staging, p)))) throw new Error("pacote_invalido");
  const pkg = JSON.parse(readFileSync(join(staging, "package.json"), "utf8")) as { name?: string; version?: string };
  if (pkg.name !== "inhouse" || pkg.version !== versao) throw new Error("pacote_invalido");
}

function rejeitarLinksSimbolicos(diretorio: string): void {
  const pilha = [diretorio];
  let vistos = 0;
  while (pilha.length) {
    const atual = pilha.pop()!;
    const info = lstatSync(atual);
    if (info.isSymbolicLink()) throw new Error("pacote_invalido");
    if (!info.isDirectory()) continue;
    for (const nome of readdirSync(atual)) {
      vistos++;
      if (vistos > 20_000) throw new Error("pacote_invalido");
      pilha.push(join(atual, nome));
    }
  }
}

async function buscarComRedirecionamentos(
  urlInicial: string,
  init: RequestInit,
  fetcher: typeof fetch,
): Promise<Response> {
  let url = urlGithub(urlInicial);
  if (!url) throw new Error("falha_download");
  for (let saltos = 0; saltos <= 5; saltos++) {
    const resposta = await fetcher(url, { ...init, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(resposta.status)) return resposta;
    const local = resposta.headers.get("location");
    url = local ? urlGithub(new URL(local, url).href) : null;
    if (!url) throw new Error("falha_download");
  }
  throw new Error("falha_download");
}

async function baixar(url: string, destino: string, fetcher: typeof fetch): Promise<void> {
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), 2 * 60_000);
  timeout.unref();
  try {
    const r = await buscarComRedirecionamentos(url, {
      signal: ctrl.signal,
      headers: { Accept: "application/zip", "User-Agent": "InHouse-Updater" },
    }, fetcher);
    if (!r.ok || !r.body || !urlGithub(r.url || url)) throw new Error("falha_download");
    const tamanho = Number(r.headers.get("content-length") || 0);
    if (tamanho > MAX_ZIP_BYTES) throw new Error("pacote_invalido");
    let total = 0;
    const corpo = Readable.fromWeb(r.body as never).map((chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_ZIP_BYTES) throw new Error("pacote_invalido");
      return chunk;
    });
    await pipeline(corpo, createWriteStream(destino, { flags: "wx" }));
  } finally {
    clearTimeout(timeout);
  }
}

export async function prepararPacoteZip(
  release: ReleaseZip,
  fetcher: typeof fetch = fetch,
  raiz = REPO_ROOT,
): Promise<PacotePreparado> {
  const pai = dirname(resolve(raiz));
  const temporaria = mkdtempSync(join(pai, ".inhouse-update-"));
  const arquivo = join(temporaria, "release.zip");
  const extraido = join(temporaria, "extraido");
  const backup = join(pai, `.inhouse-backup-${Date.now()}-${process.pid}`);
  mkdirSync(extraido);
  try {
    await baixar(release.url, arquivo, fetcher);
    const entradas = listarZip(arquivo);
    const raizZip = entradas[0]!.replaceAll("\\", "/").split("/")[0]!;
    const r = spawnSync("tar", ["-xf", arquivo, "-C", extraido], { timeout: 2 * 60_000, windowsHide: true });
    if (r.error || r.status !== 0) throw new Error("pacote_invalido");
    const staging = resolve(extraido, raizZip);
    if (!staging.startsWith(resolve(extraido) + sep)) throw new Error("pacote_invalido");
    rejeitarLinksSimbolicos(staging);
    validarExtraido(staging, release.versao);
    const instalarDeps = readFileSync(join(raiz, "package-lock.json")).compare(readFileSync(join(staging, "package-lock.json"))) !== 0;
    rmSync(arquivo, { force: true });
    return { staging, backup, raizTemporaria: temporaria, instalarDeps };
  } catch (err) {
    rmSync(temporaria, { recursive: true, force: true });
    throw err;
  }
}

export const _internoUpdatePackage = { versaoLocal, entradaSegura, urlGithub };
