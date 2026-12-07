#!/bin/bash
set -e

# ----------------------------
# Load NVM and Node for the tasksapp user
# ----------------------------
export NVM_DIR="/home/tasksapp/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh"
nvm use 24 || nvm install 24
export PATH="$(dirname $(which node)):$PATH"

# pm2 is a global package, installed per Node version -- a Node version
# this box hasn't run before won't have it yet.
command -v pm2 >/dev/null 2>&1 || npm install -g pm2

echo "Node version: $(node -v)"
echo "NPM version: $(npm -v)"
echo "PM2 version: $(pm2 -v)"

cd /home/tasksapp/public_html

# ----------------------------
# Box-specific secrets (JWT_SECRET, DATABASE_URL, AWS creds,
# S3_ATTACHMENTS_BUCKET, SES_FROM_EMAIL) -- never tracked in git. Lives
# only at /home/tasksapp/deploy-env.sh, created once by hand on this box.
# ----------------------------
[ -f /home/tasksapp/deploy-env.sh ] && . /home/tasksapp/deploy-env.sh

# ----------------------------
# Install dependencies. npm ci, not npm install: installs exactly what
# package-lock.json specifies -- this is also load-bearing here beyond the
# usual determinism reason, because better-sqlite3 and the Prisma query
# engine are native binaries that must be built for *this* box's exact
# Node/OS/arch, not just copied over from the CI container that built the
# zip.
# ----------------------------
echo "Installing npm dependencies (npm ci)..."
npm ci
npm audit signatures

# ----------------------------
# Regenerate the Prisma client against this box's native better-sqlite3
# build, then apply any pending migrations to the persistent database.
# DATABASE_URL (from deploy-env.sh) points at /home/tasksapp/data/tasks.db
# -- a path outside public_html, so it's never touched by ownership.sh's
# rm -rf and survives every redeploy.
# ----------------------------
mkdir -p /home/tasksapp/data
npx prisma generate

# ----------------------------
# Snapshot the database before applying migrations. Migrations run on the
# box against real data and some transform it -- a timestamped copy here
# is the fast rollback path if one goes wrong. Keeps the 10 most recent.
# ----------------------------
DB_FILE="/home/tasksapp/data/tasks.db"
if [ -f "$DB_FILE" ]; then
  mkdir -p /home/tasksapp/data/backups
  BACKUP="/home/tasksapp/data/backups/tasks.db.$(date -u +%Y%m%d%H%M%S)"
  # Stop the app first so the copy can't catch a half-written page, then
  # copy, then leave it stopped -- it's restarted after the build below.
  pm2 stop tasks-bubld-com || true
  cp "$DB_FILE" "$BACKUP"
  echo "DB backed up to $BACKUP"
  ls -1t /home/tasksapp/data/backups/tasks.db.* | tail -n +11 | xargs -r rm --
fi

npx prisma migrate deploy

# ----------------------------
# Build here, not on the CI/dev machine that produced the zip. Next.js's
# build-time file tracing snapshots the *currently installed* native
# node_modules binaries (better-sqlite3, the Prisma query engine) into
# .next/ -- building anywhere other than the exact deploy target embeds a
# binary for the wrong OS/arch, which then fails at runtime with
# "invalid ELF header" the moment a route touches the database.
# ----------------------------
npm run build

# ----------------------------
# Start PM2 process (scoped to this app's own name -- the tasksapp user
# runs nothing else, but naming it explicitly keeps intent clear and
# avoids ever accidentally affecting another app's PM2 daemon).
# ----------------------------
pm2 stop tasks-bubld-com || true
pm2 delete tasks-bubld-com || true
# The pm2 daemon runs apps on the Node it was started with, so restart it
# to run the app on this build's Node. Safe: this user's daemon runs only
# this app, which is already stopped.
pm2 kill || true
pm2 start ecosystem.config.js --update-env
pm2 save

echo "Deployment complete!"
