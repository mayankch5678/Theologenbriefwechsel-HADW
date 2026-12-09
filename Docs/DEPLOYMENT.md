# Deployment: https://thbw.hadw-bw.de/api/v1/chat/

How the chatbot runs on the THBW host: its own Node process (PM2) next to the
THBW backend, reached through the backend's proxy under `/api/v1/chat/`, a full
data set on disk, and Netways Managed AI for every model call. Numbers marked
"measured" were taken on 2026-12-09 unless a date says otherwise.

## What runs where

| Part | Where | Notes |
|---|---|---|
| Chatbot | THBW host, `127.0.0.1:5055`, PM2 app `thbw-chat` (`deploy/ecosystem.config.cjs`) | `node server/server.js`, Node 18.20 or later (the THBW server's Node; 24 works too), `NODE_ENV=production` |
| THBW backend proxy and page | THBW backend (Express); the site's `/chat` page embeds `/api/v1/chat/` in an iframe | `/api/v1/chat/<rest>` → `http://127.0.0.1:5055/<rest>`, prefix stripped, mounted before the backend's token check; JSON bodies re-sent as JSON, `x-access-token` passed through |
| nginx | THBW host, unchanged | already forwards `/api/` to the THBW backend; nothing to add |
| Data set | `~/thbw-chat/data/releases/<UTC timestamp>/`, `~/thbw-chat/data/current` → the active one | a full build: every letter, offen and intern (about 375 MB) |
| Logs | `~/thbw-chat/logs/` | `agent-log.jsonl` (anonymous usage statistics), `server.out.log` / `server.err.log` (PM2) |
| Models | Netways Managed AI (Germany) | `Qwen/Qwen4-35B-A3B` (agent, classify), `BAAI/bge-m3` (query vectors), `BAAI/bge-reranker-v2-m3` (rerank) |

No Docker, no root, no Ollama, no Python sidecar, no DeepSeek or Zhipu key on
the server. The process holds the data set in memory; plan 1.5 GB
(`max_memory_restart` in the PM2 file).

## Who sees what

Same boundary as the website (decided 2026-11-27):

- **Logged in** on https://thbw.hadw-bw.de with any account that can log in
  (Admin, Mitarbeiter, Hiwi, Gast; an `ausgeschieden` account cannot): the
  chatbot searches all 36,721 letters, offen and intern, as the website shows
  them to logged-in users. Answers may cite intern letters; their cards are
  marked "intern" and link to `https://thbw.hadw-bw.de/brief/{id}`, which opens
  for logged-in users. Intern letter text is sent to Netways for these answers.
- **Guests**: the 22,812 `offen` letters only. References inside public
  regests to other letters read "[Brief-ID nicht öffentlich]". The server
  checks at every start that the guest scope holds no intern letter and no
  reference to one, and does not start otherwise (`server/scope.js`).

How the login is recognised: the website keeps its login token in the
browser's localStorage (`token`); the chat page is on the same origin (also
inside an iframe of the website), reads it and sends it as
`x-access-token`. The chatbot asks the THBW backend
(`GET {THBW_API_URL}/Mitarbeiter/{id}`) whether the token is valid and which
role the account has now; no secret is shared. An expired token is not sent.
Logging out on the website ends the login in the chatbot at once.

The THBW site shows the chat at `/chat` as a same-origin
`<iframe src="/api/v1/chat/">`; inside an iframe the page uses the light theme
and leaves out its own site title and the "Zum Archiv" link.

Archive-wide analyses (`classify_letters` over all regests): a logged-in
visitor gets the number of regests and an estimated duration first and starts
the run with the button "Auswertung starten"; nothing starts without that
click. Criteria that are already evaluated answer at once. Guests cannot start
archive-wide runs (a new criterion reads at most 300 regests).

## First deployment (step by step, no root needed)

Commands run as Daniel's user on the THBW host, in his home directory.

