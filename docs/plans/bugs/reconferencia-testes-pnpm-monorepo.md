# Reconferência de testes instáveis não funcionava em monorepo pnpm

- **Categoria:** bugs
- **Data:** 2026-12-04
- **Status:** Concluído

## Sintoma
Mesmo depois da reconferência de testes instáveis (`verificacao-trava-teste-instavel.md`), uma tarefa no
monorepo `leapy-edtech/leapy` (calculadora de cota, `apps/web`) seguiu presa em "Testes ✗" com
"O Claude tentou corrigir mas concluiu que não resolve sozinho". O bloco `unit` do `apps/web` roda com
`isolate: false` (worker reusado entre arquivos) e falha em arquivos alheios, diferentes a cada rodada;
sozinhos, passam.

## Causa
O gate roda `npm run test` na raiz → `pnpm -r --if-present test`. Com 2+ pacotes, o pnpm prefixa cada linha
com a pasta do pacote e o script: `apps/web test:  FAIL  |unit| tests/unit/x.test.tsx > …`. O coletor só
conhecia o prefixo do turbo (`web:test:`), não reconhecia a linha como falha, não achava nenhum arquivo e caía
no fallback "não deu para identificar quais arquivos de teste falharam" — reprovando como antes.

## Correção (`server/services/testesInstaveis.ts`)
- Reconhece o prefixo do `pnpm -r` (`<pasta/do/pacote> <script>: `, pasta com "/" ou "."), guarda a pasta
  como pacote da falha e localiza o pacote também pela pasta relativa (além do nome, usado pelo turbo).
- `apps/web test: Failed` marca o pacote como falho: pacote que falhou sem apontar arquivo continua bloqueando.
- "Unhandled Errors" do vitest com `This error originated in "<arquivo>" test file` (todos os erros com origem)
  viram arquivos a reconferir sozinhos; erro sem origem continua bloqueando. No leapy a rodada `unit` local
  trouxe 11 arquivos falhos + 4 erros não tratados, todos com origem.
- O resto da regra (rodar sozinho, base, tocados pela tarefa, limites) não muda.

## QA real
Saída real do `vitest run --project unit` na main do leapy (08e9ea4c, 11 arquivos falhos, 4 Unhandled Errors),
prefixada como o `pnpm -r` faz, passada ao `reconferirFalhas` com o worktree real: os 11 passaram sozinhos →
aprovado com ressalva em 82 s. Antes da correção: 0 arquivos identificados → reprovado.

## Testes
`test/testes-instaveis.test.ts`: extração com prefixo pnpm (FAIL, ❯, ANSI, `|unit|`), resolução do pacote pela
pasta, fallback com pacote pnpm falho sem arquivo e integração real com `runGates` (saída no formato do pnpm -r →
Testes ✓ com ressalva). Os 3 testes novos falham sem a correção.
