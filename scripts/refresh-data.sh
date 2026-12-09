#!/usr/bin/env bash
# Rebuilds the data set after a MongoDB update and switches the service to it.
# The data set holds every letter, offen and intern: logged-in visitors search
# all of them, guests the offen ones (server/scope.js). The mongorestore
# itself happens before, separately; the build only reads MongoDB.
#
#   scripts/refresh-data.sh                    build, check, test, switch, restart
#   scripts/refresh-data.sh --no-activate      build, check and test only
#   scripts/refresh-data.sh --activate <name>  switch to an existing release
#                                              (rollback, or one built elsewhere)
#
# Layout under DATA_ROOT (the server runs with DATA_DIR=$DATA_ROOT/current):
#   releases/<UTC timestamp>/   one complete data dir per refresh
#   current -> releases/...     relative symlink, replaced atomically
#
# Steps of a build: 1 corpus from MongoDB, all letters · 2 letter vectors and
# 3 passage vectors, reusing every unchanged one from REUSE_FROM · 4 carry
# over classify caches (per scope), regest findings, place names · 5 top-ups
# for what is new (Netways batch calls) · 6 check against MongoDB: every
# letter's visibility matches, and the guest scope holds no intern letter
# and no reference to one · 7 fresh gold sets and the retrieval eval on a
# test server (hard assertions must pass) · 8 switch `current`, restart,
# wait for /api/health to report the release, roll back if it does not come
# up, prune old releases.
#
# Environment (the node steps also read keys from .env):
#   DATA_ROOT      required
#   MONGO_URI      MongoDB with the restored `letters` database (default local)
#   REUSE_FROM     data dir to reuse vectors and caches from (default
#                  $DATA_ROOT/current; on the first run e.g. the dev data/ dir)
#   RESTART_CMD    restarts the server, e.g. "npx pm2 restart thbw-chat"; unset:
#                  the script stops after switching and asks for the restart
#   HEALTH_URL     default http://127.0.0.1:5055/api/health
#   TOP_UP=0       skip step 5 (it reads every new regest once per cached
#                  criterion and scope; the first full build after the
#                  public-only one reads the ~1,500 intern regests per criterion)
#   KEEP_RELEASES  releases kept besides the active one (default 3)
#   SMOKE_PORT     port of the step-7 test server (default 5099)
# Builds use Netways unless EMBED_PROVIDER / LLM_BATCH_PROVIDER say otherwise.

set -euo pipefail
cd "$(dirname "$0")/.."

