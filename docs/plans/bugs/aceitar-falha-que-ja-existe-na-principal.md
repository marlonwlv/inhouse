# Falha de testes que já existe na versão principal

- **Categoria:** bugs
- **Data:** 2026-12-04
- **Status:** Concluído

## Problema

Reportado no #inhouse (Matheus, Mac, projeto da Leapy): a verificação mostrava TypeScript ✓, Lint ✓, Testes ✗. O Claude concluiu que a parte compartilhada da suíte da web falha também na versão principal, sem mudança da tarefa. A pessoa escreveu "pode seguir, aceito a falha", o Claude respondeu que seguiria, mas o quadro vermelho voltava igual: a decisão no chat não muda o gate.

## Causa

1. A reconferência de `cc95afb` só decide **arquivo por arquivo**. Ela desiste (bloqueia) quando a falha não é atribuível a arquivos de teste: erro de setup global, "Unhandled Errors", pacote do turbo que falha sem apontar arquivo, mais de 15 arquivos falhando sozinhos (setup compartilhado quebra todos), ou tarefa que mexeu em outro pacote do monorepo.
2. Não havia caminho para a pessoa aceitar explicitamente uma falha que já existe na principal.

## Correção

- **Comparação da suíte inteira** (`compararSuiteComPrincipal`, em `server/services/testesInstaveis.ts`): quando a reconferência por arquivo não é conclusiva, o mesmo comando de testes roda num worktree temporário na versão principal (merge-base). Libera com ressalva ⚠ só se: a tarefa não mexeu em config/setup de teste, dependências, lockfiles, tsconfig, turbo etc.; nenhum arquivo que falha com a tarefa passa na principal; nenhum teste que falha foi mexido pela tarefa; e as linhas de erro (normalizadas: sem cores, pasta do projeto, números e pilha) da tarefa também aparecem na principal.
- **Recusas conclusivas** (a tarefa mexeu na config, mexeu no teste que falha, o teste passa na principal) não disparam a comparação.
- **node_modules da base** agora é espelhado: os links de workspace (pacotes do próprio monorepo) apontam para o pacote da base, não o da tarefa. Isso torna a comparação confiável em monorepo.
- **"Seguir mesmo assim"**: quando a principal também falha nos mesmos arquivos mas os erros não batem 100% (`falhaNaPrincipal`), a tarefa para sem chamar o Claude para consertar (não é da tarefa) e o quadro vermelho mostra o botão "Seguir mesmo assim — essa falha já existe na versão principal". A ação `aceitar_falha_principal` passa o gate com ressalva (chip ⚠, aviso no transcript, nota no PR), marca `testesFalhaAceita` na tarefa e segue sem rodar a suíte de novo. Nas próximas verificações, a falha só é aceita se a comparação confirmar de novo que ela existe na principal.
