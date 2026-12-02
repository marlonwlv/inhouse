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
- [Atualização nativa para instalações por ZIP](features/atualizacao-nativa-zip.md) — detecta releases, baixa e troca o app com preservação de dados, reinício e rollback no Windows e macOS, reaproveitando o updater git do PR #20. **Status: Em andamento** (2026-12-02, [PR #21](https://github.com/marlonwlv/inhouse/pull/21)).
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
- [Atualizar sozinho — aviso visível + reinício automático](features/atualizar-sozinho.md) — faixa grande "Atualizar agora" no topo, checagem ao abrir e a cada 1h; supervisor no `npm start` reinicia o servidor (código 75), instala dependências com o servidor parado e volta à versão anterior se algo falhar; página recarrega sozinha com "Pronto!". **Status: Em andamento** (2026-11-30).
- [Estabilidade: espaço, sobrecarga e modelo/effort](features/estabilidade-espaco-sobrecarga-modelo.md) — numeração de espaço monotônica (fim da worktree destruída no reuso); isolar dev + limitador global de concorrência + restart sem órfãos (fim do EAGAIN/ETXTBSY sob carga); e chip de modelo(s)+effort na tarefa. **Status: Em andamento** (2026-08-09).

### bugs
- [Verificações falham só por estourar 5 min](bugs/verificacoes-estouram-5-minutos.md) — limite fixo de 5 min derrubava suítes grandes de monorepo e o Claude tentava "consertar" testes que passavam; agora 30 min por padrão, configurável (`verificacoes.timeoutMinutos`), estouro marcado como tempo (sem auto-conserto) e corte derruba a árvore de processos. **Status: Concluído** (2026-11-23).
- [Publicar trava com pasta principal suja](bugs/publicar-trava-pasta-principal-suja.md) — a preparação deixava lockfile/.env soltos na pasta principal e o publish (app sem GitHub) recusava para sempre; agora .env/gerados ficam ignorados localmente e o resto é guardado num commit antes do merge. **Status: Concluído** (2026-11-23).

### design
- [Redesign visual](design/redesign-visual.md) — moderno light & clean → accent monocromático → audit impeccable (UI v0.4.2). **Status: Concluído** (2026-08-06).
- [Polimento de UI (detalhes)](design/polimento-ui-detalhes.md) — chevron colado, losango cortado, etapas encavaladas + porteira-que-falha (bug de cor) + emojis; diagnóstico → design review (7 dim + voz independente) → implementação. **Status: Concluído** (2026-08-06).
