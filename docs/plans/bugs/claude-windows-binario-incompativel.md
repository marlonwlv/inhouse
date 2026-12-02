# Claude incompatível no Windows após atualização por ZIP

- **Categoria:** bugs
- **Data:** 2026-12-02
- **Status:** Concluído

## Relato e impacto

Depois de atualizar o InHouse por ZIP no Windows, Daniel Almeida continuou com a tarefa original preservada,
mas ela não conseguia iniciar o Claude. `claude.cmd --version` respondia `2.1.334`; o InHouse, porém, tentava
executar diretamente:

`C:\Users\User\AppData\Local\nod\node\node_modules\@anthropic-ai\claude-code\bin\claude.exe`

O Agent SDK informava que o binário nativo existia, mas era incompatível/não podia ser iniciado.

## Spec (`/spec`)

### Resultado esperado

- O InHouse continua conferindo a instalação e a versão do Claude Code da pessoa.
- Uma tarefa usa o executável nativo que vem acoplado à mesma versão do Agent SDK, sem extrair e forçar o
  alvo interno de um `claude.cmd` global.
- Atualizar o Claude Code global não pode, sozinho, quebrar a execução de tarefas do InHouse.
- Sessões e tarefas existentes continuam retomáveis; nenhum estado é migrado ou apagado.

### Critérios de aceite

1. `runPhase()` não define `pathToClaudeCodeExecutable` com o caminho encontrado no PATH da máquina.
2. `runPhase()` ainda recusa iniciar quando o Claude Code da pessoa não está instalado.
3. `claudeStatus()` continua executando `--version` no Claude encontrado e mostrando a versão real da máquina.
4. O Agent SDK fica travado em uma versão explícita, junto do lockfile e dos pacotes nativos opcionais da mesma
   versão para Windows x64/arm64, macOS e Linux.
5. Teste de regressão prova que um caminho global como `...@anthropic-ai\claude-code\bin\claude.exe` nunca é
   repassado ao SDK.
6. Typecheck, testes focados, suíte completa e smoke permanecem verdes.

## Investigação (`/investigate`)

### Evidência reproduzida

O pacote oficial `@anthropic-ai/claude-code@2.1.334` mudou o campo `bin` para
`"claude": "bin/claude.exe"`. O `postinstall` substitui esse arquivo pelo executável do pacote opcional da
plataforma. O shim `claude.cmd` do npm aponta para esse caminho interno.

`server/platform.ts:alvoDoShimCmd()` aceita `.exe`, extrai exatamente esse alvo do shim e
`resolverClaude()` o devolve. Em seguida, `server/claude/runner.ts:runPhase()` sempre grava o valor em
`Options.pathToClaudeCodeExecutable`. Assim, o InHouse ignora o executável acoplado ao Agent SDK e força um
binário de outro pacote e de outra cadência de versão.

No lockfile anterior, `@anthropic-ai/claude-agent-sdk@0.3.222` declarava `claudeCodeVersion: 2.1.222`, enquanto
o caminho forçado pelo InHouse era do Claude Code `2.1.334`. A mensagem observada vem da própria tentativa de
spawn do SDK sobre esse override, antes de a tarefa começar; por isso a tarefa original ficou preservada.

### Causa raiz

O mesmo caminho tinha duas responsabilidades incompatíveis: detectar o CLI instalado para status/login e
escolher o runtime interno do Agent SDK. A resolução criada para o formato npm antigo (`cli.js`) passou a
atravessar o novo shim nativo (`bin/claude.exe`) e rompeu o versionamento conjunto que o SDK oferece.

## Revisão de engenharia (`/plan-eng-review`)

### Decisão

Separar as responsabilidades sem criar launcher ou lógica de quoting nova:

- `claudePath()` permanece como fonte para detecção, `--version` e login.
- `runPhase()` usa a resolução padrão do Agent SDK, que escolhe o pacote nativo opcional da mesma versão do SDK.
- Fixar o Agent SDK em versão explícita para impedir que `package.json` e `package-lock.json` descrevam runtimes
  diferentes em reinstalações futuras.

Essa opção é mais robusta que ensinar o parser sobre cada novo formato de shim: `.cmd`, `.js`, `.cjs` e `.exe`
continuam sendo detalhes do CLI global, não do protocolo usado pela aplicação.

### Fluxo depois da correção

```text
CLI global da pessoa ── claudePath() ──> status / versão / login

InHouse runPhase() ──> Agent SDK ──> binário nativo da mesma versão do SDK
       │                                   │
       └──────── ambiente sem API key ─────┴── usa o login local da pessoa
```

### Riscos e guardas

- **CLI global ausente:** preserva a guarda atual antes de chamar o SDK.
- **Pacote nativo opcional ausente:** a instalação do InHouse falha de forma explícita; o lockfile mantém os
  pacotes de todas as plataformas e o npm instala o correspondente.
- **Retomada:** `resume` e o estado da tarefa não mudam; só a origem do executável usado pelo SDK.
- **Mac/Linux:** a mesma separação remove o override também nesses sistemas, evitando divergência futura.

## Testes planejados

- Unitário em `test/runner.test.ts`: captura as opções do SDK e exige ausência de
  `pathToClaudeCodeExecutable`, mesmo com `claudePath()` mockado para o caminho interno reportado.
- Unitários existentes de `resolverClaude()`/`claudeStatus()` continuam cobrindo detecção e versão.
- `npm run typecheck`, teste focado de runner/platform, `npm test` e `npm run smoke`.

## Rollback

Reverter a remoção do override e a atualização do SDK. Não há migração de dados nem alteração da tarefa salva.

## Resultado

- `runPhase()` deixou de passar o caminho do CLI global em `pathToClaudeCodeExecutable`.
- Agent SDK fixado em `0.3.334`, que acopla Claude Code `2.1.334` e os pacotes nativos Windows x64/arm64
  da mesma versão.
- O CLI global continua sendo detectado e executado por `claudeStatus()` e pelo fluxo de login.
- Regressão automatizada com o caminho exato reportado por Daniel.
- Documentação de arquitetura, README e guia Windows atualizados.

### Verificações

- `npm run typecheck`: passou.
- `npx vitest run test/runner.test.ts test/platform.test.ts`: 40 passaram.
- `npm test`: 394 passaram, 1 ignorado; 33 arquivos passaram.
- `npm run smoke`: jornada completa passou e encerrou o servidor com a porta livre.
- QA final de `test/runner.test.ts`: 12 passaram.
