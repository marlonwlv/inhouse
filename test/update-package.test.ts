import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  _internoUpdatePackage,
  buscarReleaseZip,
  compararSemver,
  prepararPacoteZip,
} from "../server/services/updatePackage.js";

const temporarios: string[] = [];

function pasta(): string {
  const caminho = mkdtempSync(join(tmpdir(), "inhouse-pacote-"));
  temporarios.push(caminho);
  return caminho;
}

afterEach(() => {
  for (const caminho of temporarios.splice(0)) rmSync(caminho, { recursive: true, force: true });
});

describe("pacote de atualização ZIP", () => {
  it("compara versões estáveis e pré-lançamentos", () => {
    expect(compararSemver("0.3.0", "0.2.9")).toBe(1);
    expect(compararSemver("1.0.0-beta.2", "1.0.0-beta.10")).toBe(-1);
    expect(compararSemver("1.0.0", "1.0.0-rc.1")).toBe(1);
  });

  it("aceita apenas caminhos relativos e hosts oficiais do GitHub", () => {
    expect(_internoUpdatePackage.entradaSegura("repo/server/index.ts")).toBe(true);
    expect(_internoUpdatePackage.entradaSegura("repo/../../segredo")).toBe(false);
    expect(_internoUpdatePackage.entradaSegura("C:\\segredo")).toBe(false);
    expect(_internoUpdatePackage.urlGithub("https://codeload.github.com/marlonwlv/inhouse/zip/v0.3.0")).toBeTruthy();
    expect(_internoUpdatePackage.urlGithub("https://exemplo.com/roubo.zip")).toBeNull();
  });

  it("ignora release antiga, rascunho e pré-release", async () => {
    const raiz = pasta();
    writeFileSync(join(raiz, "package.json"), '{"name":"inhouse","version":"0.3.0"}');
    const responder = (dados: object) => async () => new Response(JSON.stringify(dados), { status: 200 });
    expect(await buscarReleaseZip(responder({ tag_name: "v0.2.0", zipball_url: "https://github.com/a.zip" }) as typeof fetch, raiz)).toBeNull();
    expect(await buscarReleaseZip(responder({ tag_name: "v0.4.0", zipball_url: "https://github.com/a.zip", draft: true }) as typeof fetch, raiz)).toBeNull();
    expect(await buscarReleaseZip(responder({ tag_name: "v0.4.0", zipball_url: "https://github.com/a.zip", prerelease: true }) as typeof fetch, raiz)).toBeNull();
    expect(await buscarReleaseZip(responder({ tag_name: "v0.4.0-rc.1", zipball_url: "https://github.com/a.zip" }) as typeof fetch, raiz)).toBeNull();
  });

  it("baixa, confere e extrai um ZIP válido em staging irmão da instalação", async () => {
    const base = pasta();
    const raiz = join(base, "inhouse");
    const fonte = join(base, "fonte");
    const release = join(fonte, "marlonwlv-inhouse-teste");
    mkdirSync(join(release, "server"), { recursive: true });
    mkdirSync(join(release, "scripts"), { recursive: true });
    mkdirSync(raiz);
    writeFileSync(join(raiz, "package-lock.json"), '{"lock":"antigo"}');
    writeFileSync(join(release, "package.json"), '{"name":"inhouse","version":"0.3.1"}');
    writeFileSync(join(release, "package-lock.json"), '{"lock":"novo"}');
    writeFileSync(join(release, "inhouse.command"), "#!/bin/sh\n");
    writeFileSync(join(release, "inhouse.cmd"), "@echo off\r\n");
    writeFileSync(join(release, "server", "index.ts"), "export {};\n");
    writeFileSync(join(release, "scripts", "iniciar.mjs"), "// iniciar\n");
    const arquivo = join(base, "release.zip");
    const zip = spawnSync("tar", ["-a", "-cf", arquivo, "marlonwlv-inhouse-teste"], { cwd: fonte, encoding: "utf8" });
    expect(zip.status, zip.stderr).toBe(0);
    const bytes = readFileSync(arquivo);
    const fetcher = async () => new Response(bytes, { status: 200, headers: { "content-length": String(bytes.length) } });

    const pacote = await prepararPacoteZip(
      { versao: "0.3.1", url: "https://github.com/marlonwlv/inhouse/archive/v0.3.1.zip" },
      fetcher as typeof fetch,
      raiz,
    );

    expect(pacote.staging.startsWith(base)).toBe(true);
    expect(pacote.instalarDeps).toBe(true);
    expect(readFileSync(join(pacote.staging, "package.json"), "utf8")).toContain('"0.3.1"');
  });
});
