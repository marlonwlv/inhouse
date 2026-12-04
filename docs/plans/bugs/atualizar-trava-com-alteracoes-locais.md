# Botão "Atualizar" trava com "alterações locais"

- **Categoria:** bugs
- **Data:** 2026-12-04
- **Status:** Concluído

## Sintoma
Usuário de Mac (#inhouse, 04/12), instalado por `git clone`, clicou em **Versão nova · Atualizar** e recebeu
"Há alterações locais no Inhouse. Guarde ou descarte antes de atualizar (git pull)." — sem saber usar git,
ficou preso na versão antiga.

## Causa
`aplicarUpdate()` recusava se `git status --porcelain` não estivesse vazio, contando também arquivos **novos**
(não versionados). No Mac o disco não diferencia maiúsculas: o README manda `git clone … && cd inhouse` (vira
`~/inhouse` quando feito na pasta pessoal) e a pasta de projetos padrão é `~/Inhouse` — **a mesma pasta**. Os
projetos e os espaços (`.espacos/`) do usuário passam a morar dentro do clone e a pasta nunca fica "limpa".
Arquivos versionados também mudam sozinhos: confirmado numa máquina Linux da Orgo com npm 11.6, o
`npm install` do `setup.sh` reescreve o `package-lock.json` (remove `"peer": true` de 74 linhas). Quem tem
um npm diferente do que gerou o lock fica com a pasta "alterada" logo na primeira abertura.

No Linux (disco que diferencia maiúsculas) um clone limpo + `npm install` + `npm start` fica limpo, por isso o
problema não aparecia nos testes.

## Correção
- Arquivos novos não bloqueiam e **nunca** são tocados (nada de `stash -u` / `clean`: seriam os projetos do usuário).
- Arquivos versionados alterados são guardados num stash nomeado `inhouse-auto-update <data ISO>` (identidade
  própria, funciona sem `user.name`) antes do `pull --ff-only`. Pull falhou → `stash apply <sha>` + `drop`
  (volta tudo como estava). Pull deu certo → o stash fica guardado, recuperável, sem conflitar com a versão nova.
- `setup.sh` e `setup.ps1` usam `npm ci` (instala exatamente o lock, nunca o reescreve), com `npm install`
  só se o lock não bater com o `package.json`. Na mesma máquina, `npm ci` deixa a pasta limpa.
- Mensagens sem jargão (sem internet; arquivo com o mesmo nome; genérica com o link do ZIP), em janela em vez de
  toast, e a confirmação não fala mais "git pull".

## Quem está na versão antiga
O código antigo ainda recusa, então o botão não resolve para quem já está preso. Caminho sem terminal: baixar o
ZIP (`https://github.com/marlonwlv/inhouse/archive/refs/heads/main.zip`), abrir e dar dois cliques no
`inhouse.command` da pasta nova. Tarefas e configurações ficam em `~/.inhouse` e os projetos em `~/Inhouse`,
fora da pasta baixada, então aparecem iguais.
