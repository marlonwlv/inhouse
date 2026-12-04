# Instalação por ZIP presa na versão antiga (Mac)

- **Categoria:** bugs
- **Data:** 2026-12-04
- **Status:** Concluído

## O que aconteceu
O Matheus instalou o InHouse pelo ZIP. O ZIP não traz `.git`, então:
- `ehRepoInhouse()` é falso → `update.suportado = false`: a pílula "Versão nova · Atualizar" nunca aparece;
- `registrarVersaoRodando()` grava `null` → a linha "Versão do InHouse em uso" em Configurações nunca aparece, nem na versão nova;
- cada ZIP novo vira outra pasta (`inhouse-main`, `inhouse-main 2`…) e é fácil abrir a antiga pelo arquivo `inhouse`;
- se um InHouse antigo segue vivo na porta 4400, o `inhouse.command` novo falha ao subir, mas o navegador abre e quem responde é o antigo.

Resultado: passo a passo de "fechar, atualizar, conferir a versão" não tinha como dar certo.

## Correção
`scripts/mac/instalar.sh`, um comando só para colar no Terminal:

```
bash -c "$(curl -fsSL https://raw.githubusercontent.com/marlonwlv/inhouse/main/scripts/mac/instalar.sh)"
```

Fecha o que estiver na porta 4400, clona/atualiza com git em `~/inhouse-app` (pasta fixa; não `~/inhouse`, que no Mac é a mesma de `~/Inhouse`), cria o atalho `InHouse.command` na Mesa apontando para ela, mostra a versão e abre pelo `inhouse.command`. Apps e tarefas ficam em `~/Inhouse` e `~/.inhouse`, então nada se perde. Daí em diante o botão Atualizar e a linha de versão funcionam.
