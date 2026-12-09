// classify_letters — map-reduce reading of regests with a criterion the
// agent defines at question time.
//
// Questions like "which authors lean towards reconciliation rather than
// demarcation" cannot be answered from a retrieved sample: the answer lives
// in every letter. Tag counting measures the topic, not the stance (a
// letter tagged "Versöhnung" can be a letter mocking reconciliation), and
// a sample of 30 letters without the relevant tags still showed a stance in
// 4 of them — so a tag pre-filter misses roughly 40% of the evidence
// (measured 2026-09-11). Hence: read every regest in scope, one model call
// per letter (map), then aggregate per author (reduce).
//
// - Labels come from the agent (2–5 names + descriptions); the model may
//   also answer "nicht_bestimmbar" and must quote the regest for any other
//   label — no quote, no label. Only editorial regests are read; letters
//   with a synthesised abstract are reported as not classifiable.
// - Results are cached per (criterion, labels, model) in
//   DATA_DIR/classify/<scope>/ (public: guests, offen letters; all: logged-in
//   visitors, every letter), append-only, so a repeated or narrowed question
//   is instant. The two scopes never read each other's files: their regest
//   totals differ (public 18,092, all about 19,600 on the 2026-11 dump).
// - Up to SYNC_MAX letters are classified within the call. Larger sets run
//   as a background job in this process (progress via jobs()), and only
//   after the visitor confirmed it (decided 2026-12-09): the call registers
//   a pending run with the number of letters and an estimate of the time
//   from the measured throughput, and start(id) runs it. Guests cannot start
//   one at all (CLASSIFY_PUBLIC_MAX).

