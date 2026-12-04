#!/usr/bin/env node
/**
 * `npm start`: sobe o servidor do InHouse e o reabre quando ele pede.
 *
 * Depois do botão "Atualizar", o código novo está no disco mas o servidor que
 * está rodando ainda é o antigo. O servidor então sai com o código
 * REINICIAR (75) e este script o sobe de novo, na mesma janela do Terminal —
 * quem não é técnico não precisa fechar e abrir nada. Qualquer outra saída
 * (fechar a janela, Ctrl+C, erro) encerra de verdade.
 *
 * Este arquivo roda uma vez por abertura do InHouse e não muda com o update:
 * mantenha o protocolo (75 = reabrir) estável.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const REINICIAR = 75;
const tsx = createRequire(import.meta.url).resolve("tsx/cli");
const env = { ...process.env, INHOUSE_REINICIAVEL: "1" };

let filho = null;
for (const sinal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"]) {
  // O terminal manda o sinal para o grupo todo; repassar de novo é inofensivo
  // (o servidor ignora o segundo pedido de encerrar).
  process.on(sinal, () => filho?.kill(sinal));
}

function subir() {
  filho = spawn(process.execPath, [tsx, "server/index.ts"], { stdio: "inherit", env });
  filho.on("exit", (code, signal) => {
    if (code === REINICIAR) {
      console.log("\nReabrindo o InHouse com a versão nova…\n");
      subir();
      return;
    }
    process.exit(code ?? (signal ? 1 : 0));
  });
  filho.on("error", (err) => {
    console.error(`Não deu para abrir o InHouse: ${err.message}`);
    process.exit(1);
  });
}

subir();
