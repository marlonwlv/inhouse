# Testes instáveis travam Verificações sem o botão "Seguir mesmo assim"

- **Categoria:** bugs
- **Data:** 2026-12-04
- **Status:** Concluído

## Problema

Reportado no #inhouse (Matheus, projeto da Leapy, depois do PR #26): Verificações com TypeScript ✓, Lint ✓, Testes ✗ e só "Tentar de novo" / "Cancelar tarefa" — sem o botão "Seguir mesmo assim". O Claude da tarefa rodou os testes do app web 7 vezes: falharam todas (antes e depois das mudanças), de 4 a 12 grupos por rodada, e os grupos **mudavam** de uma rodada para outra (exportar, Secretaria, vagas, candidatos, coletas). Os testes da parte alterada passaram sempre. Terminou com "CONSERTO: impossivel — a falha já existe no projeto".

## Causa

A comparação da suíte com a versão principal (`compararComBase`) só oferecia o botão quando **os mesmos arquivos** falhavam nos dois lados. Com testes instáveis, a principal falha em outro grupo de arquivos → "falha um teste que passa na versão principal" → sem `falhaNaPrincipal` → o Claude era chamado para consertar, declarava impossível e a tarefa parava sem saída. O mesmo acontecia com saída grande demais (mais de 300 linhas de erro) ou mais de 50 erros diferentes — comuns quando 12 grupos falham.

A reconferência rodava (as linhas "Rodando os mesmos testes na versão principal…" aparecem no Registro), mas a conclusão só ficava no fim da saída do gate.

## Correção

- `compararComBase`: com a principal também falhando, se **nenhum teste que falha foi criado/alterado pela tarefa** (checado primeiro, sempre) e nenhum pacote falha só com a tarefa, e **cada lado derruba arquivos que o outro não derrubou** (sinal de instabilidade), vira `jaNaPrincipal` + `instavel` (`errosSoNaTarefa` = `§arquivo:<pacote>::<arquivo>`). Se a principal só falha num pedaço do que falha com a tarefa, é tratado como provável regressão (o Claude conserta, como antes). Nunca libera sozinho: só o botão, e o aceite não vale para a rodada seguinte (`reaceitavel: false`).
- Saída grande demais / erros demais com os mesmos arquivos: também oferece o botão, com `reaceitavel: false`.
- Aceite anterior só libera sozinho se a lista aceita não for vazia e cobrir todas as diferenças.
- `GateResult.testesInstaveis` muda o texto: mensagem própria (`MSG_FALHA_INSTAVEL_NA_PRINCIPAL`) e botão "Seguir mesmo assim — esses testes falham sozinhos, também na versão principal".
- `GateResult.comparacao`: a conclusão da comparação com a principal. Quando o Claude declara CONSERTO impossível, a mensagem do quadro vermelho inclui essa conclusão (ou aponta o botão, se a falha também existe na principal).
- Mantido: teste mexido pela tarefa que falha, config/dependências alteradas, ou suíte que passa na principal → sem botão.
