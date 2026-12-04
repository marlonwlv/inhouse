# Verificação trava com teste instável

- **Categoria:** bugs
- **Data:** 2026-12-04
- **Status:** Concluído

## Sintoma
Dois usuários (#inhouse, 03/12 e 04/12, projetos Next.js da Leapy) ficaram presos na etapa "Verificações":
"TypeScript ✓ Lint ✓ Testes ✗" e "O Claude tentou corrigir mas concluiu que não resolve sozinho". O próprio Claude
da tarefa explicou: a primeira rodada do `test:unit` do web falha de forma intermitente em dezenas de arquivos
alheios (mocks de `next/navigation` perdidos no worker compartilhado), inclusive na main limpa; a lista muda a cada
rodada; um a um, todos passam. "Tentar de novo" falhava de novo, e escrever "considere esse erro conhecido" não
adiantava: o gate rodava de novo e reprovava.

## Causa
O gate "Testes" só olhava o código de saída do comando. Não havia como distinguir uma falha da tarefa de uma
falha instável/pré-existente fora do escopo dela, então a auto-correção não tinha o que corrigir e a tarefa travava.

## Correção (`server/services/testesInstaveis.ts`, ligado em `gates.ts`)
1. Durante o gate "Testes", um coletor lê **todo** o output (não só as últimas linhas) e guarda os arquivos que
   falharam: `FAIL arquivo` (vitest/jest), `❯ arquivo (… failed)` (vitest), com prefixo do turbo
   (`web:test:unit:`), cores ANSI e caminhos POSIX/Windows (`src\a.test.ts`, `C:\…`).
2. Cada arquivo é localizado no pacote certo do monorepo (prefixo do turbo ou onde o arquivo existe), com o
   runner do pacote (vitest/jest, `--config` copiado do script) e reexecutado **sozinho** com `node <bin do runner>`,
   até 3 em paralelo, 2 tentativas, 4 min por arquivo, dentro do limite de tempo da verificação.
3. Antes de qualquer liberação: precisa achar a base (merge-base com o branch principal) e a lista do que a
   tarefa mexeu (`git diff --relative base...HEAD`, mudanças sem commit e arquivos novos). Se a tarefa mexeu em
   config/setup/mocks globais de teste (`vitest.config*`, `setupTests*`, `__mocks__/`…), não libera.
4. Todos passam sozinhos → **aprovado com ressalva**.
5. Algum não passa sozinho → bloqueia se não terminou (tempo/erro), se foi mexido pela tarefa, ou se a tarefa
   mexeu em outro pacote do monorepo (os links de workspace no `node_modules` emprestado apontariam para o código
   novo). Senão roda na **base** (worktree temporário no merge-base, `node_modules` emprestado por symlink/junction
   — desfeito antes de remover — e `.env*` copiados). Só conta como "já quebrado" se **falhar de verdade nas duas
   tentativas** (tempo/erro de execução bloqueia); passou lá → bloqueia (a tarefa quebrou).
6. Fallback seguro (reprova como antes, com o motivo no output): nenhum arquivo identificado, linha FAIL com
   caminho ilegível, "Unhandled Errors", cobertura abaixo do mínimo, snapshots obsoletos, pacote do turbo que falhou
   sem arquivo, runner desconhecido, mais de 60 arquivos (15 na base), tempo esgotado, tarefa cancelada.
   Orçamento: o que sobrou do limite da verificação, com piso de até 10 min.

## Riscos conhecidos
- Um teste novo da tarefa que vaza estado global e derruba outros arquivos só na rodada completa passaria como
  "oscila" (mitigado: config/setup/mocks de teste mexidos bloqueiam; com `isolate` padrão do vitest/jest isso não
  acontece).
- Comandos de teste encadeados (`vitest && outra-coisa`) cuja segunda parte falha sem linha FAIL: só detectamos
  os casos conhecidos (cobertura, snapshots, turbo).

## O que a pessoa vê
- Transcript: "Alguns testes falharam (N arquivos). Conferindo cada um sozinho…" e depois
  "Verificação Testes: passou com ressalva — ⚠ Alguns testes de outras partes do app oscilam sozinhos…".
- Chip "Testes ✓ ⚠" (âmbar) com a explicação no tooltip.
- PR ganha a seção "Verificações com ressalva" com a lista dos arquivos.

## Testes
`test/testes-instaveis.test.ts`: extração (vitest/jest/turbo/ANSI/Windows), resolução em monorepo, regra de
decisão (oscila, tocado pela tarefa, já quebrado na base, quebrado pela tarefa, base real com worktree temporário,
fallbacks) e integração real com `runGates`. QA manual com vitest de verdade num monorepo npm workspaces
(`isolate: false` + estado global vazando entre arquivos): liberou com ressalva, bloqueou quando a tarefa quebrou
um teste e liberou com teste já quebrado na main.
