# Atualização nativa para instalações por ZIP

> **Categoria:** features · **Data:** 2026-12-02 · **Status:** Em andamento · **PR:** [#21](https://github.com/marlonwlv/inhouse/pull/21)

## Contexto

Usuários não técnicos que instalaram o InHouse baixando um ZIP não têm `.git`. Em
`origin/main`, `server/services/update.ts` considera essas instalações não suportadas e exige
troca manual da pasta. O PR #20 já resolve aviso, proteção de tarefas, reinício e rollback para
clones git; esta entrega reaproveita esse fluxo e acrescenta um segundo provedor de atualização
para ZIP, sem duplicar UI nem supervisor.

Os dados que não podem ser perdidos já vivem fora da instalação: estado, configurações globais,
transcrições, anexos e ferramentas em `~/.inhouse`; projetos e espaços em `~/Inhouse` (ou nos
caminhos `INHOUSE_*`). A troca deve preservar também arquivos locais ignorados dentro da pasta
do app, quando existirem.

## Resultado para a pessoa

1. Instalações git e ZIP consultam uma fonte compatível com seu tipo.
2. Para ZIP, a versão instalada (`package.json`) é comparada com a release estável mais recente
   de `marlonwlv/inhouse`; pré-releases não entram automaticamente.
3. O mesmo aviso claro do PR #20 oferece **Atualizar agora** e **Depois**.
4. Ao atualizar um ZIP, o InHouse baixa o `zipball` da release, valida tamanho e estrutura,
   extrai em pasta temporária, prepara a troca e reinicia pelo supervisor.
5. O supervisor substitui somente arquivos do aplicativo, mantém dados/configurações locais,
   restaura permissões executáveis no macOS, reinstala dependências quando o lockfile muda e
   sobe a nova versão.
6. Se download, extração, troca, instalação ou primeiro boot falhar, a pasta anterior volta
   automaticamente. A UI informa a volta e permite tentar outra vez.
7. Nenhuma atualização começa com tarefa, clone, instalação ou outra atualização em andamento.

## Decisões de engenharia

- **Fonte ZIP:** GitHub Releases (`/repos/marlonwlv/inhouse/releases/latest` e `zipball_url`). O
  campo `version` do `package.json` precisa acompanhar cada release. Clones continuam seguindo
  o branch atual via git, como no PR #20.
- **Download:** cliente HTTPS nativo do Node, com redirects limitados, timeout, limite de 100 MB,
  `User-Agent` explícito e somente hosts HTTPS esperados do GitHub. Sem token obrigatório.
- **Extração:** `tar` do sistema (`tar.exe` no Windows moderno; `/usr/bin/tar` no macOS), chamado
  sem shell. O conteúdo é validado antes da troca: uma única raiz, `package.json` com nome
  `inhouse` e versão esperada, `package-lock.json`, lançadores e `server/`.
- **Staging:** fica ao lado da instalação, não em `~/.inhouse`, para que cada rename aconteça no
  mesmo volume. O diário em `~/.inhouse/update.json` guarda protocolo, versão, raiz canônica, backup,
  staging, fase e lista de entradas já movidas; gravação é `tmp` + rename. Nenhum caminho vindo da
  rede é usado como destino.
- **Troca:** a raiz permanece no lugar, pois no Windows o `cmd.exe` aberto mantém essa pasta como
  diretório atual. Com o servidor parado, o supervisor move as entradas antigas (exceto
  `node_modules` e locais preservados) para um backup irmão e move as novas para a raiz, uma por
  vez, registrando cada passo no diário. Preserva `.env`, `.env.*` exceto exemplos e
  `.inhouse-local.json`, sem sobrescrever arquivos fornecidos pela release.
- **Permissões:** após extração/troca, aplica modo executável em `*.command`, `scripts/**/*.sh` e
  binários já marcados no pacote; no Windows preserva `.cmd`/`.ps1` e usa renome com retry para
  antivírus/indexadores.
- **Rollback:** backup só é removido depois de dependências prontas e 60 s de servidor saudável.
  Falha restaura a pasta anterior, suas dependências e os arquivos locais. Backups temporários
  antigos são limpos apenas quando não pertencem a uma atualização ativa.
- **Compatibilidade do supervisor:** o protocolo do marcador é versionado e o supervisor antigo
  só executa operações que conhece. A primeira atualização que introduz o supervisor ainda pede
  uma reabertura, como documentado no PR #20; as seguintes são automáticas.
- **Autenticidade:** aceita somente release não-draft/não-prerelease, `tag_name` no formato
  `v<semver>` igual ao `package.json` extraído e redirects HTTPS para hosts esperados do GitHub.
  O ZIP automático do GitHub não publica checksum independente; essa limitação fica explícita e a
  validação estrutural impede pacote acidental ou malformado, mas não substitui assinatura.

## Contratos

- `UpdateInfo`: inclui `tipo: "git" | "zip"`, `versao`, `novaVersao?`, `reiniciaSozinho` e
  `falha?`; instalações sem release acessível continuam funcionando sem aviso.
- `POST /api/update`: mantém a proteção local de Host/Origin/JSON, é idempotente e retorna códigos
  estáveis (`tarefa_rodando`, `falha_download`, `pacote_invalido`, `permissao_negada`).
- Marcador persistente não guarda segredo e é escrito atomicamente.

## Critérios de aceite

- [x] ZIP da versão atual detecta uma release estável posterior e mostra o aviso.
- [x] ZIP atualizado preserva `~/.inhouse`, `~/Inhouse`, configurações globais, tarefas,
      transcrições, anexos e arquivos locais explicitamente suportados.
- [x] Clone git mantém o comportamento do PR #20 sem regressão.
- [x] Atualização é recusada enquanto existir tarefa/clone/install em andamento.
- [ ] Windows e macOS passam por download, extração, troca, reinstalação e reinício usando apenas
      ferramentas disponíveis no setup suportado.
- [ ] Lançadores continuam executáveis depois da troca (`inhouse.command` no macOS e
      `inhouse.cmd`/PowerShell no Windows).
- [ ] Falhas injetadas em download, pacote, rename, npm install e primeiro boot restauram a versão
      anterior automaticamente; falha de rollback produz orientação honesta.
- [x] A UI volta após o restart e mostra sucesso somente quando `iniciadoEm` e versão mudaram.
- [x] Testes focados, typecheck, smoke e suíte completa passam; CI cobre Windows, macOS e Linux.

## Testes

- Unidade: semver/release, redirects/limites de download, manifesto inválido, preservação local,
  permissões e caminhos fora da raiz.
- Integração: ZIPs temporários reais e servidor/supervisor em processos filhos; sucesso e falhas
  em cada fase com rollback.
- UI estática: textos, estados de progresso, bloqueio por tarefa, sucesso e rollback.
- Validação manual: uma pasta ZIP real em Windows 11 e macOS, com tarefa/configuração de teste,
  atualizada para uma release de validação.

## Rollback da entrega

Reverter o PR restaura o updater git anterior. O protocolo de marcador desconhecido deve ser
ignorado com segurança; nenhum dado da pessoa fica dentro da pasta substituída. Uma atualização
ZIP em andamento sempre mantém a pasta anterior até o health check terminar.

## Fora de escopo

- Atualizar o app `.app`/DMG de menu bar assinado; esta entrega cobre a instalação por ZIP aberta
  pelos lançadores `inhouse.command` e `inhouse.cmd`.
- Canal beta/pré-release e atualização silenciosa sem ação da pessoa.
- Preservar modificações arbitrárias em arquivos versionados do InHouse; apenas arquivos locais
  documentados são carregados para a nova pasta.

## Arquivos principais

- `server/services/update.ts`, `server/services/updatePackage.ts`, `server/api/routes.ts`,
  `server/index.ts`, `shared/types.ts`
- `scripts/iniciar.mjs`
- `inhouse.command`, `inhouse.cmd`, `public/{index.html,app.js,styles.css}`
- `test/update.test.ts`, `test/supervisor.test.ts`, testes de pacote ZIP e `.github/workflows/ci.yml`

## Revisão de engenharia

### Escopo e estrutura

Escopo aceito como está. A estrutura menor reaproveita integralmente o supervisor, o bloqueio de
trabalho e a UI do PR #20. A lógica de release/download/extração fica em um módulo TS testável;
troca/rollback continuam no supervisor Node puro, porque precisam rodar com o servidor parado.

### Fluxo

```text
GET release estável -> validar metadados/semver -> aviso
        |
        v
POST /api/update -> trava de trabalho -> download limitado -> listar ZIP seguro
        -> extrair staging -> validar manifesto -> diário "preparado" -> exit 75
        |
        v
supervisor -> servidor parado -> backup por entrada -> instalar nova árvore
        -> chmod Mac -> npm install se lock mudou -> subir -> saúde 60 s
        | sucesso                              | falha
        v                                      v
limpar backup/diário                    parar -> restaurar entradas antigas
        -> UI "Pronto"                        -> deps antigas -> subir -> UI "voltou"
```

### Achados resolvidos

- [P0] (confiança 9/10) `inhouse.cmd:6` mantém a raiz como diretório atual enquanto o plano antigo
  propunha renomear essa raiz. Resolvido mantendo a raiz e trocando entradas com diário externo.
- [P1] (confiança 9/10) `server/config.ts:16-20` confirma que dados essenciais ficam fora da
  instalação, mas arquivos locais na raiz não tinham contrato. Resolvido com allowlist explícita e
  testes de preservação.
- [P1] (confiança 8/10) `docs/plans/features/atualizacao-nativa-zip.md:35-42` confiava em metadados
  e pacote remotos sem amarrar tag e manifesto. Resolvido exigindo release estável, semver estrito,
  host HTTPS permitido, versão extraída igual à tag e estrutura conhecida.
- [P1] (confiança 8/10) crash no meio de uma troca por arquivo poderia deixar uma árvore híbrida.
  Resolvido com diário atômico fora da raiz e recuperação idempotente antes de qualquer novo boot.

### Cobertura exigida

```text
CHECAGEM ZIP
├─ release posterior válida -> disponível
├─ mesma/menor versão -> sem aviso
├─ draft/prerelease/tag inválida/offline -> degrada sem quebrar
└─ clone git -> fluxo existente preservado

PREPARAÇÃO
├─ redirect/timeout/limite/host inesperado -> falha recuperável
├─ ZIP traversal/symlink/múltiplas raízes/manifesto divergente -> rejeita
└─ pacote válido -> staging + diário atômico

TROCA [integração]
├─ sucesso -> arquivos novos + locais/dados preservados + executáveis
├─ falha em cada rename -> replay/rollback idempotente
├─ npm install falha -> versão e dependências antigas
├─ servidor cai antes de 60 s -> rollback
└─ processo/máquina para no meio -> próxima abertura recupera antes do boot

USUÁRIO [E2E]
├─ aviso -> Atualizar agora -> progresso -> recarga -> sucesso
├─ Depois -> faixa some e pílula permanece
├─ tarefa/clone/install ativo -> bloqueia sem interromper trabalho
└─ rollback -> mensagem leiga + Tentar de novo
```

### Performance e limites

Download limitado a 100 MB e um update por vez. Listagem e extração usam disco temporário, não
carregam o ZIP inteiro em memória. Checagem de release respeita cache e não fica no caminho das
rotas normais.

### Não está no escopo

App `.app`/DMG, canal beta, atualização silenciosa e preservação de alterações arbitrárias em
arquivos distribuídos.

### Tarefas de implementação

1. Integrar o PR #20 e manter seus testes de regressão git/UI/supervisor.
2. Implementar provedor de release ZIP e preparação segura do pacote.
3. Estender o diário/supervisor para troca interna, recuperação e permissões.
4. Conectar estados/tipos/UI sem criar um segundo fluxo visual.
5. Cobrir unidade, integração de processo/ZIP, CI multi-OS e instruções manuais.

## Revisão de design

Modo da superfície: **OPERATE**. O update deve interromper o mínimo possível, explicar o estado em
linguagem comum e transmitir segurança sem expor git, ZIP, semver, lockfile ou rollback.

### Hierarquia

```text
AVISO DISPONÍVEL
1. "Tem uma versão nova do InHouse" (o que aconteceu)
2. "Atualizar agora" (ação principal)
3. "Depois" (saída reversível; a pílula permanece)

ATUALIZAÇÃO EM CURSO
1. Título do estado atual
2. Lista curta: Baixando -> Conferindo -> Instalando, se necessário -> Reiniciando
3. Orientação: manter a página e a janela do InHouse abertas

RESULTADO
1. Sucesso ou volta para a versão anterior
2. Confirmação explícita de que tarefas e projetos continuam no lugar
3. Continuar ou Tentar de novo
```

O banner e o modal do PR #20 são a referência visual. Reusar tokens, `.btn`, `dialog`, spinner,
tipografia Onest, temas claro/escuro e o padrão de toast existentes; não criar uma segunda
linguagem visual nem cards decorativos.

### Estados visíveis

| Estado | O que a pessoa vê | Ação |
|---|---|---|
| Sem versão nova/offline | Nada; o app continua normal | Nenhuma |
| Versão disponível | Faixa no topo em todas as telas, sem prometer tempo exato | **Atualizar agora** / Depois |
| Adiado | Faixa some por 4 h; pílula permanece no cabeçalho | Atualizar |
| Baixando | Modal: “Baixando a versão nova” | Aguardar |
| Conferindo | Modal: “Conferindo se está tudo certo” | Aguardar |
| Instalando | Modal: “Instalando as peças novas” | Aguardar |
| Reiniciando | Modal: “Reiniciando o InHouse”; estado offline comum fica oculto | Aguardar |
| Trabalho ativo | “Espere este trabalho terminar para atualizar sem perder nada” | Fechar |
| Falha antes da troca | “Não deu para baixar/preparar. Seu InHouse continua igual.” | Tentar de novo |
| Rollback concluído | “A atualização não terminou. Voltamos para a versão de antes.” | Tentar de novo / Fechar |
| Rollback falhou | Passos separados para Mac e Windows, sem afirmar que está funcionando | Fechar e abrir / pedir ajuda |
| Sucesso | “Pronto! InHouse atualizado. Suas tarefas e projetos continuam aqui.” | Continuar |

### Jornada

| Passo | Pessoa faz | Deve sentir | Como a UI sustenta |
|---|---|---|---|
| 1 | Vê o aviso | Orientada, não alarmada | Uma frase, um CTA principal e uma saída |
| 2 | Clica em atualizar | Confiante | Modal bloqueia clique duplo e explica o próximo passo |
| 3 | Espera | No controle | Etapa atual visível; sem percentuais inventados |
| 4 | Servidor reinicia | Segura | A página assume a reconexão e não mostra erro offline conflitante |
| 5 | Volta | Aliviada | Sucesso só após nova subida e versão nova confirmadas |
| 5b | Algo falha | Amparada | Mensagem assume a falha, confirma rollback real e oferece recuperação |

### Responsivo e acessível

- Banner vira duas linhas até 760 px; em 480 px, ações ocupam a largura e cada botão tem ao menos
  44 px de altura. O CTA vem primeiro na ordem do DOM.
- Modal usa `width: min(480px, calc(100vw - 32px))`, rolagem interna quando a altura não cabe e
  não depende de hover.
- Título recebe foco ao abrir; ao fechar, foco volta ao botão que iniciou. Durante o update,
  `aria-busy="true"`, etapa atual em `role="status" aria-live="polite"` e lista de passos marcada
  semanticamente. Ícones são decorativos; texto nunca depende só de cor.
- Escape não fecha enquanto há troca em curso; leitor de tela recebe “Atualização em andamento,
  aguarde”. Em erro/sucesso, Escape e botão fecham normalmente.
- Contraste mínimo 4,5:1, foco visível de 3 px, tema escuro testado e animação removida com
  `prefers-reduced-motion`.
- Não usar “leva menos de 1 minuto”. Texto padrão: “Pode levar alguns minutos. A página volta
  sozinha quando terminar.” Somente a recuperação manual menciona Terminal/janela preta e separa
  a instrução por sistema.

### Resultado dos 7 passes

- Informação: 7/10 -> 10/10 com hierarquia e fluxo definidos.
- Estados: 6/10 -> 10/10 com tabela completa de espera, bloqueio, falha, rollback e sucesso.
- Jornada: 8/10 -> 10/10 com arco de confiança e recuperação.
- Risco de UI genérica: 9/10 -> 10/10; o banner e o modal são padrões utilitários necessários,
  sem grid de cards, gradiente, ornamento ou copy de marketing.
- Sistema visual: 8/10 -> 9/10; não há `DESIGN.md`, então a referência é a UI existente e seus
  tokens. Nenhuma divergência nova é permitida.
- Responsivo/acessibilidade: 7/10 -> 10/10 com comportamento mobile, foco e live regions.
- Decisões abertas: 0.

### Tarefas de design na implementação

- [ ] Adaptar a faixa/modal do PR #20 para os estados ZIP sem duplicar componentes.
- [ ] Acrescentar etapa “Conferindo se está tudo certo” e textos honestos de duração/rollback.
- [ ] Implementar foco, `aria-busy`, live region, retorno de foco e alvos de 44 px.
- [ ] Testar 375 px, 768 px, desktop, tema escuro, teclado e movimento reduzido.

### Fora do escopo de design

Redesenhar navegação, criar tela de histórico de versões e adicionar notas completas da release.

### O que já existe

PR #20: faixa global, pílula adiada, modal de progresso, sucesso/rollback e tokens responsivos.
`public/styles.css`: paleta, tipografia, foco, botões, dialog e temas. `public/app.js`: renderização
central e ações delegadas.

## GSTACK REVIEW REPORT

| Review | Trigger | Why | Runs | Status | Findings |
|--------|---------|-----|------|--------|----------|
| CEO Review | `/plan-ceo-review` | Scope & strategy | 0 | — | não solicitado |
| Outside Review | same-model host | Independent 2nd opinion | 0 | indisponível | sessão já roda no Codex; sem substituição fingida |
| Eng Review | `/plan-eng-review` | Architecture & tests (required) | 1 | CLEAR | 4 achados resolvidos, 0 lacunas abertas |
| Design Review | `/plan-design-review` | UI/UX gaps | 1 | CLEAR | 7/10 -> 9/10, 6 decisões especificadas |
| DX Review | `/plan-devex-review` | Developer experience gaps | 0 | — | não aplicável |

**OUTSIDE COVERAGE:** indisponível nesta sessão; a revisão nativa cobriu arquitetura, falhas e testes.
**VERDICT:** ENG + DESIGN CLEARED; pronto para implementar.
NO UNRESOLVED DECISIONS