1. **Node.** `node -v` must say v18.20 or later. If the host has an older
   Node, install one for the user only (e.g. `nvm install 18`); no root needed.

2. **Code and dependencies.**

   ```bash
   git clone https://github.com/mayankch5678/Theologenbriefwechsel-HADW.git ~/thbw-chat/app
   cd ~/thbw-chat/app && git checkout <deployed commit>
   npm ci --omit=dev
   ```

3. **Keys and settings.** Copy the example and fill in the Netways key:

   ```bash
   cp .env.production.example .env
   chmod 600 .env
   nano .env      # NETWAYS_API_KEY=..., check THBW_API_URL and MONGO_URI
   ```

   Variables to set (all others have working defaults, table below):

   | Variable | Value |
   |---|---|
   | `NETWAYS_API_KEY` | the academy's Netways key (rotate the one used during development first) |
   | `LLM_PROVIDER`, `LLM_BATCH_PROVIDER` | `netways-qwen4` |
   | `EMBED_PROVIDER`, `RERANK_PROVIDER` | `netways` |
   | `THBW_API_URL` | `http://127.0.0.1:8080/api/v1`, the THBW backend on this machine (its production port in `server/src/api/config/config.js`), so token checks never leave the host |
   | `MONGO_URI` | the read-only MongoDB user of step 7 (only for data refreshes) |

4. **Data.** The first release is copied from the development machine,
   where it was built with the same script as every later refresh (it holds
   intern letters: copy it only between academy machines):

   ```bash
   mkdir -p ~/thbw-chat/data/releases ~/thbw-chat/logs
   # on the development machine:
   rsync -a ~/worktrees/thbw-data/full/releases/20261209T092454Z <host>:thbw-chat/data/releases/
   # on the host:
   ln -sfn releases/20261209T092454Z ~/thbw-chat/data/current
   ```

   Building on the host instead (`scripts/refresh-data.sh`, step 7) works too
   once the read-only user exists; without an earlier release to reuse vectors
   from, it embeds all 36,721 letters through Netways (bge-m3, about 120,000
   tokens a minute measured: roughly an hour).

5. **PM2.** If `pm2 -v` already works (the THBW backend may run under PM2),
   use that. Otherwise install it for the user:

   ```bash
   npm install -g --prefix ~/.local pm2 && export PATH=~/.local/bin:$PATH
   cd ~/thbw-chat/app
   pm2 start deploy/ecosystem.config.cjs
   pm2 save
   ```

   `pm2 logs thbw-chat` shows the start: it must end with "Guest scope
   checked: 22812 offen letters …" and "running at http://127.0.0.1:5055".
   Restart after a reboot without root: `crontab -e` and add
   `@reboot cd ~/thbw-chat/app && ~/.local/bin/pm2 resurrect`.
   Another port: `THBW_CHAT_PORT=5056 pm2 start …` (then the proxy's
   `CHATBOT_URL` must say the same).

6. **THBW backend.** Deploy the THBW backend commit with the `/api/v1/chat`
   proxy (its `CHATBOT_URL` defaults to `http://127.0.0.1:5055`) and restart it
   the usual way. Then check through the public site:

   ```bash
   curl -s https://thbw.hadw-bw.de/api/v1/chat/api/health
   ```

   `ok: true`, `letters` 36721, `scopes.public` 22812, `scopes.all` 36721,
   `data.check.ok` true, `chatModel` `Qwen/Qwen4-35B-A3B`, `login.enabled`
   true. Open https://thbw.hadw-bw.de/api/v1/chat/ once as a guest and once
   logged in on the website: logged in, the top bar shows "Alle Briefe".

7. **Read-only MongoDB user for refreshes** (Daniel, once, with the MongoDB
   admin account):

   ```js
   // mongosh, as admin
   use admin
   db.createUser({ user: "chatbot_read", pwd: passwordPrompt(), roles: [{ role: "read", db: "letters" }] })
   ```

   In `.env`: `MONGO_URI=mongodb://chatbot_read:<password>@127.0.0.1:27017/?authSource=admin`.
   The build scripts only read; this user cannot write even by mistake.

