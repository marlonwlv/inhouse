# Planos do Inhouse

Todos os planos (roadmaps, propostas de feature, design docs, decisões) vivem **aqui, versionados no git** — não em `~/.claude/plans` (que é rascunho efêmero e não sobrevive a outras sessões ou máquinas). A regra completa está no `CLAUDE.md` da raiz.

## Organização

Planos ficam em subpastas por **categoria**. Crie novas categorias quando fizer sentido.

- `release/` — planos para entregar/versionar/handoff de uma versão.
- `features/` — planos de uma funcionalidade específica.
- `design/` — design / redesign / design system.
- `architecture/` — decisões estruturais.

Nome do arquivo: **kebab-case descritivo** (ex.: `primeira-versao-product-designer.md`).
Cada plano abre com um cabeçalho: **título · categoria · data (YYYY-MM-DD) · status** (`Proposto` | `Em andamento` | `Concluído` | `Arquivado`).

## Índice

### release
- [Primeira versão para o Product Designer testar](release/primeira-versao-product-designer.md) — handoff da v1 testável (Mac, seu-monorepo real). **Status: Concluído** (2026-08-06).

### features
- [Eval de Experiência](features/eval-de-experiencia.md) — captura/lembra/ranqueia atritos sozinho (métricas + Claude-juiz + aprendizados). **Status: Concluído** (2026-08-06).
- [Próximas melhorias](features/proximas-melhorias.md) — aviso de versão nova, setup guiado do repo, arquivar tarefas e esteira de plano em fases (Plano→aprovação→Detalhamento→Protótipo). **Status: Concluído** (2026-08-06).
- [Preview confiável](features/preview-confiavel.md) — o agente prepara e exercita o preview no fim das Verificações; o usuário só vê preview funcionando no "Seu teste" (health-check por rota + receita com setup/healthPaths). **Status: Concluído (Fase 1)** (2026-08-06).
- [Preview — Transparência + Controle](features/preview-transparencia-controle.md) — quando o preview falha, a UI mostra o erro técnico real (status HTTP + rota + trecho do corpo) e os logs do dev server; botão "Reiniciar preview". Fase 2 absorvida por [Preview 10x](features/preview-10x-agente-pilota.md). **Status: Concluído (Fundação)** (2026-08-10).
- [Inhouse instalável no Mac — app de menu bar](features/app-mac-menu-bar.md) — DMG com launcher ObjC + servidor tsc + runtime Node embutido (npm incluso); reusa um Inhouse já aberto; `npm run build:mac`; DMGs publicados no Release v0.1.0. **Status: Concluído** (2026-08-13).
- [Porteira viva — conversar sem sair da etapa](features/porteira-viva-conversa.md) — mensagem numa porteira/falha abre conversa neutra; a esteira transiciona AO VIVO quando o agente usa a primeira ferramenta de trabalho (o gate de permissões como sensor de intenção); na aprovação, o plano revisa via ExitPlanMode sem replano. **Status: Em andamento** (2026-08-13).
- [Preview 10x — o agente enxerga e pilota o preview](features/preview-10x-agente-pilota.md) — ferramentas MCP in-process (status/logs/reiniciar/reportar rota) + estado do preview nos prompts; crash visível com conserto automático (cap 2); verificação leve mantém o preview vivo no conserto; UI simples com view avançada. **Status: Em andamento** (2026-08-13).
- [Debug Suite da Esteira](features/debug-suite-workflow.md) — modelo fake atrás de `INHOUSE_FAKE_MODEL` + catálogo de cenários + runner headless (`npm run debug`) + painel na UI (`npm run dev:fake`), para testar as jornadas de ponta a ponta sem gastar LLM. **Status: Concluído** (2026-08-06).
- [Melhorias de usabilidade: relatório, caixa de texto, pausar, anexos e artefatos](features/melhorias-usabilidade-relatorio-anexos.md) — fix do "Gerar análise"; caixa de tarefa multilinha (Shift+Enter); botão Pausar; anexar arquivos (imagem/pdf) ao prompt; barra de artefatos (espec/plano/protótipo/docs) sempre acessível. **Status: Em andamento** (2026-08-07).
- [Workflows configuráveis + Modo Livre](features/workflows-e-modo-livre.md) — tarefa sem esteira (Modo Livre: o usuário conduz o Claude e escolhe as skills no prompt) + tela Configurações→Workflows (AI-first com conversa iterativa + drawer de edição manual, skills de lista fixa, porteiras ligáveis/desligáveis). **Status: Concluído (Modo Livre + Workflows incr. 1–3)** (2026-08-09).
- [Arquivar / Excluir projetos](features/arquivar-excluir-projetos.md) — seção "Meus projetos" ganha arquivar (suave, reversível) e excluir (com guardrails escalonados: nunca apaga a pasta de um projeto "aberto no lugar"; digitar o nome quando a perda é irreversível). **Status: Concluído** (2026-08-09).
- [Indicador de pensamento no chat](features/indicador-pensamento-chat.md) — "Pensando…" com brilho no fim do transcript enquanto o Claude trabalha em silêncio; o verbo segue os eventos reais ("Fazendo a mudança…", "Rodando as verificações…") e ganha cronômetro após 45s na mesma atividade; protótipo com 5 opções em `mockups/indicador-pensamento/`. **Status: Concluído** (2026-08-14).
- [InHouse no Windows](features/suporte-windows.md) — roda no Windows sem quebrar o Mac: módulo `server/platform.ts` (claude.exe/claude.cmd, `.cmd` via `cmd.exe` sem shell, `taskkill /T`, Git Bash nas receitas, longpaths, rename com retry), `setup.cmd`/`inhouse.cmd`, CI em Windows/macOS/Linux com smoke e guia `docs/WINDOWS.md`. **Status: Em andamento** (2026-10-19, [PR #12](https://github.com/marlonwlv/inhouse/pull/12)).
- [Setup automático do InHouse (Mac e Windows)](features/setup-automatico.md) — bootstrap nativo (`setup.*`/`inhouse.*`) instala Node 24 portátil sem admin; `server/setup/` detecta/instala Git, Claude Code e gh; tela `#/preparar` com jornada, checklist, progresso por SSE, login do Claude e identidade do git; modo demo; CI com instalação real em Windows e macOS. **Status: Em andamento** (2026-10-19, [issue #13](https://github.com/marlonwlv/inhouse/issues/13); PR aberto, falta validar em Mac/Windows de verdade).
- [Estabilidade: espaço, sobrecarga e modelo/effort](features/estabilidade-espaco-sobrecarga-modelo.md) — numeração de espaço monotônica (fim da worktree destruída no reuso); isolar dev + limitador global de concorrência + restart sem órfãos (fim do EAGAIN/ETXTBSY sob carga); e chip de modelo(s)+effort na tarefa. **Status: Em andamento** (2026-08-09).

### bugs
- [Claude incompatível no Windows após atualização por ZIP](bugs/claude-windows-binario-incompativel.md) — o InHouse extraía do novo `claude.cmd` o `bin/claude.exe` global e o forçava num Agent SDK de outra versão; execução agora usa o binário nativo acoplado ao SDK, mantendo o CLI da pessoa só para status/login. **Status: Concluído** (2026-12-02).
- [Verificações falham só por estourar 5 min](bugs/verificacoes-estouram-5-minutos.md) — limite fixo de 5 min derrubava suítes grandes de monorepo e o Claude tentava "consertar" testes que passavam; agora 30 min por padrão, configurável (`verificacoes.timeoutMinutos`), estouro marcado como tempo (sem auto-conserto) e corte derruba a árvore de processos. **Status: Concluído** (2026-11-23).
- [Publicar trava com pasta principal suja](bugs/publicar-trava-pasta-principal-suja.md) — a preparação deixava lockfile/.env soltos na pasta principal e o publish (app sem GitHub) recusava para sempre; agora .env/gerados ficam ignorados localmente e o resto é guardado num commit antes do merge. **Status: Concluído** (2026-11-23).

- [Botão "Atualizar" trava com alterações locais](bugs/atualizar-trava-com-alteracoes-locais.md) — no Mac `~/inhouse` (clone) e `~/Inhouse` (projetos) são a mesma pasta e o atualizador recusava; agora arquivos novos não bloqueiam nem são tocados, versionados alterados vão para um stash nomeado (restaurado se o pull falhar) e as mensagens não têm jargão. **Status: Concluído** (2026-12-04).
- [Verificação trava com teste instável](bugs/verificacao-trava-teste-instavel.md) — suíte com mocks compartilhados (Next.js/vitest) falhava em arquivos alheios a cada rodada e a tarefa ficava presa; agora os arquivos que falharam são reexecutados sozinhos e, se oscilam (ou já falhavam antes e não foram mexidos), o gate passa com ressalva. **Status: Concluído** (2026-12-04).
- [Falha de testes que já existe na versão principal](bugs/aceitar-falha-que-ja-existe-na-principal.md) — erro de setup/parte compartilhada da suíte não era reconhecido pela reconferência e a pessoa não tinha como aceitar; agora a suíte inteira é comparada com a principal (libera com ⚠ quando é a mesma falha) e, na dúvida, o quadro vermelho oferece "Seguir mesmo assim". **Status: Concluído** (2026-12-04).
- [Testes instáveis sem o botão "Seguir mesmo assim"](bugs/testes-instaveis-sem-botao-seguir.md) — com testes instáveis a principal falhava em outros arquivos e a comparação exigia o mesmo conjunto, então a tarefa parava sem saída; agora, se nenhum teste que falha foi mexido pela tarefa, o quadro vermelho oferece "Seguir mesmo assim" (nunca libera sozinho). **Status: Concluído** (2026-12-04).
- ["Atualizar" sem reabrir seguia rodando a versão antiga](bugs/atualizar-sem-reabrir-roda-versao-antiga.md) — o servidor em uso seguia com o código antigo e a pílula sumia; agora o InHouse reabre sozinho depois de atualizar, a pílula mostra "Versão nova baixada · Reabrir" enquanto falta reabrir e a versão em uso aparece em Configurações. **Status: Concluído** (2026-12-04).
- [Reconferência de testes não funcionava em monorepo pnpm](bugs/reconferencia-testes-pnpm-monorepo.md) — o prefixo `apps/web test:` do `pnpm -r` escondia os arquivos que falharam e a reconferência caía no fallback; agora o prefixo do pnpm é reconhecido. **Status: Concluído** (2026-12-04).
- [Instalação por ZIP presa na versão antiga](bugs/instalacao-zip-presa-na-versao-antiga.md) — ZIP não tem .git, então não atualiza nem mostra a versão; `scripts/mac/instalar.sh` (um comando no Terminal) fecha o InHouse antigo, instala por git numa pasta fixa, cria atalho na Mesa e abre. **Status: Concluído** (2026-12-04).
- [Testes instáveis sob carga sem "Seguir mesmo assim"](bugs/testes-instaveis-sob-carga-sem-botao.md) — com a suíte oscilando (arquivos diferentes a cada rodada, também na principal) a comparação nunca oferecia o botão e o Claude desistia; agora a pessoa decide, e as verificações dos espaços entram numa fila global. **Status: Concluído** (2026-12-04).

### design
- [Redesign visual](design/redesign-visual.md) — moderno light & clean → accent monocromático → audit impeccable (UI v0.4.2). **Status: Concluído** (2026-08-06).
- [Polimento de UI (detalhes)](design/polimento-ui-detalhes.md) — chevron colado, losango cortado, etapas encavaladas + porteira-que-falha (bug de cor) + emojis; diagnóstico → design review (7 dim + voz independente) → implementação. **Status: Concluído** (2026-08-06).
