#!/bin/bash
set -e

# Builds each release in its own folder while the live site keeps serving,
# then switches over in a few seconds (stop, back up the DB, migrate, point
# public_html at the new release, start). The previous release stays on
# disk for an instant rollback (task #339).
#
#   /home/tasksapp/incoming/       new revision, copied in by CodeDeploy
#   /home/tasksapp/releases/<ts>/  one folder per release (newest 2 kept)
#   /home/tasksapp/public_html     symlink to the live release
#
# APP_DIR only exists so this exact script can be dry-run in a sandbox.
APP_DIR="${APP_DIR:-/home/tasksapp}"
INCOMING="$APP_DIR/incoming"
RELEASES="$APP_DIR/releases"
LIVE="$APP_DIR/public_html"
NEW="$RELEASES/$(date -u +%Y%m%d%H%M%S)"
DB_FILE="$APP_DIR/data/tasks.db"

# ----------------------------
# Load NVM and Node for the tasksapp user
# ----------------------------
export NVM_DIR="$APP_DIR/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh"
nvm use 24 || nvm install 24
export PATH="$(dirname $(which node)):$PATH"

# pm2 is a global package, installed per Node version -- a Node version
# this box hasn't run before won't have it yet.
command -v pm2 >/dev/null 2>&1 || npm install -g pm2

echo "Node version: $(node -v)"
echo "NPM version: $(npm -v)"
echo "PM2 version: $(pm2 -v)"

# ----------------------------
# Box-specific secrets (JWT_SECRET, DATABASE_URL, AWS creds,
# S3_ATTACHMENTS_BUCKET, SES_FROM_EMAIL) -- never tracked in git. Lives
# only at /home/tasksapp/deploy-env.sh, created once by hand on this box.
# ----------------------------
[ -f "$APP_DIR/deploy-env.sh" ] && . "$APP_DIR/deploy-env.sh"

# ----------------------------
# Build the new release beside the live one. Nothing here touches the
# running site, so a failed install or build leaves it serving as before.
# ----------------------------
mkdir -p "$RELEASES" "$APP_DIR/data"
# A failed deploy removes its own unfinished release, so it can never take
# the place of the last good one (the rollback copy) when old ones are pruned.
trap 'rm -rf -- "$NEW"' ERR
cp -a "$INCOMING" "$NEW"
cd "$NEW"
echo "Building release $NEW"

# npm ci, not npm install: installs exactly what package-lock.json
# specifies -- also load-bearing because better-sqlite3 and the Prisma query
# engine are native binaries that must be built for *this* box's exact
# Node/OS/arch, not copied from the CI container that built the zip.
npm ci
npm audit signatures
npx prisma generate

# Build here, not on CI: Next.js's file tracing snapshots the installed
# native binaries into .next/ -- built anywhere else, they fail at runtime
# with "invalid ELF header" the moment a route touches the database.
npm run build

# ----------------------------
# Switch over -- the only downtime. Stop the app so the DB copy can't catch
# a half-written page, back it up (10 most recent kept), apply migrations,
# then point public_html at the new release and start it.
# ----------------------------
pm2 stop tasks-bubld-com || true
# If the backup or a migration fails, bring the previous release back up.
trap 'echo "Deploy failed before the switch -- restarting the previous release"; pm2 start tasks-bubld-com || true; rm -rf -- "$NEW"' ERR

if [ -f "$DB_FILE" ]; then
  mkdir -p "$APP_DIR/data/backups"
  BACKUP="$APP_DIR/data/backups/tasks.db.$(date -u +%Y%m%d%H%M%S)"
  cp "$DB_FILE" "$BACKUP"
  echo "DB backed up to $BACKUP"
  ls -1t "$APP_DIR"/data/backups/tasks.db.* | tail -n +11 | xargs -r rm --
fi
npx prisma migrate deploy
trap - ERR

# First run only: public_html is still a real folder -- keep it as a release.
if [ -d "$LIVE" ] && [ ! -L "$LIVE" ]; then
  mv "$LIVE" "$RELEASES/previous-folder"
fi
ln -sfn "$NEW" "$LIVE.tmp"
mv -T "$LIVE.tmp" "$LIVE"
echo "public_html now points to $NEW"

pm2 delete tasks-bubld-com || true
# The pm2 daemon runs apps on the Node it was started with: restart it only
# when that differs from this build's Node (e.g. after a Node upgrade).
DAEMON_PID="$(cat "$APP_DIR/.pm2/pm2.pid" 2>/dev/null || true)"
if [ -n "$DAEMON_PID" ] && [ "$(readlink -f "/proc/$DAEMON_PID/exe" 2>/dev/null)" != "$(readlink -f "$(command -v node)")" ]; then
  pm2 kill || true
fi
pm2 start "$LIVE/ecosystem.config.js" --update-env
pm2 save

# ----------------------------
# Keep the newest 2 releases (live + one rollback); never the live one.
# ----------------------------
CURRENT="$(readlink -f "$LIVE")"
ls -1dt "$RELEASES"/*/ | tail -n +3 | while read -r old; do
  [ "$(readlink -f "$old")" = "$CURRENT" ] || rm -rf -- "$old"
done

echo "Deployment complete!"