## Data refresh after a database update

```bash
cd ~/thbw-chat/app
DATA_ROOT=~/thbw-chat/data RESTART_CMD="pm2 restart thbw-chat" bash scripts/refresh-data.sh
```

It writes a complete new release and only then switches `current` with one
rename, restarts the chatbot, waits for `/api/health` to report the new
release and rolls back if it does not come up:

1. corpus from MongoDB, all letters (read-only)
2. letter vectors: every unchanged text keeps its vector from the active
   release; only new or changed letters go to Netways
3. passage vectors (transcriptions, commentary of all letters), same reuse
4. classify caches per scope (`classify/public/` for guests,
   `classify/all/` for logged-in visitors), regest findings and place names
   carried over for unchanged letters (`scripts/carryOver.js`)
5. top-ups for what is new: place names, regest check, every cached
   classify criterion in both scopes (`scripts/topUpClassify.js`); the first
   refresh after the 2026-12-09 release reads the about 1,515 intern regests
   per criterion for the logged-in caches (5 criteria, about 4 minutes on
   Qwen4); `TOP_UP=0` skips this step
6. `scripts/checkData.js` against MongoDB: every letter's visibility matches
   the database, and the guest scope holds no intern letter and no reference
   to one; any finding stops the refresh
7. fresh gold sets (into a temp dir, deleted afterwards) and the retrieval
   eval on a test server on the new release; a hard-assertion failure stops
   the refresh
8. switch `current`, restart, verify, keep the newest `KEEP_RELEASES` (3)
   besides the active one

A failed step leaves `current` untouched. Rollback by hand:
`DATA_ROOT=~/thbw-chat/data RESTART_CMD="pm2 restart thbw-chat" bash scripts/refresh-data.sh --activate <older timestamp>`.
Measured on the development machine (2026-12-09, Node 18, `TOP_UP=0`): the
first full build, reusing all vectors of the earlier data, took 3 minutes;
embedding the 1,589 passages of intern transcriptions it added took about 30
seconds on Netways.

## Configuration

`.env.production.example` is the production file (copied to `.env`);
`deploy/ecosystem.config.cjs` sets `NODE_ENV=production`, `HOST`, `PORT`,
`DATA_DIR` and `LOG_DIR`.

| Variable | Production | Meaning |
|---|---|---|
| `NODE_ENV` | `production` (PM2 file) | production defaults: question-only usage log, the guests' classify cap, no CORS |
| `HOST` / `PORT` | `127.0.0.1` / `5055` (PM2 file) | where the server listens; `THBW_CHAT_PORT` changes the port in the PM2 file |
| `DATA_DIR` | `~/thbw-chat/data/current` (PM2 file) | the active release; must be a full build (the server refuses a public-only one) |
| `LOG_DIR` | `~/thbw-chat/logs` (PM2 file) | where `agent-log.jsonl` goes |
| `NETWAYS_API_KEY` | required | the only key on the server |
| `LLM_PROVIDER` / `LLM_BATCH_PROVIDER` | `netways-qwen4` | agent and classify model (`server/llm.js`); `netways` = Qwen3.8-27B |
| `LLM_THINKING` | `disabled` | Qwen thinking in the agent loop (Qwen4 thinks unless told not to) |
| `EMBED_PROVIDER` / `RERANK_PROVIDER` | `netways` | query vectors and rerank |
| `RERANK_MIN` | `0.3` | rerank threshold for embedding-only extras |
| `THBW_API_URL` | `http://127.0.0.1:8080/api/v1` | THBW backend that checks login tokens; unset = everybody is a guest |
| `LOGIN_ROLES` | `Admin,Mitarbeiter,Hiwi,Gast` (default) | THBW roles that count as logged in |
| `BASE_PATH` | `/api/v1/chat` (default) | only matters if a proxy keeps the prefix; the THBW proxy strips it |
| `AGENT_MAX_CONCURRENT` | 4 | questions answered at once, all visitors together; more get 429 "busy" |
| `MAX_MESSAGE_CHARS` | 2000 | longest question; longer ones get 413 |
| `MAX_HISTORY_ENTRIES` / `MAX_HISTORY_ENTRY_CHARS` | 12 / 4000 | history is trimmed to this |
| `BODY_LIMIT` | `512kb` | largest request body |
| `CLASSIFY_PUBLIC_MAX` | 300 | a guest's new criterion may read at most this many uncached regests |
| `CLASSIFY_RATE` | unset | letters per second for the time estimate; default: the last measured run (`classify/throughput.json`), else 35 for Qwen4 |
| `AGENT_LOG` | `questions` | `questions` (usage statistics), `full` (development) or `off` |
| `MONGO_URI` | read-only user | for refreshes only |
| `APP_VERSION` | optional | shown in `/api/health` |

