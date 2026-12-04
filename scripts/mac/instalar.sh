#!/bin/bash
# Instala ou coloca o InHouse na versão mais nova, num lugar fixo, e abre.
#
# Uso (colar no Terminal do Mac):
#   bash -c "$(curl -fsSL https://raw.githubusercontent.com/marlonwlv/inhouse/main/scripts/mac/instalar.sh)"
#
# O que faz, sempre igual, não importa como o InHouse foi instalado antes:
#   1. fecha qualquer InHouse aberto (o que estiver na porta 4400), inclusive
#      um antigo de outra pasta que seguiria respondendo no lugar do novo;
#   2. baixa a versão mais nova com git em ~/inhouse-app (pasta fixa; a
#      instalação por ZIP não se atualiza sozinha e não mostra a versão);
#   3. cria na Mesa o atalho "InHouse.command", que sempre abre ESSA pasta;
#   4. abre o InHouse (instala o que faltar) e mostra a versão.
#
# Os apps e as tarefas não ficam na pasta do InHouse (ficam em ~/Inhouse e
# ~/.inhouse), então nada se perde. Rodar de novo é seguro.
set -u

REPO="${INHOUSE_REPO:-https://github.com/marlonwlv/inhouse.git}"
BRANCH="${INHOUSE_BRANCH:-main}"
# Não use ~/inhouse: no Mac é a mesma pasta de ~/Inhouse (onde ficam os apps).
DEST="${INHOUSE_APP_DIR:-$HOME/inhouse-app}"
PORT="${INHOUSE_PORT:-4400}"
ATALHO="${INHOUSE_ATALHO:-$HOME/Desktop/InHouse.command}"

falha() {
  echo ""
  echo "✗ $1"
  echo "Tire um print desta janela e mande para quem cuida do InHouse."
  exit 1
}

echo ""
echo "== InHouse: colocando na versão mais nova =="

# 1. Fecha o InHouse que estiver aberto (de qualquer pasta).
pids="$(lsof -nP -t -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | sort -u)"
if [ -n "$pids" ]; then
  echo "• Fechando o InHouse que estava aberto…"
  # shellcheck disable=SC2086
  kill $pids 2>/dev/null
  for _ in $(seq 1 20); do
    lsof -nP -t -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1 || break
    sleep 0.5
  done
  pids="$(lsof -nP -t -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | sort -u)"
  # shellcheck disable=SC2086
  [ -n "$pids" ] && kill -9 $pids 2>/dev/null
  sleep 0.5
  lsof -nP -t -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1 && falha "Não deu para fechar o InHouse que estava aberto (porta $PORT)."
fi

# 2. Baixa/atualiza a versão certa numa pasta fixa.
git --version >/dev/null 2>&1 || falha "Falta o Git. Abra o InHouse pelo setup.command uma vez (ele instala) e rode este comando de novo."
if [ -d "$DEST/.git" ]; then
  echo "• Atualizando $DEST…"
  git -C "$DEST" remote set-url origin "$REPO" || falha "Não deu para configurar a pasta $DEST."
  git -C "$DEST" fetch --quiet origin "$BRANCH" || falha "Não deu para baixar a versão nova. Confira a internet e rode de novo."
  # Pasta só do InHouse: alinha os arquivos dele com a versão nova (o que for
  # seu não mora aqui; arquivos novos não versionados ficam como estão).
  git -C "$DEST" checkout --quiet -B "$BRANCH" "origin/$BRANCH" --force || falha "Não deu para trocar para a versão nova."
elif [ -e "$DEST" ]; then
  falha "Já existe uma pasta $DEST que não é do InHouse. Renomeie ou apague essa pasta e rode de novo."
else
  echo "• Baixando o InHouse em $DEST…"
  git clone --quiet --branch "$BRANCH" "$REPO" "$DEST" || falha "Não deu para baixar o InHouse. Confira a internet e rode de novo."
fi
chmod +x "$DEST/inhouse.command" "$DEST/setup.command" 2>/dev/null
VERSAO="$(git -C "$DEST" rev-parse --short=7 HEAD)"

# 3. Atalho na Mesa que sempre abre esta pasta (e não uma antiga).
if [ -d "$(dirname "$ATALHO")" ]; then
  printf '#!/bin/bash\n# Abre o InHouse instalado em %s.\nexec /bin/bash "%s/inhouse.command"\n' "$DEST" "$DEST" > "$ATALHO" && chmod +x "$ATALHO"
fi

echo ""
echo "✓ InHouse na versão $VERSAO, na pasta $DEST."
echo "  Em Configurações (fim da página) deve aparecer: Versão do InHouse em uso: $VERSAO"
[ -f "$ATALHO" ] && echo "  Das próximas vezes, abra pelo atalho InHouse na Mesa."
echo ""

# 4. Abre (o inhouse.command instala o que faltar e abre o navegador).
[ "${INHOUSE_NAO_ABRIR:-}" = "1" ] && exit 0
exec /bin/bash "$DEST/inhouse.command"
