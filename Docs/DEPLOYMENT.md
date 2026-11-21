# Deployment: https://thbw.hadw-bw.de/chat

How the chatbot runs as a public service: one container on the ThBw host behind
the existing nginx, a public-only data set on disk, and Netways Managed AI for
every model call. Numbers marked "measured" were taken on 2026-11-13.

## What runs where

| Part | Where | Notes |
|---|---|---|
| `app` container | ThBw host, `127.0.0.1:5055` | `node server/server.js`, Node 24, non-root (uid 1000), image built from `Dockerfile` |
| nginx | ThBw host | `location /chat/` from `deploy/nginx-chat.conf`; strips the `/chat` prefix |
| Data set | host dir `THBW_DATA_ROOT`, mounted at `/data` | `releases/<UTC timestamp>/` plus the `current` symlink the server reads (`DATA_DIR=/data/current`) |
| Agent log | host dir `THBW_LOG_DIR`, mounted at `/logs` | `agent-log.jsonl`, questions only by default |
| Models | Netways Managed AI (Germany) | `Qwen/Qwen3.8-27B` (answers, agent loop, batch reads), `BAAI/bge-m3` (query vectors), `BAAI/bge-reranker-v2-m3` (rerank) |

No Ollama, no Python sidecar and no DeepSeek or Zhipu key on the server. The
server process used 500 to 600 MB of memory on the public data set (measured
footprint after an agent eval; corpus, letter and passage vectors are held in
memory), so plan 1 GB for the container; each release takes about 280 MB of disk.

The data set holds only letters with `sichtbar = offen`. Intern letters are not
read from MongoDB by the public build, references to them inside public regests
are masked (`Brief-ID nicht öffentlich`), and `scripts/checkPublicData.js`
proves against MongoDB that no id, record or reference of a non-public letter is
in a release. The server refuses to start (`PUBLIC_ONLY=1`) on a data dir that
is not such a build.

## First deployment

1. Copy the repository to the host (a `git clone` of the deployed commit) and
   create the configuration:

   ```bash
   cp .env.production.example .env.production   # fill in NETWAYS_API_KEY and MONGO_URI, check THBW_API_URL
   chmod 600 .env.production
   ```

2. Build the first data release. Embedding all 22,812 public letters through
   Netways would take about 6 hours at the bge-m3 limit (below), so the first
   release is built where a full development `data/` dir exists (its vectors are
   reused) and then copied:

   ```bash
   # on the development machine, repository root, MongoDB with the current dump
   DATA_ROOT=/tmp/thbw-releases REUSE_FROM=data scripts/refresh-data.sh --no-activate
   rsync -a /tmp/thbw-releases/releases/<timestamp> host:/srv/thbw-chat/data/releases/
   ```

   The script runs the same checks as every later refresh (step list below).

3. On the host:

   ```bash
   export THBW_DATA_ROOT=/srv/thbw-chat/data THBW_LOG_DIR=/srv/thbw-chat/logs
   sudo chown -R 1000:1000 "$THBW_DATA_ROOT" "$THBW_LOG_DIR"
   APP_VERSION=$(git rev-parse --short HEAD) docker compose build
   docker compose run --rm refresh --activate <timestamp>   # points current at it
   docker compose up -d
   curl -s 127.0.0.1:5055/api/health
   ```

   `THBW_DATA_ROOT`, `THBW_LOG_DIR` and `THBW_PORT` can also go into a `.env`
   file next to `compose.yaml` (compose reads it for these variables).

4. nginx: paste `deploy/nginx-chat.conf` into the `server { }` block of
   thbw.hadw-bw.de, then `sudo nginx -t && sudo systemctl reload nginx`.
   Open https://thbw.hadw-bw.de/chat/ and check
   `https://thbw.hadw-bw.de/chat/api/health`.

The page uses relative URLs only (`api/agent/stream`, `api/health`, ...), so it
works under `/chat/`; `/chat` without the slash redirects to `/chat/`.

## Data refresh after a mongorestore

```bash
docker compose run --rm refresh      # build, check, test, switch `current`
docker compose restart app           # load the new release (about 10 s without service)
curl -s 127.0.0.1:5055/api/health    # data.release = the new timestamp
```