There is no question limit per visitor and no cookie (decided 2026-12-09).

## Monitoring and usage statistics

`GET /api/v1/chat/api/health` costs no model call and answers once the data is
loaded. Alert when it does not answer or `ok` is not true. Useful fields:
`data.release`, `data.check.ok`, `scopes`, `guestCheck`,
`limits.questionsAtOnce`, `limits.rejected`, `login` (`errors` > 0: the THBW
backend was not reachable or answered unexpectedly), `chatModel`, `node`,
`uptimeS`.

`npm run stats` summarises `agent-log.jsonl` for the project lead: questions
per week and day, logged-in vs guest, tool use, the letters cited most often
(`-- --days=30`, `-- --json`, `-- --file=<rotated log>`).

## Privacy

- Leaves the server: each question, the conversation turns sent with it, and
  the letters retrieved for it, to Netways (Germany). For logged-in visitors
  this includes intern letters (decided 2026-11-27).
- Stored (`AGENT_LOG=questions`): per question the question text, the time,
  whether the visitor was logged in, the tool steps and tools used, the cited
  letter numbers, whether the visitor stopped the run. No answer, no account
  id or name, no IP address, no user agent, no run id.
- Nothing is stored in the browser by the chatbot except the visitor's own
  conversations in localStorage; no cookie is set.
- For a logged-in visitor the page sends the THBW login token to the chatbot,
  which asks the THBW backend on the same machine about it at most every 5
  minutes and keeps only a hash with the account name and role in memory.
  Nothing of it is logged.
- nginx itself logs client IPs in its access log; that is the host's existing
  logging.
- Retention of `agent-log.jsonl`: logrotate if available, or move it away
  monthly (`npm run stats -- --file=<old file>` still reads it).

## Model choice and Netways limits (measured 2026-12-09)

| | Qwen4-35B-A3B (production) | Qwen3.8-27B |
|---|---|---|
| Rate limit | none reached: 2.77 million prompt tokens in 80 s (6 requests at once) and 42,000 completion tokens a minute without a 429 | 429 "Configured rate limit reached" after 68,000 prompt tokens in 5 s; 151,000 accepted in 70 s |
| classify_letters | 41 letters/s over 2,000 regests (8 requests at once): the whole logged-in archive (19,607 regests) in about 8 minutes | 0.14 letters/s, 208 of 300 letters failed after 25 retries each while another process used the same Netways account |
| Thinking | on by default; `chat_template_kwargs.enable_thinking=false` turns it off (`LLM_THINKING=disabled`) | same switch |

Agent eval results: README.md (Evaluation).

## Docker (optional)

`Dockerfile`, `compose.yaml` and `deploy/nginx-chat.conf` are kept for a host
that runs containers. They are not the production path: the live site serves
the chatbot through the THBW backend's proxy, and the PM2 process above needs
no root. With Docker, set `HOST=0.0.0.0` (the image does), mount a full data
release at `/data` and point the THBW proxy's `CHATBOT_URL` at the container.
