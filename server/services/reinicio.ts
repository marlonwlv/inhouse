/**
 * Reabrir o InHouse com a versão nova sem fechar a janela do Terminal: o
 * servidor encerra tudo e sai com REINICIAR; o scripts/iniciar.mjs (npm start)
 * o sobe de novo. O index.ts registra como encerrar (previews, fases do Claude).
 */
export const REINICIAR = 75;

let reabrirFn: (() => void) | null = null;

export function definirReabrir(fn: () => void): void {
  reabrirFn = fn;
}

/** Pede para reabrir. false = este processo não sabe reabrir (aberto sem o npm start). */
export function reabrirInhouse(): boolean {
  if (!reabrirFn || process.env.INHOUSE_REINICIAVEL !== "1") return false;
  // Dá tempo de a resposta HTTP sair antes de derrubar o servidor.
  setTimeout(() => reabrirFn?.(), 300);
  return true;
}