`scripts/refresh-data.sh` writes a complete new release and only then swaps the
`current` symlink with one rename, so the running server never sees a half-built
data dir:

1. corpus from MongoDB, `offen` letters only (`PUBLIC_ONLY=1 build:corpus`)
2. letter vectors: every unchanged text keeps its vector from the active release;
   only new or changed letters go to Netways
3. passage vectors (transcriptions, commentary), same reuse
4. classify caches, regest findings and place names carried over for unchanged
   letters (`scripts/carryOver.js`)
5. top-ups for what is new: place names, regest check, and every cached
   classify criterion (`scripts/topUpClassify.js`); `TOP_UP=0` skips them
6. `scripts/checkPublicData.js` against MongoDB: fails on any id, record or
   reference of a non-public letter
7. fresh gold sets (into a temp dir, deleted afterwards: they list intern ids)
   and the retrieval eval on a test server on the new release; a hard-assertion
   failure stops the refresh
8. switch `current`; with `RESTART_CMD` set (no Docker: `RESTART_CMD="systemctl
   restart thbw-chat"`) also restart, wait for `/api/health` to report the
   release and roll back to the previous one if it does not come up; keep the
   newest `KEEP_RELEASES` (3) besides the active one

A failed step leaves `current` untouched. Rollback by hand:
`docker compose run --rm refresh --activate <older timestamp>`, then restart.
The `refresh` service uses the host network, so `MONGO_URI=mongodb://127.0.0.1:27017`
reaches a MongoDB on the host; a refresh can also run on another machine with
`--no-activate` and the release be copied over as in the first deployment.

A refresh without new letters took 2.5 minutes (measured, run natively: steps 1
to 6 one minute, the eval in step 7 the rest). Embedding runs at about 0.4
letters/s on Netways, so 1,000 new letters add about 40 minutes to step 2.

## Configuration

`.env.production.example` is the production file. All variables:

| Variable | Production | Meaning |
|---|---|---|
| `NODE_ENV` | `production` | turns on the defaults below marked (P) |
| `PUBLIC_ONLY` | `1` | server: refuse a data dir that is not a public-only build; scripts: read only `offen` letters |
| `DATA_DIR` | `/data/current` (compose) | data dir; default `data/` |
| `LOG_DIR` | `/logs` (compose) | where `agent-log.jsonl` goes; default `DATA_DIR` |
| `NETWAYS_API_KEY` | required | the only key on the server |
| `LLM_PROVIDER` / `LLM_BATCH_PROVIDER` | `netways` | chat and batch model (`server/llm.js`); the server warns in production when either is not Netways |
| `LLM_THINKING` | `disabled` | Qwen thinking in the agent loop |
| `EMBED_PROVIDER` | `netways` | query vectors (and index builds) |
| `RERANK_PROVIDER` | `netways` | `sidecar` (default, rerank/server.py), `netways` or `off` |
| `RERANK_MIN` | `0.3` | rerank threshold for embedding-only extras |
| `TRUST_PROXY` | `loopback,uniquelocal` | addresses whose `X-Forwarded-Proto` is believed (Secure flag of the device cookie); unset = ignore it |
| `THBW_API_URL` | `https://thbw.hadw-bw.de/api/v1` | THBW API that checks editors' login tokens (editor mode, below); unset = off, every visitor a guest |
| `EDITOR_ROLES` | `Admin,Mitarbeiter,Hiwi` | THBW roles that count as editors |
| `RATE_LIMIT_QUESTIONS` | 20 (P) | questions per device per window; 0 = off (development default); editors exempt |
| `RATE_LIMIT_RETRIEVE` | 60 (P) | `/api/retrieve` calls per device per window |
| `RATE_LIMIT_WINDOW_MIN` | 10 | window in minutes |
| `AGENT_MAX_CONCURRENT` | 4 | agent requests open at once, all clients |
| `MAX_MESSAGE_CHARS` | 2000 | longest question; longer ones get 413 |
| `MAX_HISTORY_ENTRIES` / `MAX_HISTORY_ENTRY_CHARS` | 12 / 4000 | history is trimmed to this before the handlers |
| `BODY_LIMIT` | `512kb` | largest request body |
| `CLASSIFY_PUBLIC_MAX` | 300 (P) | a guest's classify call that would read more uncached regests is refused; `off` lifts it; editors have no cap |
| `AGENT_LOG` | `questions` (P) | `off`, `questions` or `full` (development default) |
| `MONGO_URI` | for refreshes | MongoDB with the restored `letters` database |
| `APP_VERSION` | build arg | shown in `/api/health` |

