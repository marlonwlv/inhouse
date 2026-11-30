# Atualizar sozinho — aviso visível + reinício automático

- **Categoria:** features
- **Data:** 2026-11-30
- **Status:** Em andamento

## Problema (investigação)

O aviso de versão nova era uma pílula discreta no topo ("Versão nova · Atualizar"). Quem usa o
InHouse não é técnico e não percebe; continua em versões velhas e cai em bugs já corrigidos
(ex.: limite de 5 min das Verificações, PR #19). Mesmo quando clica, o fluxo terminava em
"Feche e abra o Inhouse de novo" — fechar a janela preta e abrir de novo é justamente o passo que
a pessoa não faz.

Mecanismo atual (antes deste plano):

- `server/services/update.ts`: `checarUpdate()` faz `git fetch` + `rev-list --count HEAD..origin/<branch>`;
  roda no boot e a cada 3h (`server/index.ts`), avisa por SSE `update_status`.
- `POST /api/update` → `aplicarUpdate()`: recusa pasta suja, `git pull --ff-only`, devolve
  "Atualizado! Feche e abra…". Não instala dependências nem reinicia.
- Os lançadores (`inhouse.command`, `inhouse.cmd`) rodam `npm start` (= `tsx server/index.ts`);
  na próxima abertura, `scripts/deps-ok.mjs` percebe `package-lock` novo e roda o setup.

## Spec

1. **Faixa grande no topo de todas as telas** quando há versão nova:
   "Tem uma versão nova do InHouse com correções. Clique para atualizar — leva menos de 1 minuto."
   Botão grande **Atualizar agora** e **Depois** (esconde a faixa por 4 horas; a pílula do topo
   continua como lembrete).
2. Checagem ao abrir a página (com folga de 5 min entre checagens) e **a cada 1 hora** no servidor.
3. **Atualizar agora** abre uma janela de progresso em linguagem simples:
   Baixando → Instalando as peças novas (só se o `package-lock` mudou) → Reiniciando → Pronto.
   A página percebe que o servidor voltou com a versão nova e recarrega sozinha mostrando
   **"Pronto! InHouse atualizado."**
4. **Trabalho em andamento** (tarefa `rodando`, projeto baixando, `npm install` de projeto ou de
   espaço): não atualiza; mostra "Espere a tarefa terminar".
5. **Falha** em qualquer passo: mensagem simples + **Tentar de novo**; o InHouse nunca fica
   quebrado — volta ao commit anterior (e às dependências dele).
6. Mac e Windows. Quem ainda roda a versão antiga faz **uma última vez** o fechar/abrir (o código
   que roda o clique é o antigo); dali em diante é automático.

## Plano de engenharia

**Supervisor no `npm start`** (`scripts/iniciar.mjs`, Node puro, sem dependências):

- `npm start` passa a ser `node scripts/iniciar.mjs`, que sobe o servidor (`tsx server/index.ts`)
  como filho com `INHOUSE_SUPERVISOR=1` e `stdio: inherit`. Os dois lançadores já chamam
  `npm start`, então não mudam — e o lançador antigo pega o supervisor na próxima abertura,
  porque o npm lê o `package.json` novo.
- Filho sai com **código 75** = "reinicia". Qualquer outro código encerra o supervisor com o mesmo
  código (fechar a janela/Ctrl+C continuam encerrando).
- Ao reiniciar, se `node_modules/.inhouse-deps` não bate com o `package-lock` (mesma marca do
  setup e do `deps-ok.mjs`), roda `npm install` **com o servidor parado** — no Windows o
  `esbuild.exe` do tsx fica travado enquanto o servidor roda.
- **Rollback**: o servidor grava `.inhouse-update.json` (`{ anterior }`, ignorado pelo git) antes de
  sair. Se o `npm install` falhar, ou se o servidor novo cair em menos de 60 s, o supervisor faz
  `git reset --hard <anterior>`, reinstala as dependências se preciso, grava
  `{ resultado: "voltou", motivo }` e sobe a versão anterior. O servidor lê isso no boot e a UI
  mostra "A atualização não deu certo… voltamos para a versão de antes" com **Tentar de novo**.

**Servidor** (`server/services/update.ts`):

- `UpdateInfo` ganha `versao` (SHA curto), `reiniciaSozinho` (há supervisor) e `falha?`.
- `aplicarUpdate()`: recusa tarefa rodando (`codigo: "tarefa_rodando"`) e pasta mexida; anota o
  HEAD; `git pull --ff-only`; se falhar e o HEAD mudou, `reset --hard` no anterior. Sucesso com
  supervisor → grava o marcador, responde `{ ok, reiniciar: true, instalarDeps }` e sai com 75
  logo depois (mesmo `shutdown` que já derruba previews e fases sem deixar órfãos).
  Sem supervisor (`npm run dev`, app de Mac) → mensagem de fechar e abrir, como antes.
- `POST /api/update/checar` (com folga de 5 min) para a página checar ao abrir.

**UI** (`public/app.js`): faixa `#update-banner`, janela de progresso modal, espera o servidor
voltar consultando `/api/state` (o banner "Servidor fora do ar" fica escondido durante a
atualização), compara `versao` e recarrega; `sessionStorage` leva o "Pronto!" para depois do
reload. Timeout de 10 min → "está demorando mais que o normal, olhe a janela preta".

**Testes**: `test/update.test.ts` (detecção, tarefa rodando, deps mudaram, pull falha com
rollback, marcador e falha no boot); `test/supervisor.test.ts` (reinicia no 75, sai com outro
código, instala deps com fake npm, rollback por npm falho e por queda logo após atualizar, com
repositório git real); `test/ui-static.test.ts` cobre a faixa no HTML.

## Ajustes da revisão (/review + revisor independente)

- `/api/update*` com a mesma guarda das rotas de instalar (Host local, POST só JSON, Origin local).
- Uma atualização por vez: chamadas simultâneas recebem a mesma promessa (sem dois `git pull`
  disputando o lock nem regravando o marcador com o commit novo); a UI trava antes do 1º `await`.
- O servidor antigo não reporta a versão nova antes de sair; a página só comemora quando OUTRO
  servidor (`iniciadoEm` diferente) responde com outra `versao`. A versão sai antes do `git fetch`.
- Supervisor: apaga `node_modules/.inhouse-deps` antes do `npm install` (install pela metade nunca
  passa por "em dia"); npm chamado como `node npm-cli.js` (sem `cmd.exe`, o timeout mata o npm de
  verdade); PATH com o Git que o InHouse instala; a volta grava `nao_voltou` quando o git ou a
  reinstalação falham, e a tela pede para fechar e abrir (o lançador reinstala ao abrir).
- Windows: o supervisor não repassa sinais (o filho recebe o evento do console sozinho);
  `inhouse.cmd` termina num bloco de uma linha, porque o `cmd.exe` lê o arquivo aos pedaços e o
  `git pull` troca o arquivo enquanto ele roda.

## Fora de escopo

- App de Mac (`app-mac/`, servidor empacotado, não é clone git): segue sem auto-update.
- O próprio supervisor só é trocado na próxima abertura manual (protocolo dele é estável).