: "${DATA_ROOT:?set DATA_ROOT, e.g. /srv/thbw-chat/data}"
HEALTH_URL=${HEALTH_URL:-http://127.0.0.1:5055/api/health}
KEEP_RELEASES=${KEEP_RELEASES:-3}
SMOKE_PORT=${SMOKE_PORT:-5099}
export EMBED_PROVIDER=${EMBED_PROVIDER:-netways}
export LLM_BATCH_PROVIDER=${LLM_BATCH_PROVIDER:-netways}
unset PUBLIC_ONLY

step() { printf '\n== %s\n' "$*"; }
# GET a URL and print the body (node instead of curl: the slim image has no curl).
http_get() { node -e 'fetch(process.argv[1], { signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.text() : process.exit(1))).then((t) => process.stdout.write(t), () => process.exit(1))' "$1"; }
active() { [ -L "$DATA_ROOT/current" ] && basename "$(readlink "$DATA_ROOT/current")" || true; }

# Points `current` at releases/$1 with one rename, so the server never sees a
# half-switched data dir.
switch_to() {
  [ -d "$DATA_ROOT/releases/$1" ] || { echo "no release $1 in $DATA_ROOT/releases" >&2; exit 1; }
  ln -sfn "releases/$1" "$DATA_ROOT/current.next"
  node -e 'require("fs").renameSync(process.argv[1], process.argv[2])' "$DATA_ROOT/current.next" "$DATA_ROOT/current"
  echo "current -> releases/$1"
}

wait_healthy() { # $1 = expected release
  for _ in $(seq 1 60); do
    if http_get "$HEALTH_URL" 2>/dev/null | grep -q "\"release\":\"$1\""; then return 0; fi
    sleep 2
  done
  return 1
}

restart_and_verify() { # $1 = new release, $2 = previous release (may be empty)
  if [ -z "${RESTART_CMD:-}" ]; then
    echo "RESTART_CMD is not set: restart the server now to load release $1 (e.g. npx pm2 restart thbw-chat)."
    return 0
  fi
  step "restart: $RESTART_CMD"
  sh -c "$RESTART_CMD"
  if wait_healthy "$1"; then
    echo "server is up on release $1"
    return 0
  fi
  echo "server did not report release $1 within 120 s" >&2
  if [ -n "$2" ]; then
    echo "rolling back to $2" >&2
    switch_to "$2"
    sh -c "$RESTART_CMD"
    wait_healthy "$2" && echo "rolled back; server is up on release $2" >&2
  fi
  exit 1
}

prune() {
  local keep; keep=$(active)
  # newest first; keep the active one and the KEEP_RELEASES newest others
  { ls -1 "$DATA_ROOT/releases" | sort -r | grep -vx "$keep" || true; } | tail -n +$((KEEP_RELEASES + 1)) | while read -r old; do
    echo "removing old release $old"
    rm -rf "${DATA_ROOT:?}/releases/$old"
  done
}

if [ "${1:-}" = "--activate" ]; then
  target=${2:?usage: $0 --activate <release>}
  previous=$(active)
  switch_to "$target"
  restart_and_verify "$target" "$previous"
  exit 0
fi

ACTIVATE=1
[ "${1:-}" = "--no-activate" ] && ACTIVATE=0
REUSE_FROM=${REUSE_FROM:-$DATA_ROOT/current}
[ -e "$REUSE_FROM/corpus.jsonl" ] || echo "note: $REUSE_FROM has no corpus.jsonl; every vector will be embedded (slow on Netways, about 10,000 tokens a minute)"

ts=$(date -u +%Y%m%dT%H%M%SZ)
NEW="$DATA_ROOT/releases/$ts"
mkdir -p "$NEW"
trap 'echo "refresh failed; the incomplete release is $NEW (current is unchanged)" >&2' ERR

step "1/8 corpus, all letters"
DATA_DIR="$NEW" node scripts/buildCorpus.js
step "2/8 letter vectors (reusing from $REUSE_FROM)"
DATA_DIR="$NEW" EMBED_REUSE_FROM="$REUSE_FROM" node scripts/buildIndex.js
step "3/8 passage vectors"
DATA_DIR="$NEW" EMBED_REUSE_FROM="$REUSE_FROM" node scripts/buildChunkIndex.js
step "4/8 classify caches, regest findings, place names"
if [ -e "$REUSE_FROM/corpus.jsonl" ]; then DATA_DIR="$NEW" node scripts/carryOver.js --from="$REUSE_FROM"; else echo "nothing to carry over"; fi
step "5/8 top-ups for new letters"
if [ "${TOP_UP:-1}" = "1" ]; then
  DATA_DIR="$NEW" node scripts/classifyPlaces.js
  DATA_DIR="$NEW" node scripts/checkRegests.js
  DATA_DIR="$NEW" node scripts/topUpClassify.js
else
  echo "skipped (TOP_UP=0)"; DATA_DIR="$NEW" node scripts/topUpClassify.js --dry-run
fi
step "6/8 visibility as in MongoDB; nothing intern in the guest scope"
DATA_DIR="$NEW" node scripts/checkData.js

step "7/8 gold sets and retrieval eval on a test server (port $SMOKE_PORT)"
WORK=$(mktemp -d)
FIXTURES_DIR="$WORK" node test/buildGoldSets.js
FIXTURES_DIR="$WORK" node test/generateQuestions.js
DATA_DIR="$NEW" PORT="$SMOKE_PORT" LOG_DIR="$WORK" AGENT_LOG=off THBW_API_URL= \
  node server/server.js > "$WORK/server.log" 2>&1 &
smoke=$!
trap 'kill $smoke 2>/dev/null || true; rm -rf "$WORK"' EXIT
for _ in $(seq 1 60); do http_get "http://127.0.0.1:$SMOKE_PORT/api/health" > /dev/null 2>&1 && break; sleep 1; done
if ! EVAL_BASE_URL="http://127.0.0.1:$SMOKE_PORT" FIXTURES_DIR="$WORK" EVAL_OUT_DIR="$WORK" node test/eval.js > "$WORK/eval.txt" 2>&1; then
  tail -30 "$WORK/eval.txt"; echo "retrieval eval failed on $NEW; not activated" >&2; exit 1
fi
grep -E "mean (untagged )?recall|All hard assertions" "$WORK/eval.txt"
kill $smoke 2>/dev/null || true

if [ "$ACTIVATE" = "0" ]; then
  echo; echo "built and checked: $NEW (not activated; scripts/refresh-data.sh --activate $ts)"
  exit 0
fi
step "8/8 switch to $ts"
previous=$(active)
switch_to "$ts"
restart_and_verify "$ts" "$previous"
prune