Over a limit the API answers with JSON the page shows as is:
`429 {"error": "Zu viele Anfragen in kurzer Zeit (höchstens 20 in 10 Minuten). Bitte versuchen Sie es in etwa 10 Minuten erneut.", "code": "rate_limited", "retryAfter": 600}`
(`Retry-After` header too); `code: "busy"` when all agent slots are taken;
413 `message_too_long` / `too_large`; 400 `bad_json`; 403 `device_required`
for a question without a valid device cookie (the page then sends it again
once with the cookie it just got; a script without cookies always gets 403).

## Question limit per device

Questions are counted per browser, not per IP address (the institute's staff
share addresses). A browser's first question is answered 403
`device_required` together with the cookie `thbw_device`, and the page sends
the question again at once. The cookie holds a random id and an HMAC of it
(key generated at each start, so a restart resets ids and counts together);
it is a session cookie, `HttpOnly`, `SameSite=Strict`, path `/chat/`, and
`Secure` once `TRUST_PROXY` lets the app see the HTTPS of nginx. Counts live in
memory for the window (10 minutes) and are never written. A new browser, a
private window or deleted cookies make a new device; a script that keeps
cookies can do the same, so the ceiling against floods is
`AGENT_MAX_CONCURRENT` (4 runs at once). Requests without a valid cookie are
refused, never served from a shared budget. With `RATE_LIMIT_QUESTIONS=0` (the
refresh script's eval) no cookie is needed.

## Editor mode

Editors are the THBW website's own accounts; visitors never log in to the
chatbot. An editor logged in on https://thbw.hadw-bw.de (THBW role Admin,
Mitarbeiter or Hiwi, `EDITOR_ROLES`) gets in the chatbot: new archive-wide
`classify_letters` runs (no `CLASSIFY_PUBLIC_MAX`) and no question limit. The
data stays public-only. Gast accounts can log in to THBW but count as guests.
New editor accounts are created in THBW as before (Mitarbeiter form); the
chatbot needs no account list.

How it works: the THBW client keeps its login token in `localStorage`
(`token`, set on login, removed on logout). The chatbot page is on the same
origin, reads it and sends it as `x-access-token`. The server checks it with
`GET {THBW_API_URL}/Mitarbeiter/{id from the token}`: THBW verifies every token
before any route and answers 402 for a bad signature or an expired token; a
valid one returns the current account, so the current role counts. The same
request with an altered signature must be refused, otherwise the check fails
closed (THBW would no longer be verifying tokens). No JWT secret is shared;
results are cached for 5 minutes per token (as a hash). Logout on the website
removes the token, which ends editor mode in the chatbot (open tabs drop the
"Redaktionsmodus" badge at once). If the THBW API cannot be reached, editors
are guests until it can.

The app container must reach `THBW_API_URL`. The public URL
`https://thbw.hadw-bw.de/api/v1` works if the host can reach its own public
name; otherwise use the THBW server on the host, e.g.
`http://host.docker.internal:8080/api/v1` with
`extra_hosts: ["host.docker.internal:host-gateway"]` on the `app` service.
`/chat/api/health` shows `editorMode` (`enabled`, `roles`, counts of editors,
refusals and errors since start).

## Monitoring

`GET /chat/api/health` costs no model call and answers only once the indexes
are loaded; the container's `HEALTHCHECK` uses it. Alert when it does not answer
or `ok` is not true. Useful fields: `data.release` (which data set is live),
`data.publicCheck.ok`, `letters` (22,812 on the 2026-11-13 dump), `rerank`,
`limits.agentRuns.active`, `limits.rejected` (rate, device, busy, size since
start), `limits.devices` (devices with questions in the window), `editorMode`
(`errors` > 0: the THBW API was not reachable or answered unexpectedly),
`version`, `uptimeS`.

