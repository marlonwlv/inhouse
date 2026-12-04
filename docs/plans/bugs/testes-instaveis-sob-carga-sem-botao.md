# Testes instáveis sob carga não ofereciam "Seguir mesmo assim"

- **Categoria:** bugs
- **Data:** 2026-12-04
- **Status:** Concluído

## Caso
Matheus (Mac, 10 CPUs), projeto leapy (monorepo pnpm), espaços 46 a 55 verificando ao mesmo
tempo (carga ~31). Testes ✗ com 4 a 12 arquivos diferentes a cada rodada, com e sem a tarefa.
Mesmo com o PR #26 na main, o quadro vermelho só mostrava "Tentar de novo" / "Cancelar tarefa"
e o Claude terminava em `CONSERTO: impossivel`.

## Causa
1. A reconferência arquivo por arquivo não lia a saída do `pnpm -r` (prefixo `apps/web test:`):
   o fix (commit 62ce715, ASS-96) nunca entrou na main. Caía sempre na comparação da suíte inteira.
2. `compararComBase` exigia que TODO arquivo que falhou com a tarefa também falhasse na principal.
   Com a suíte oscilando, sempre sobrava um arquivo "novo" → `jaNaPrincipal: false` → sem botão,
   e o gate ia para o conserto automático do Claude, que desistia.
3. Sem limite de verificações simultâneas entre espaços: a carga é o que faz a suíte oscilar.

## Correção
- Cherry-pick do fix pnpm (62ce715 + 769deed).
- `compararComBase`: se a principal também falha, tem arquivos em comum com a tarefa E falha em
  arquivos que a tarefa não falhou (oscila lá também), e a tarefa não mexeu em teste que falha nem
  em config → `jaNaPrincipal: true` (botão "Seguir mesmo assim"), sem liberar sozinho. Os arquivos
  só da tarefa entram em `errosSoNaTarefa` como `§arquivo:<chave>`.
- Fila global das verificações (`limiter`, tipo `verificacoes`, ¼ das CPUs, 1 a 4;
  `INHOUSE_MAX_VERIFICACOES`), com aviso "Esperando a vez" no chat. A espera não conta no limite.

## Fora
- Fix da porta/versão (738a895, ASS-98) segue fora da main; sem `/api/versao`.
