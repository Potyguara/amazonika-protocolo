#!/bin/bash
# Deploy do perfil Secretária no SIS (produção, /var/www/sis-amazonika).
# Uso na VPS:
#   cd /var/www/sis-amazonika && git fetch origin claude/project-thread-84d44r \
#     && bash <(git show FETCH_HEAD:scripts/deploy-secretaria.sh)
#   Commit fixo: COMMIT=<hash> EXPECTED_HEAD=<no ar> BRANCH=<branch> bash <(...)
# Para publicar um commit fixo (e não a ponta da branch), informe
#   COMMIT=<hash>  (o commit precisa estar na BRANCH).
# Faz backup do banco, .env e código em /root/sis-backups/<data>, atualiza,
# aplica a migration, gera os builds e reinicia a API. Restaura se falhar.
set -euo pipefail

APP=/var/www/sis-amazonika
BRANCH=${BRANCH:-claude/project-thread-84d44r}
# Versão que deve estar no ar antes de atualizar (deploy anterior).
EXPECTED_HEAD=${EXPECTED_HEAD:-b7c6de8}
# Commit fixo a publicar. Vazio = ponta da BRANCH.
COMMIT=${COMMIT:-}
TS=$(date +%Y%m%d-%H%M%S)
B=/root/sis-backups/$TS

cd "$APP"
CURRENT_HEAD=$(git rev-parse HEAD)
EXPECTED_HEAD=$(git rev-parse "$EXPECTED_HEAD")

if [ "$CURRENT_HEAD" != "$EXPECTED_HEAD" ]; then
  echo "PAROU: HEAD inesperado ($CURRENT_HEAD). Nada foi alterado."
  exit 1
fi

if [ -n "$(git status --porcelain)" ]; then
  echo "PAROU: há alterações locais no servidor. Nada foi alterado."
  git status --short
  exit 1
fi

git fetch -q origin "$BRANCH"
BRANCH_TIP=$(git rev-parse FETCH_HEAD)

if [ -n "$COMMIT" ]; then
  if ! TARGET=$(git rev-parse -q --verify "$COMMIT^{commit}"); then
    echo "PAROU: commit $COMMIT não encontrado. Nada foi alterado."
    exit 1
  fi
  if ! git merge-base --is-ancestor "$TARGET" "$BRANCH_TIP"; then
    echo "PAROU: commit $COMMIT não pertence à branch $BRANCH. Nada foi alterado."
    exit 1
  fi
  if [ "$TARGET" != "$BRANCH_TIP" ]; then
    echo "Publicando o commit fixo $(git log --oneline -1 "$TARGET")"
    echo "(a ponta da branch, $(git log --oneline -1 "$BRANCH_TIP"), NÃO será publicada)"
  fi
else
  TARGET=$BRANCH_TIP
  echo "Sem COMMIT: publicando a ponta da branch $(git log --oneline -1 "$TARGET")"
fi

echo "== 1. Backup em $B"
mkdir -p "$B"
sqlite3 backend/prisma/dev.db ".backup $B/dev.db"
[ "$(sqlite3 "$B/dev.db" 'PRAGMA integrity_check;')" = "ok" ] || { echo "PAROU: backup do banco com erro."; exit 1; }
cp backend/.env "$B/backend.env"
tar czf "$B/codigo.tgz" -C /var/www \
  --exclude='sis-amazonika/node_modules' \
  --exclude='sis-amazonika/backend/node_modules' \
  --exclude='sis-amazonika/backend/uploads' \
  --exclude='sis-amazonika/backend/private-storage' \
  sis-amazonika
COUNT_BEFORE=$(sqlite3 "$B/dev.db" 'select count(*) from FinancialTransaction;')
ls -lh "$B"

restore() {
  echo "!! ERRO: restaurando backup de $B"
  cd "$APP"
  git checkout -q -f "$EXPECTED_HEAD" || true
  tar xzf "$B/codigo.tgz" -C /var/www
  cp "$B/dev.db" "$APP/backend/prisma/dev.db"
  (cd backend && npx prisma generate >/dev/null 2>&1 || true)
  pm2 restart sis-amazonika-api
  echo "!! Restaurado. Produção voltou ao estado anterior."
}

echo "== 2. Atualizando código"
trap restore ERR
git checkout -q -f -B "$BRANCH" "$TARGET"
git log --oneline -1
[ "$(git rev-parse HEAD)" = "$TARGET" ] || { echo "PAROU: HEAD diferente do commit pedido."; false; }

echo "== 3. Dependências, migration e build do backend"
cd backend
if ! git diff --quiet "$EXPECTED_HEAD" HEAD -- package.json package-lock.json; then
  echo "Dependências do backend mudaram: npm install"
  npm install --no-audit --no-fund
fi
npx prisma migrate deploy
npx prisma generate
npx tsc -p .
test -f dist/src/modules/secretary/secretary.routes.js

echo "== 4. Build do frontend"
cd "$APP"
npm run build

echo "== 5. Reiniciando API"
pm2 restart sis-amazonika-api
sleep 5
curl -fsS 127.0.0.1:3333/health
echo
trap - ERR

echo "== 6. Conferência"
pm2 status sis-amazonika-api
echo "Sem token em /finance/summary (esperado 401): $(curl -s -o /dev/null -w '%{http_code}' 127.0.0.1:3333/finance/summary)"
echo "Site: $(curl -s -o /dev/null -w '%{http_code}' https://sis.amazonikaengenharia.com.br/)"
COUNT_AFTER=$(sqlite3 backend/prisma/dev.db 'select count(*) from FinancialTransaction;')
echo "Lançamentos antes/depois: $COUNT_BEFORE / $COUNT_AFTER"
echo "PRONTO. Backup em $B"