## Privacy

- Leaves the server: each question, the conversation turns sent with it, and the
  public letters retrieved for it, to Netways (Germany). Nothing else.
- Stored: with `AGENT_LOG=questions`, each agent question with its time, a
  random run id, the number of steps, the tools used, how many letters were
  cited and whether the visitor stopped the run. No answer, no IP address, no
  user agent, no cookie. `full` adds tool traces and answers.
- Cookie `thbw_device` (question limit per device, above): a random id with
  no other content, set only when a browser asks its first question, session
  cookie, only for `/chat/`. The server keeps the id with the times of its
  questions in memory for at most the window (10 minutes) and never writes
  it. Assessment for the privacy notice: it serves only to protect the
  chatbot the visitor is using from overload, which the DSK guidance on
  § 25 TDDDG counts towards the requested service (OH Digitale Dienste,
  Version 1.2, Rn. 74, 83); it carries a unique id, which the same guidance
  asks to keep to the minimum (Rn. 81). We expect no consent to be needed
  (§ 25 Abs. 2 Nr. 2 TDDDG); the academy's data protection officer should
  confirm this before the notice is published.
- Editor mode: for a visitor logged in on the THBW website the page reads
  the THBW login token from `localStorage` and sends it to the chatbot server,
  which passes it to the THBW API once every 5 minutes and keeps only a hash of
  it with the editor's name and role in memory. Nothing of it is logged. For
  guests nothing is read or sent.
- nginx itself logs client IPs in its access log; that is the host's existing
  logging and belongs in the same privacy notice.
- Retention of `agent-log.jsonl`: logrotate on the host, for example

  ```
  /srv/thbw-chat/logs/agent-log.jsonl {
      monthly
      rotate 6
      compress
      missingok
      copytruncate
  }
  ```

## Netways account limits (measured 2026-11-13)

| Model | Limit seen | Effect |
|---|---|---|
| Qwen3.8-27B | about 33,000 prompt tokens within a minute, then 429 until the minute is over | one agent step sends 8,000 to 30,000 tokens, so a run of three or more steps waits for the next minute; a 250-letter classify took 145 s; two visitors at once slow each other down |
| bge-m3 | about 10,000 tokens a minute | queries are fine; re-embedding: 0.4 letters/s, a full archive about 6 h |
| bge-reranker-v2-m3 | no 429 at 130,000 tokens in 90 s | no constraint seen |

Non-streaming chat requests wait out a 429 for up to 90 s (`server/llm.js`), the
streaming agent loop waits in its own retries and tells the visitor so, and batch
jobs wait them out too, so the service slows down instead of failing. Raising the
Qwen limit in the Netways portal (Global Rate Limits) to a few hundred thousand
tokens a minute removes the waiting.

## Agent quality on Netways (agent eval, 2026-11-13)

`npm run eval:agent` on the public-only data with Netways query vectors and
rerank: Qwen3.8-27B without thinking passed all 16 checks (DeepSeek V4.1 Flash on
the same code: 13 of 16), with the same citation precision on the gold questions
(96% Heidelberg, 100% Olevian) and fewer tool steps, but 85 s per question on
average instead of 12 s, because each question waits for the rate window above.
With thinking on, 4 of the first 9 answers came back empty (the reasoning used
the 4,096-token budget of the final call), so production keeps
`LLM_THINKING=disabled`. README.md (Evaluation) has the table.

## Without Docker

Node 24, the repository, `npm ci --omit=dev`, then the same variables (for
example in a systemd unit with `EnvironmentFile=`):

```bash
NODE_ENV=production PUBLIC_ONLY=1 DATA_DIR=/srv/thbw-chat/data/current LOG_DIR=/srv/thbw-chat/logs \
  TRUST_PROXY=loopback node server/server.js
```

and `RESTART_CMD="systemctl restart thbw-chat" DATA_ROOT=/srv/thbw-chat/data scripts/refresh-data.sh`
for refreshes.
