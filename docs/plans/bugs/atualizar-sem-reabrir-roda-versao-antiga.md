# "Atualizar" sem reabrir seguia rodando a versão antiga

- **Categoria:** bugs
- **Data:** 2026-12-04
- **Status:** Concluído

## Problema

Reportado no #inhouse (Matheus, projeto da Leapy, depois do PR #27): mesmo depois de "atualizar", o quadro vermelho de Verificações seguia sem o botão "Seguir mesmo assim". O print mostrava a mensagem no formato antigo ("O Claude tentou corrigir mas concluiu que não resolve sozinho: … Isso costuma pedir uma decisão sua"), sem a conclusão da comparação com a versão principal que o código do PR #27 sempre acrescenta — ou seja, o servidor em uso ainda era o anterior.

## Causa

O botão "Atualizar" baixa o código novo para a pasta, mas o servidor que está rodando continua com o código antigo na memória até alguém fechar a janela do Terminal e abrir o InHouse de novo. Mesmo assim a pílula "Versão nova" sumia (a pasta já estava em dia), dando a impressão de que estava atualizado. Não havia como ver, na tela, qual versão estava em uso.

## Correção

- `npm start` passa a rodar `scripts/iniciar.mjs`, que sobe o servidor e o sobe de novo quando ele sai com o código 75 (REINICIAR). Fechar a janela, Ctrl+C ou erro seguem encerrando de verdade.
- O servidor grava o commit que carregou ao subir (`versao`). Se o commit da pasta ficar diferente (depois do Atualizar ou de uma atualização por fora; checagem local a cada minuto), `update.reabrir = true` e a pílula vira "Versão nova baixada · Reabrir".
- Depois do Atualizar, quando dá (`INHOUSE_REINICIAVEL=1` e dependências em dia pelo `deps-ok.mjs`), o InHouse reabre sozinho (`POST /api/reabrir`) e a página recarrega quando a versão nova responde. Se as dependências mudaram, explica como fechar e abrir à mão (o launcher instala antes de abrir).
- Versão em uso visível em Configurações (e no tooltip do logo), para conferir por print.
- Quem está numa versão anterior a esta precisa fechar e abrir uma vez (o servidor antigo não sabe reabrir).

Relacionado: PR #20 (aberto, antigo) propunha reiniciar sozinho junto com um aviso grande; esta correção é a parte mínima, sobre a main atual.
