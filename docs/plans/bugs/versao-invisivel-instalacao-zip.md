# Versão em uso não aparece em instalação pelo ZIP

- **Categoria:** bugs
- **Data:** 2026-12-04
- **Status:** Concluído

## Sintoma
Usuário (#inhouse, 04/12) instalado pelo ZIP seguiu o passo a passo para conferir
"Versão do InHouse em uso: de86737" em Configurações e a linha não existia (nem o
tooltip do logo).

## Causa
`server/services/update.ts` só descobria a versão por `git rev-parse HEAD`. Sem clone
git (ZIP), `versaoRodando` ficava `null` e o campo `versao` nunca ia para a UI.

## Correção
- Arquivo `VERSAO` versionado com o placeholder `$Format:%h$` e `VERSAO export-subst` no
  `.gitattributes`: o ZIP do GitHub (git archive) troca o placeholder pelo commit curto.
- Sem clone git, o servidor lê o `VERSAO` uma vez no boot e manda `versao` no estado
  (`suportado: false`, sem a lógica de "reabrir"). Placeholder literal, vazio ou inválido =
  versão desconhecida (a linha continua escondida).
- Clone git segue usando `rev-parse HEAD` (ignora o `VERSAO`).
- App de Mac (`build-mac-app.sh`) grava o commit no `VERSAO` do bundle.

## Testes
`test/update.test.ts` — ZIP com commit, CRLF/hash longo, placeholder/vazio/sem arquivo,
clone ignora o arquivo e o repositório guarda o placeholder + export-subst.