import { readFile, appendFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { PRODUCTION } from "./config.js";

const SYNC_MAX = Number(process.env.CLASSIFY_SYNC_MAX || 300);
// Public service: a visitor must not start a run of several hours. A call
// that would have to read more than CLASSIFY_PUBLIC_MAX regests that no cache
// holds yet is refused, and the tool result tells the model to narrow the
// scope or say that the analysis is not available publicly. Cached criteria
// answer as before. Default 300 with NODE_ENV=production, otherwise "off";
// "off" lifts the cap (development, offline runs). A logged-in THBW editor
// has no cap: the agent passes maxNew: Infinity for them (server/editor.js).
export const CLASSIFY_PUBLIC_MAX = (() => {
  const v = process.env.CLASSIFY_PUBLIC_MAX;
  if (v === undefined || v === "") return PRODUCTION ? 300 : Infinity;
  if (v === "off") return Infinity;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error(`CLASSIFY_PUBLIC_MAX must be a whole number or "off", not "${v}"`);
  return n;
})();
// Above the cap, a cache that already covers this share of the scope still
// answers, with the letters it lacks stated (e.g. letters added by the last
// data refresh that scripts/topUpClassify.js has not read yet).
const PARTIAL_MIN = 0.9;
// A time estimate from the first few batches is off by an order of magnitude
// ("3013 min" after 11 letters while the agent shared the Netways quota), so
// none is given before this many letters are done.
const ESTIMATE_AFTER = 200;
// Letters per second a background job reads, for the estimate shown before
// a run is confirmed. A job of at least ESTIMATE_AFTER letters records its
// own rate per model in classify/throughput.json; until one has, these
// measured defaults apply (CLASSIFY_RATE overrides them). Measured
// 2026-12-09 on Netways with 8 requests at once: Qwen4-35B-A3B 41 letters/s
// over 2,000 regests (no rate limit reached); Qwen3.8-27B is held by its
// account limit of about 100,000 tokens a minute (1.1 letters/s on
// 2026-09-28 at a third of that limit, about 3 letters/s now).
const DEFAULT_RATES = { "Qwen/Qwen4-35B-A3B": 35, "Qwen/Qwen3.8-27B": 3, "deepseek-flash": 10 };
const DEFAULT_RATE = 1.1;
// A confirmation offer stays valid this long.
const PENDING_TTL_MS = 60 * 60_000;
// DeepSeek throttles per account by REQUESTS, not tokens: the first ~50 calls
// answer in ~1.7 s, sustained load queues every call for 30–60 s whatever the
// concurrency (measured 2026-09-11: 1 req/s with 40 in flight). A request
// with 10 regests takes as long as one with 1, so letters are packed.
const CONCURRENCY = Number(process.env.CLASSIFY_CONCURRENCY || 40);
// Netways enforces an account-wide rate limit ("429 Configured rate limit
// reached"): the test account sustains ~1.1 letters/s, about 26k tokens/min,
// whatever the concurrency (measured 2026-09-28; a full archive ~4.5 h). At
// 40 in flight every retry hit 429 and the job aborted; 8 plus the 429 wait holds.
const PROVIDER_MAX = { netways: Number(process.env.NETWAYS_CONCURRENCY || 8), "netways-qwen4": Number(process.env.NETWAYS_CONCURRENCY || 8) };
const BATCH = Number(process.env.CLASSIFY_BATCH || 10);
const REGEST_MAX_CHARS = 3000;
const GROUPS_MAX = 60;
const EXAMPLES_PER_LABEL = 3;
const NO_LABEL = "nicht_bestimmbar";
const STOP = new Set("der die das des dem den ein eine einer eines einem einen und oder in im auf zu zur zum von vom mit bei für an am ist sind wird werden ob oder als auch nicht eher mehr bzw zwischen dieser diesem dieses brief absender zeigt zeigen sich eine haltung".split(" "));
// The confirmation offer a tool result carries for the page (id, letters,
// minutes). A symbol key: the model never sees the id it could not use anyway.
export const CONFIRM = Symbol("confirm");
const normalizeWords = (t) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").split(" ").filter((w) => w.length >= 4 && !STOP.has(w)).map((w) => w.replace(/(en|er|es|em|e|s)$/, ""));

// records: the scope's records (guests: masked copies); scopeName names the
// cache dir (public | all). mask: applied to
// quotes before they leave (guests: references to non-public letters).
export function createClassifier({ records, scopeName = "public", dataDir, llms, fieldValues, embed = null, mask = (t) => t }) {
  // Cache identity: the set of models that may have labelled a letter.
  const model = llms.map((l) => l.model).sort().join("+");
  const root = path.join(dataDir, "classify");
  const dir = path.join(root, scopeName);
  const throughputFile = path.join(root, "throughput.json");
  const jobs = new Map(); // key -> { key, criterion, total, done, started, finished, error }
  const pending = new Map(); // id -> a run waiting for the visitor's confirmation

  const keyOf = (criterion, labels) =>
    createHash("sha1").update(JSON.stringify({ criterion, labels: labels.map((l) => [l.name, l.description]), model })).digest("hex").slice(0, 16);

  // The agent re-phrases the criterion on every question ("Zeigt der Absender
  // eine Haltung …" vs "Ist der Absender … bedacht"), and an exact-text key
  // would start the archive over each time. A cache whose label names are
  // the same and whose criterion shares most content words is the same
  // question: reuse the largest such cache instead of a new key.
  const words = (t) => new Set(normalizeWords(t));
  const jaccard = (a, b) => {
    const inter = [...a].filter((w) => b.has(w)).length;
    return inter / (new Set([...a, ...b]).size || 1);
  };
  // Label names differ between questions too ("versoehnlich" vs
  // "versoehnung_ausgleich"); labels are matched by their descriptions,
  // one-to-one, and the cache's own names are mapped to the new ones.
  // Every new label must find its own old label (by description); old
  // labels nobody claims (e.g. a "neutral" the agent dropped this time) map
  // to nicht_bestimmbar. New labels the old run did not have cannot be
  // served from that cache.
  // Label names are built from the same concept words ("versoehnlich",
  // "versoehnung_ausgleich"): a shared 6-letter stem between the two names
  // is the strongest signal; description overlap and (when the embedding
  // model is up) cosine similarity back it up.
  const stems = (name) => new Set(name.toLowerCase().split(/[^\p{L}]+/u).filter((w) => w.length >= 6).map((w) => w.slice(0, 6)));
  const cosine = (a, b) => {
    let d = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    return d / (Math.sqrt(na * nb) || 1);
  };
  async function safeEmbed(text) {
    if (!embed) return null;
    try { return await embed(text); } catch { return null; }
  }
  async function labelScore(t, m) {
    const nameHit = [...stems(t.name)].some((st) => stems(m.name).has(st));
    const j = jaccard(words(`${t.name} ${t.description}`), words(`${m.name} ${m.description}`));
    let c = 0;
    if (!nameHit && j < 0.2) {
      const [a, b] = await Promise.all([safeEmbed(`${t.name}: ${t.description}`), safeEmbed(`${m.name}: ${m.description}`)]);
      if (a && b) c = cosine(a, b);
    }
    return Math.max(nameHit ? 0.6 : 0, j, c >= 0.8 ? c : 0);
  }
  async function mapLabels(theirs, mine) {
    if (!theirs || theirs.length < mine.length) return null;
    const map = {};
    const used = new Set();
    for (const m of mine) {
      let best = null;
      for (const t of theirs) {
        if (used.has(t.name)) continue;
        const sc = await labelScore(t, m);
        if (!best || sc > best.sc) best = { name: t.name, sc };
      }
      if (!best || best.sc < 0.2) return null;
      used.add(best.name);
      map[best.name] = m.name;
    }
    for (const t of theirs) if (!used.has(t.name)) map[t.name] = NO_LABEL;
    return map;
  }
  async function criterionMatch(a, b) {
    if (jaccard(words(a), words(b)) >= 0.4) return true;
    const [ea, eb] = await Promise.all([safeEmbed(a), safeEmbed(b)]);
    return Boolean(ea && eb && cosine(ea, eb) >= 0.85);
  }
  async function resolveKey(criterion, labels) {
    const exact = keyOf(criterion, labels);
    if (existsSync(path.join(dir, `${exact}.jsonl`))) return { key: exact, map: null };
    if (!existsSync(dir)) return { key: exact, map: null };
    let best = null;
    for (const f of await readdir(dir)) {
      if (!f.endsWith(".meta.json")) continue;
      let meta;
      try { meta = JSON.parse(await readFile(path.join(dir, f), "utf8")); } catch { continue; }
      if (!(await criterionMatch(criterion, meta.criterion || ""))) continue;
      const map = await mapLabels(meta.labels, labels);
      if (!map) continue;
      const lines = existsSync(path.join(dir, `${meta.key}.jsonl`)) ? (await readFile(path.join(dir, `${meta.key}.jsonl`), "utf8")).split("\n").filter(Boolean).length : 0;
      if (!best || lines > best.lines) best = { key: meta.key, lines, map, labels: meta.labels, criterion: meta.criterion };
    }
    return best ? { key: best.key, map: best.map, labels: best.labels, criterion: best.criterion } : { key: exact, map: null };
  }

  async function readCache(key) {
    const file = path.join(dir, `${key}.jsonl`);
    const out = new Map();
    if (!existsSync(file)) return out;
    for (const line of (await readFile(file, "utf8")).split("\n")) {
      if (!line) continue;
      try {
        const d = JSON.parse(line);
        out.set(d.id, d);
      } catch {
        /* partial line from a crash — ignored, re-classified */
      }
    }
    return out;
  }

  function prompt(criterion, labels) {
    const list = [...labels.map((l) => `- "${l.name}": ${l.description}`), `- "${NO_LABEL}": nur wenn sich keines der Labels anwenden lässt (kein Regest-Wortlaut, der eines der Labels stützt).`].join("\n");
    return (
      `Du liest das editorische Regest (Zusammenfassung der Editoren) eines Briefs aus dem Briefarchiv der Theologenbriefwechsel (Südwesten des Reichs, 1550–1620). ` +
      `Beurteile AUSSCHLIESSLICH anhand des Regest-Wortlauts — kein eigenes historisches Wissen, keine Vermutung über den Absender.\n\n` +
      `Kriterium: ${criterion}\n\nMögliche Labels:\n${list}\n\n` +
      `Belege jedes Label mit einem wörtlichen Zitat aus dem jeweiligen Regest (höchstens 15 Wörter); Labels für eine Haltung/Tendenz brauchen das Zitat zwingend, sonst gilt "${NO_LABEL}". ` +
      `Wähle "${NO_LABEL}" nur, wenn wirklich kein Label passt.\n` +
      `Du erhältst mehrere Regesten, jedes mit seiner Brief-Nummer. Beurteile jedes für sich. ` +
      `Antworte NUR mit JSON: {"ergebnisse":[{"id":"<Brief-Nummer>","label":"<Label>","zitat":"<wörtlich aus dem Regest oder leer>"}, …]} — genau ein Eintrag pro Brief-Nummer, keine weiteren Felder.`
    );
  }

  // One request, several letters. Returns a Map id -> result for the letters
  // the model answered; missing ones are retried by the caller in a smaller
  // batch (a truncated JSON answer loses the tail, never the head).
  async function classifyMany(rs, system, allowed, llm) {
    const { client, model, extra } = llm;
    const user = rs
      .map(
        (r) =>
          `### Brief ${r.id}: ${r.long}\n` +
          (r.keywordSubjects?.length ? `Schlagworte der Editoren: ${r.keywordSubjects.slice(0, 12).join("; ")}\n` : "") +
          `Regest: ${r.regest.slice(0, REGEST_MAX_CHARS)}`
      )
      .join("\n\n");
    let lastErr;
    // Netways answers "429 Configured rate limit reached" for the whole
    // account once a short window is used up; it clears within a minute
    // (measured 2026-09-28), so 429s wait it out instead of failing letters.
    // 10 attempts (~2 min) still dropped 3,810 of 18,092 letters on the
    // Netways test account; 25 (~6 min) lets a batch outlast a busy stretch.
    for (let attempt = 0; attempt < 25; attempt++) {
      try {
        const completion = await client.chat.completions.create({
          ...extra,
          model,
          temperature: 0,
          max_tokens: 90 * rs.length + 100,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        });
        const parsed = JSON.parse(completion.choices[0]?.message?.content || "{}");
        const out = new Map();
        for (const e of Array.isArray(parsed.ergebnisse) ? parsed.ergebnisse : []) {
          const id = String(e?.id ?? "").trim();
          if (!rs.some((r) => String(r.id) === id) || out.has(id)) continue;
          let label = typeof e.label === "string" ? e.label.trim() : NO_LABEL;
          if (!allowed.has(label)) label = NO_LABEL;
          const zitat = typeof e.zitat === "string" ? e.zitat.trim().slice(0, 240) : "";
          // A label without a quote is kept but marked unproven: neutral
          // letters rarely have anything to quote, and forcing them to
          // nicht_bestimmbar inflated that bucket to ~50%. Shares and
          // examples only ever use proven labels.
          out.set(id, { id, label, zitat, belegt: label === NO_LABEL ? false : Boolean(zitat), model });
        }
        return out;
      } catch (err) {
        lastErr = err;
        if (err?.status !== 429 && attempt >= 2) break;
        const wait = err?.status === 429 ? Math.min(15000, 2000 * 2 ** attempt) * (0.75 + Math.random() / 2) : 1500 * (attempt + 1);
        await new Promise((res) => setTimeout(res, wait));
      }
    }
    throw lastErr;
  }

  // Classifies `todo` (record indices) into the cache file; shared by the
  // synchronous path and the background job.
  async function runBatch(key, todo, criterion, labels, job) {
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `${key}.jsonl`);
    const system = prompt(criterion, labels);
    const allowed = new Set([...labels.map((l) => l.name), NO_LABEL]);
    const groups = [];
    for (let k = 0; k < todo.length; k += BATCH) groups.push(todo.slice(k, k + BATCH).map((i) => records[i]));
    let g = 0;
    let failures = 0;
    const handle = async (rs, llm) => {
      try {
        const got = await classifyMany(rs, system, allowed, llm);
        const lines = rs.filter((r) => got.has(String(r.id))).map((r) => JSON.stringify(got.get(String(r.id))));
        if (lines.length) await appendFile(file, lines.join("\n") + "\n");
        const missing = rs.filter((r) => !got.has(String(r.id)));
        if (job) job.done += rs.length - missing.length;
        // Answer lost some letters (truncated JSON, dropped id): halve and retry.
        if (missing.length && rs.length > 1) {
          const half = Math.ceil(missing.length / 2);
          await handle(missing.slice(0, half), llm);
          if (missing.length > half) await handle(missing.slice(half), llm);
        } else if (missing.length) {
          failures += missing.length;
          if (job) job.done += missing.length;
        }
      } catch (err) {
        failures += rs.length;
        if (job) job.done += rs.length;
        if (failures > 200 && failures > job?.done * 0.3) throw err; // the provider is down, not one bad batch
      }
    };
    // Workers are bound round-robin to the providers in the pool; each
    // provider serialises its own requests, so the pool adds up.
    const slots = [];
    const perProvider = {};
    for (let k = 0; k < CONCURRENCY; k++) {
      const llm = llms[k % llms.length];
      if ((perProvider[llm.provider] || 0) >= (PROVIDER_MAX[llm.provider] ?? Infinity)) continue;
      perProvider[llm.provider] = (perProvider[llm.provider] || 0) + 1;
      slots.push(llm);
    }
    const worker = async (llm) => {
      while (g < groups.length) await handle(groups[g++], llm);
    };
    await Promise.all(slots.slice(0, groups.length).map(worker));
    return failures;
  }

  // Measured letters per second of this model (classify/throughput.json).
  async function rate() {
    try {
      const r = JSON.parse(await readFile(throughputFile, "utf8"))[model];
      if (r?.lettersPerSecond > 0) return { lettersPerSecond: r.lettersPerSecond, measured: r.measuredAt, letters: r.letters };
    } catch { /* no measurement yet */ }
    return { lettersPerSecond: Number(process.env.CLASSIFY_RATE) || DEFAULT_RATES[model] || DEFAULT_RATE, measured: null };
  }
  async function recordRate(job) {
    const secs = (Date.parse(job.finished) - Date.parse(job.started)) / 1000;
    if (job.error || job.done < ESTIMATE_AFTER || !(secs > 0)) return;
    let all = {};
    try { all = JSON.parse(await readFile(throughputFile, "utf8")); } catch { /* first one */ }
    all[model] = { lettersPerSecond: Number((job.done / secs).toFixed(2)), letters: job.done, seconds: Math.round(secs), measuredAt: job.finished };
    await mkdir(root, { recursive: true });
    await writeFile(throughputFile, JSON.stringify(all, null, 1));
  }
  const minutesFor = (n, lettersPerSecond) => Math.max(1, Math.round(n / lettersPerSecond / 60));

  function launch(key, todo, criterion, labels, runCriterion, runLabels) {
    const job = { key, criterion, total: todo.length, done: 0, started: new Date().toISOString(), finished: null, error: null };
    jobs.set(key, job);
    runBatch(key, todo, runCriterion, runLabels, job)
      .then(() => { job.finished = new Date().toISOString(); })
      .catch((err) => { job.finished = new Date().toISOString(); job.error = String(err?.message || err); })
      .then(() => recordRate(job))
      .catch((err) => console.warn(`classify throughput not recorded: ${err.message}`));
    return job;
  }

  // Starts a run the visitor confirmed (classify() returned it as
  // `bestaetigung`). Refused when the offer expired, the same run is going
  // already, or another background job holds the provider's budget.
  async function start(id) {
    const p = pending.get(id);
    if (!p || p.expires < Date.now()) {
      pending.delete(id);
      return { error: "expired", message: "Dieses Angebot ist abgelaufen. Bitte stellen Sie die Frage erneut." };
    }
    const running = [...jobs.values()].find((j) => !j.finished);
    if (running) {
      return running.key === p.key
        ? { job: running }
        : { error: "busy", message: `Es läuft bereits eine archivweite Auswertung („${running.criterion.slice(0, 80)}“, ${running.done} von ${running.total} Briefen). Bitte warten Sie, bis sie fertig ist.` };
    }
    pending.delete(id);
    const cache = await readCache(p.key);
    const todo = p.todo.filter((i) => !cache.has(String(records[i].id)));
    if (!todo.length) return { job: null, message: "Alle Briefe sind bereits ausgewertet. Stellen Sie die Frage erneut." };
    if (!existsSync(path.join(dir, `${p.key}.meta.json`))) {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, `${p.key}.meta.json`), JSON.stringify({ key: p.key, criterion: p.runCriterion, labels: p.runLabels, model, group_by: p.group_by, started: new Date().toISOString() }, null, 1));
    }
    return { job: launch(p.key, todo, p.criterion, p.labels, p.runCriterion, p.runLabels) };
  }

  function aggregate(cache, indices, labels, groupBy, minLetters, toNew = (x) => x, sortBy = "count") {
    const labelNames = [...labels.map((l) => l.name), NO_LABEL];
    const totals = Object.fromEntries(labelNames.map((n) => [n, 0]));
    const unproven = {};
    const groups = new Map();
    let classified = 0;
    for (const i of indices) {
      const r = records[i];
      const raw = cache.get(String(r.id));
      if (!raw) continue;
      const c = { ...raw, label: labelNames.includes(toNew(raw.label)) ? toNew(raw.label) : NO_LABEL };
      const proven = c.label !== NO_LABEL && (raw.belegt ?? Boolean(raw.zitat));
      classified++;
      totals[c.label] = (totals[c.label] || 0) + 1;
      if (c.label !== NO_LABEL && !proven) unproven[c.label] = (unproven[c.label] || 0) + 1;
      for (const g of new Set(fieldValues(r, groupBy))) {
        let entry = groups.get(g);
        if (!entry) groups.set(g, (entry = { wert: g, briefe: 0, bestimmbar: 0, labels: Object.fromEntries(labelNames.map((n) => [n, 0])), beispiele: {} }));
        entry.briefe++;
        entry.labels[c.label]++;
        if (proven) {
          entry.bestimmbar++;
          const ex = (entry.beispiele[c.label] ||= []);
          if (ex.length < EXAMPLES_PER_LABEL) ex.push({ id: String(r.id), datum: r.dateDisplay || r.dateIso, zitat: mask(c.zitat) });
        }
      }
    }
    const rows = [...groups.values()]
      .filter((g) => g.bestimmbar >= minLetters)
      .map((g) => ({
        ...g,
        anteile: Object.fromEntries(labels.map((l) => [l.name, g.bestimmbar ? Number((g.labels[l.name] / g.bestimmbar).toFixed(2)) : 0])),
      }))
      .sort((a, b) => b.bestimmbar - a.bestimmbar);
    // "Which authors are MORE reconciliatory" is a question about shares,
    // not volume: sort by the share of the asked-for label, ties by volume.
    if (sortBy !== "count" && labels.some((l) => l.name === sortBy)) {
      rows.sort((a, b) => b.anteile[sortBy] - a.anteile[sortBy] || b.bestimmbar - a.bestimmbar);
    }
    return { classified, totals, unproven, gruppen_gesamt: rows.length, gruppen: rows.slice(0, GROUPS_MAX) };
  }

  // maxNew: how many uncached regests this call may read (guests:
  // CLASSIFY_PUBLIC_MAX). confirm: a logged-in visitor; a set larger than
  // SYNC_MAX is not started but offered for confirmation (start()).
  async function classify({ criterion, labels, indices, group_by = "sender", min_letters = 5, sort_by = "count", wait = true, maxNew = CLASSIFY_PUBLIC_MAX, confirm = false }) {
    if (!criterion || typeof criterion !== "string") return { error: "criterion fehlt" };
    if (!Array.isArray(labels) || labels.length < 2 || labels.length > 5 || !labels.every((l) => l && typeof l.name === "string" && typeof l.description === "string")) {
      return { error: "labels: 2–5 Einträge mit name und description nötig" };
    }
    labels = labels
      .map((l) => ({ name: l.name.trim().replace(/\s+/g, "_").toLowerCase(), description: l.description.trim() }))
      .filter((l) => l.name !== NO_LABEL && !/^(neutral|unklar|unbestimmt|keine)$/.test(l.name)); // always present implicitly
    if (labels.length < 2) return { error: "mindestens 2 inhaltliche Labels nötig (nicht_bestimmbar gibt es immer zusätzlich)" };
    const resolved = await resolveKey(criterion, labels);
    const { key, map } = resolved;
    const toNew = map ? (x) => map[x] ?? x : (x) => x;
    // A reused cache keeps ITS label scheme and criterion for every further
    // letter (one prompt for the whole file); the agent's names are only
    // applied when reading. Mixing schemes — a 2-label re-ask continuing a
    // 3-label cache — turned every "neutral" letter into nicht_bestimmbar.
    const runLabels = map ? resolved.labels : labels;
    const runCriterion = map ? resolved.criterion : criterion;
    const scope = indices.filter((i) => !records[i].regestSynthetic);
    const withoutRegest = indices.length - scope.length;
    const cache = await readCache(key);
    const todo = scope.filter((i) => !cache.has(String(records[i].id)));

    let job = jobs.get(key);
    let status = "fertig";
    let partial = false;
    let offer = null;
    // A logged-in visitor's archive-wide run: never started by the model.
    // The cache answers what it can (a cache over PARTIAL_MIN of the scope
    // as a partial result); the rest is offered with its size and time.
    const busyWith = [...jobs.values()].find((j) => !j.finished && j.key !== key);
    if (confirm && todo.length > SYNC_MAX && !(job && !job.finished) && !busyWith) {
      const { lettersPerSecond } = await rate();
      const id = randomUUID();
      for (const [k, v] of pending) if (v.expires < Date.now()) pending.delete(k);
      pending.set(id, { key, todo, criterion, labels, runCriterion, runLabels, group_by, expires: Date.now() + PENDING_TTL_MS });
      offer = { id, key, briefe: todo.length, minuten: minutesFor(todo.length, lettersPerSecond), kriterium: criterion, ergaenzung: todo.length < scope.length };
      const cached = scope.length - todo.length;
      if (!scope.length || cached / scope.length < PARTIAL_MIN) {
        return {
          status: "bestaetigung_noetig",
          kriterium: criterion,
          briefe_im_umfang: indices.length,
          regesten_im_umfang: scope.length,
          klassifiziert: cached,
          neu_zu_lesen: todo.length,
          geschaetzte_dauer_min: offer.minuten,
          gruppen_gesamt: 0,
          hinweis:
            `Nicht gestartet: Diese Auswertung müsste ${todo.length} Regesten neu lesen, das dauert etwa ${offer.minuten} Minuten. ` +
            `Sie startet erst, wenn der Nutzer unter deiner Antwort auf „Auswertung starten“ klickt. Sage das in zwei Sätzen mit diesen beiden Zahlen ` +
            `und dass das Ergebnis danach auf dieselbe Frage hin sofort kommt. Rufe classify_letters für diese Frage nicht noch einmal auf und nenne keine Werkzeugnamen.`,
          [CONFIRM]: offer,
        };
      }
      partial = true;
    }
    if (confirm && todo.length > SYNC_MAX && busyWith && (scope.length - todo.length) / (scope.length || 1) >= PARTIAL_MIN) partial = true;
    if (todo.length > maxNew && !partial && !(job && !job.finished)) {
      const cached = scope.length - todo.length;
      if (!scope.length || cached / scope.length < PARTIAL_MIN) {
        return {
          status: "nicht_verfuegbar",
          kriterium: criterion,
          briefe_im_umfang: indices.length,
          regesten_im_umfang: scope.length,
          klassifiziert: cached,
          gruppen_gesamt: 0,
          hinweis:
            `Nicht ausgeführt: Diese Auswertung müsste ${todo.length} Regesten neu lesen; die öffentliche Version liest höchstens ${maxNew} pro Frage. ` +
            `Wenn die Frage es zulässt, rufe classify_letters noch einmal mit einem filter auf, der höchstens ${maxNew} Briefe mit Regest übrig lässt ` +
            `(z.B. sender, year_from/year_to, subject). Sonst sage in einem Satz, dass diese archivweite Auswertung in der öffentlichen Version ` +
            `nicht verfügbar ist, und wie man die Frage eingrenzen kann (Absender, Zeitraum, Thema). Nenne keine Werkzeugnamen.`,
        };
      }
      partial = true; // the cache answers; the letters it lacks are stated below
    }
    const otherRunning = [...jobs.values()].find((j) => !j.finished && j.key !== key);
    if (!partial && todo.length && otherRunning && todo.length > SYNC_MAX) {
      // The account-wide request budget is the bottleneck: a second archive-
      // wide job would only halve both. Report and let the first finish.
      return {
        status: "warte",
        kriterium: criterion,
        hinweis: `Ein anderer Hintergrundauftrag läuft bereits (${otherRunning.done}/${otherRunning.total}: „${otherRunning.criterion.slice(0, 80)}“). Kein zweiter gestartet — nicht mit Varianten des Kriteriums erneut aufrufen; dieselbe Frage später erneut stellen.`,
        briefe_im_umfang: indices.length,
        klassifiziert: 0,
      };
    }
    if (!partial && todo.length && !(job && !job.finished)) {
      if (todo.length <= SYNC_MAX && wait) {
        const failures = await runBatch(key, todo, runCriterion, runLabels, null);
        if (failures) status = `fertig (${failures} Briefe wegen API-Fehlern nicht klassifiziert)`;
      } else {
        job = launch(key, todo, criterion, labels, runCriterion, runLabels);
      }
      if (!existsSync(path.join(dir, `${key}.meta.json`))) {
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, `${key}.meta.json`), JSON.stringify({ key, criterion, labels, model, group_by, started: new Date().toISOString() }, null, 1));
      }
    }
    // Re-read whenever letters were missing: a finished earlier job for the
    // same key must not hide the ones just filled in synchronously.
    const fresh = todo.length && !partial ? await readCache(key) : cache;
    if (job && !job.finished) status = "laeuft";
    if (partial) status = "teilweise";
    const sortKey = sort_by && sort_by !== "count" ? sort_by.trim().replace(/\s+/g, "_").toLowerCase() : "count";
    const agg = aggregate(fresh, scope, labels, group_by, min_letters, toNew, sortKey);
    const remaining = scope.length - agg.classified;
    const jobRate = job && job.done ? job.done / ((Date.now() - Date.parse(job.started)) / 1000) : 0;
    return {
      status,
      kriterium: criterion,
      labels,
      gruppiert_nach: group_by,
      briefe_im_umfang: indices.length,
      ohne_regest_nicht_klassifizierbar: withoutRegest,
      klassifiziert: agg.classified,
      ausstehend: remaining,
      ...(status === "laeuft"
        ? { hinweis: `Hintergrundauftrag läuft (${job.done}/${job.total}${jobRate && job.done >= ESTIMATE_AFTER ? `, ~${Math.max(1, Math.round(remaining / jobRate / 60))} min`: ""}). Die Zahlen unten sind ein ZWISCHENSTAND über ${agg.classified} Briefe — das in der Antwort sagen; dieselbe Frage später erneut stellen liefert das vollständige Ergebnis. classify_letters in dieser Antwort nicht noch einmal aufrufen (das liefert nichts Neues), sondern jetzt antworten.` }
        : status === "teilweise" && offer
          ? { hinweis: `Ergebnis aus dem Cache über ${agg.classified} von ${scope.length} Briefen mit Regest; ${remaining} Regesten (neu, geändert oder interne Briefe) sind noch nicht ausgewertet. In der Antwort sagen, dass die Zahlen ${agg.classified} Briefe umfassen, und in einem Satz, dass der Nutzer die fehlenden ${remaining} Regesten unter der Antwort mit „Auswertung starten“ ergänzen lassen kann (etwa ${offer.minuten} Minuten). Labels beruhen ausschließlich auf dem Regest-Wortlaut. classify_letters für diese Frage nicht noch einmal aufrufen.` }
        : status === "teilweise"
          ? { hinweis: `Ergebnis aus dem Cache über ${agg.classified} von ${scope.length} Briefen mit Regest; ${remaining} neuere oder geänderte Regesten sind in der öffentlichen Version noch nicht ausgewertet. In der Antwort sagen, dass die Zahlen ${agg.classified} Briefe umfassen. Labels beruhen ausschließlich auf dem Regest-Wortlaut.` }
          : { hinweis: "Labels beruhen ausschließlich auf dem Regest-Wortlaut; jedes Label ist mit einem Zitat belegt. Anteile beziehen sich auf die bestimmbaren Briefe der Gruppe." }),
      verteilung_gesamt: agg.totals,
      davon_ohne_zitat_nicht_belegt: agg.unproven,
      hinweis_belege: "bestimmbar und Anteile zählen nur Labels mit Regest-Zitat; Labels ohne Zitat stehen in davon_ohne_zitat_nicht_belegt.",
      mindestens_bestimmbare_briefe_pro_gruppe: min_letters,
      sortiert_nach: sortKey === "count" ? "Zahl bestimmbarer Briefe" : `Anteil ${sortKey} (dann Zahl bestimmbarer Briefe)`,
      gruppen_gesamt: agg.gruppen_gesamt,
      gruppen: agg.gruppen,
      ...(offer ? { [CONFIRM]: offer } : {}),
    };
  }

  const list = () => [...jobs.values()].map((j) => ({ ...j, rate: j.done && !j.finished ? Number((j.done / ((Date.now() - Date.parse(j.started)) / 1000)).toFixed(1)) : undefined }));

  return { classify, start, jobs: list, rate, SYNC_MAX, maxNew: CLASSIFY_PUBLIC_MAX, scope: scopeName };
}
