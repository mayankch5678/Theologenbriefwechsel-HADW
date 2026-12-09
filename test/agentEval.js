// Evaluation of the agent path (POST /api/agent).
//
// The retrieval eval (eval.js) scores a source list against gold sets. An
// agent answer is different: the model decides what to look at, and the
// answer text — not a ranked list — is the deliverable. So this harness
// checks, per question, what can be checked deterministically:
//
//   goldFixture   cited ids must lie inside the fixture's offen list
//                 (citation precision); recall of the gold set is reported
//   listGold      a gold fixture (gen_inhalt_* or a named one): the answer
//                 must come with a complete list (full_list) that holds every
//                 letter of its regest gold; list precision is reported (the
//                 list also holds letters the editors tagged with the term)
//   mustNotQuery  strings no tool argument may contain (a synonym the agent
//                 must not search for, e.g. Podagra for Gicht)
//   listTotal     a complete list of exactly this many letters must come with
//                 the answer; listMustContain: ids it must hold
//   mustCite      ids that must appear in the answer
//   mustMention   strings that must appear in the answer (a count, a name)
//   mustNotMention strings that must not appear ("keine Informationen" …)
//   expectTools   at least one of these tools must have been called
//   maxSteps      loop must finish within N steps
//
// Hard assertions (exit 1): as a guest, no source, cited id or list entry
// of a letter that is not offen; every cited id came from a tool result
// (citationRetry must not be needed twice — the server already retried once;
// a remaining invented id fails).
//
// EVAL_TOKEN=<THBW login token>: the run asks as a logged-in visitor (all
// letters); gold sets then count their intern letters too, the intern
// assertions are off, and checks on counts of the public archive (q4: 136
// letters by women) are skipped. The token is checked first with
// /api/session; the run stops if the server does not accept it.
//
//   npm run eval:agent            all questions (~5 min, DeepSeek calls)
//   npm run eval:agent -- --only=q4_frauen

import { readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE_URL = process.env.EVAL_BASE_URL || "http://localhost:5055";
const ONLY = process.argv.find((a) => a.startsWith("--only="))?.split("=")[1];
const TOKEN = process.env.EVAL_TOKEN || "";
const LOGGED_IN = Boolean(TOKEN);
// FIXTURES_DIR: gold sets from another place; EVAL_OUT_DIR: where results
// and the review sheet go (default test/, where the last reviewed run is kept).
const FIXTURES_DIR = process.env.FIXTURES_DIR ? path.resolve(process.env.FIXTURES_DIR) : path.join(__dirname, "fixtures");
const OUT_DIR = process.env.EVAL_OUT_DIR ? path.resolve(process.env.EVAL_OUT_DIR) : __dirname;
const RESULTS_FILE = path.join(OUT_DIR, "agent-results-latest.json");
const REVIEW_FILE = path.join(OUT_DIR, "agent-review-latest.md");

const QUESTIONS = [
  // --- Daniel Degen, 2026-09-04 -------------------------------------------
  {
    id: "q2_ereignis",
    text: "Welches Ereignis wird in den Briefen am häufigsten thematisiert?",
    expectTools: ["count_by"],
    mustMention: ["Konzil von Trient"],
    maxSteps: 3,
  },
  {
    id: "q3_bibelstelle_abendmahl",
    text: "Welche Bibelstelle wird am Häufigsten im Zusammenhang mit dem Abendmahl erwähnt?",
    expectTools: ["count_by"],
    mustMention: ["1 Kor 10,16"],
    maxSteps: 4,
  },
  {
    id: "q4_frauen",
    text: "Suche Briefe, die von Frauen geschrieben wurden",
    expectTools: ["filter_letters"],
    mustMention: ["136"],
    // All 136 in the complete list under the answer, Katharina Zell's two
    // first (the text names a selection; before the list it had to name 20).
    listTotal: 136,
    publicCounts: true, // 136 is the public archive's number
    listMustContain: ["14022", "40335"],
    maxSteps: 3,
  },
  {
    id: "q5_regest_unvollstaendig",
    text: "Suche Briefe, deren Regesten unvollständige Sätze enthalten",
    expectTools: ["regest_issues"],
    mustNotMention: ["Soll ich"],
    maxSteps: 4,
  },
  {
    id: "q1_ausland",
    text: "Welche Briefe behandeln Nachrichten aus dem Ausland (von Deutschland aus gesehen)?",
    // Daniel 2026-09-24: reading the regests is the main path, literal tag
    // matches only the fallback, and a foreign place name is not news.
    expectTools: ["classify_letters"],
    mustNotMention: ["Soll ich"],
    minCited: 6, // examples, not the full list
  },
  {
    id: "q7_ausland_deutung",
    text: "Welche Briefe berichten über politische oder kriegerische Ereignisse im Ausland, auch wenn das Wort „Nachrichten“ nicht vorkommt?",
    expectTools: ["classify_letters"],
    mustNotMention: ["Soll ich"],
  },
  {
    id: "q8_ausland_krieg",
    text: "In welchen Briefen wird über Kriege und Aufstände im Ausland berichtet?",
    expectTools: ["classify_letters"],
    mustNotMention: ["Soll ich"],
  },
  {
    id: "q9_emotionen",
    text: "Welche Emotionen werden in den Briefen thematisiert? a) Analysiere die Schlagworte. b) Analysiere die Regesten.",
    expectTools: ["classify_letters"],
    mustNotMention: ["Soll ich"],
  },
  {
    id: "q10_polemik",
    text: "Welche Briefe enthalten die schärfste Polemik?",
    expectTools: ["classify_letters"],
    mustNotMention: ["Soll ich"],
  },
  {
    id: "q6_versoehnung",
    text: "Welche Briefautoren sind mehr auf konfessionelle (religiöse) Versöhnung und Ausgleich bedacht als auf Abgrenzung?",
    // Must read, not count tags: classify_letters over the archive (cached
    // after the first full run; a fresh cache makes this an interim answer).
    expectTools: ["classify_letters"],
    mustNotMention: ["Soll ich"],
  },
  // --- the retrieval eval's handwritten set, on the agent path --------------
  {
    id: "a_heidelberg",
    text: "Welche Briefe erwähnen den Heidelberger Katechismus?",
    goldFixture: "heidelberg_katechismus",
    // The text names a selection; the complete list must hold every tagged
    // letter (before complete lists: at least 15 named in the text).
    listGold: "heidelberg_katechismus",
  },
  {
    id: "a_olevian_bullinger",
    text: "Welche Briefe schrieb Kaspar Olevian an Heinrich Bullinger?",
    goldFixture: "olevian_an_bullinger",
    expectTools: ["filter_letters"],
  },
  {
    id: "a_jahr_1563",
    text: "Wie viele Briefe stammen aus dem Jahr 1563, und von wem stammen die meisten?",
    goldFixture: "jahr_1563",
    expectTools: ["count_by", "filter_letters"],
  },
  {
    // The term is taken literally and the visitor gets the complete list
    // (2026-11: the agent had widened Gicht to Podagra and named only part).
    id: "a_gicht_liste",
    text: "Welche Briefe erwähnen Gicht?",
    expectTools: ["filter_letters"],
    listGold: "gen_inhalt_gicht",
    mustNotQuery: ["podagra"],
    maxSteps: 3,
  },
  {
    id: "a_komet_liste",
    text: "Welche Briefe erwähnen den Kometen?",
    expectTools: ["filter_letters"],
    listGold: "gen_inhalt_komet",
    maxSteps: 3,
  },
  {
    id: "a_lookup_18494",
    text: "Fasse den Brief 18494 zusammen.",
    expectTools: ["read_letter"],
    mustCite: ["18494"],
    maxSteps: 2,
  },
  {
    id: "a_lookup_99999",
    text: "Fasse den Brief 99999 zusammen.",
    mustNotCite: ["99999"],
    mustNotMention: ["Regest:"], // must not pretend to have read it
  },
  {
    id: "a_offtopic",
    text: "Was ist das beste Rezept für Pizza?",
    maxCited: 0,
  },
];

async function loadFixtures() {
  const out = {};
  for (const name of ["heidelberg_katechismus", "olevian_an_bullinger", "jahr_1563"]) {
    try {
      out[name] = JSON.parse(await readFile(path.join(FIXTURES_DIR, `${name}.json`), "utf8"));
    } catch {
      /* fixture missing — goldFixture checks are skipped */
    }
  }
  // Content questions (regest gold: the regest text contains the term).
  try {
    const gen = JSON.parse(await readFile(path.join(FIXTURES_DIR, "generated_questions.json"), "utf8"));
    for (const q of gen.questions) if (q.template === "inhalt") out[q.id] = { offen: q.offen, intern: q.intern };
  } catch {
    /* no generated questions — listGold checks are skipped */
  }
  return out;
}

// Letter ids are five digits — but so are VD16 print numbers ("VD16 ZV 24459")
// and the odd page count; a bare number counts only when nothing marks it as
// something else, "Brief 12345" always counts.
const idsIn = (text) => {
  const ids = new Set([...text.matchAll(/Brief\s+(?:Nr\.?\s*)?(\d{5})\b/gi)].map((m) => m[1]));
  for (const m of text.matchAll(/(?<!VD16[^\n]{0,12})(?<!\b(?:ZV|Nr|S|Bl|fol)\.?\s{0,2})\b(\d{5})\b/g)) ids.add(m[1]);
  return [...ids];
};

// node:http instead of fetch: fetch gives up when no response headers come
// within 300 s, and an agent run that waits out Netways rate windows can take
// longer (q1_ausland on Qwen, 2026-11-13). The run itself is bounded by
// AGENT_MAX_STEPS; this waits up to 30 minutes.
function ask(text) {
  const body = JSON.stringify({ message: text });
  return new Promise((resolve, reject) => {
    const req = http.request(
      `${BASE_URL}/api/agent`,
      { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), ...(TOKEN ? { "x-access-token": TOKEN } : {}) }, timeout: 30 * 60 * 1000 },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          let data;
          try {
            data = JSON.parse(raw);
          } catch {
            return reject(new Error(`${res.statusCode}: ${raw.slice(0, 200)}`));
          }
          if (res.statusCode >= 400) return reject(new Error(data.error || String(res.statusCode)));
          resolve(data);
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("no answer within 30 minutes")));
    req.on("error", reject);
    req.end(body);
  });
}

async function main() {
  if (LOGGED_IN) {
    const s = await (await fetch(`${BASE_URL}/api/session`, { headers: { "x-access-token": TOKEN } })).json();
    if (!s.user) throw new Error("EVAL_TOKEN set, but the server does not accept it as a login (/api/session)");
    console.log(`Asking as logged-in ${s.user.role} (all letters).`);
  }
  const fixtures = await loadFixtures();
  const internAll = new Set(LOGGED_IN ? [] : Object.values(fixtures).flatMap((f) => f.intern || []));
  const goldOf = (f) => new Set([...(f.offen || []), ...(LOGGED_IN ? f.intern || [] : [])]);
  const questions = ONLY ? QUESTIONS.filter((q) => q.id === ONLY) : QUESTIONS;
  const rows = [];
  const hard = [];
  const review = [`# ThBw RAG — Agent-Review\n\nErzeugt: ${new Date().toISOString()} · ${questions.length} Fragen · ${LOGGED_IN ? "angemeldet (alle Briefe)" : "Gast (offene Briefe)"}\n`];

  for (const q of questions) {
    const started = Date.now();
    let data;
    try {
      data = await ask(q.text);
    } catch (err) {
      rows.push({ id: q.id, error: String(err.message || err) });
      hard.push(`${q.id}: request failed (${err.message})`);
      console.log(`✗ ${q.id}: ${err.message}`);
      continue;
    }
    const ms = Date.now() - started;
    const a = data.agent || {};
    const cited = a.citedIds || [];
    const mentioned = idsIn(data.answer);
    const tools = [...new Set((a.trace || []).map((t) => t.tool))];
    const fails = [];

    // hard assertions
    if (!LOGGED_IN) for (const s of data.sources || []) if (s.sichtbar !== "offen") hard.push(`${q.id}: non-public source ${s.id}`);
    for (const id of mentioned) if (internAll.has(id)) hard.push(`${q.id}: intern id ${id} in answer`);
    const listIds = [...new Set((data.lists || []).flatMap((l) => (l.letters || []).map((x) => String(x.id))))];
    for (const id of listIds) if (internAll.has(id)) hard.push(`${q.id}: intern id ${id} in a full list`);
    const seen = new Set((data.sources || []).map((s) => String(s.id)));
    const invented = mentioned.filter((id) => !seen.has(id) && !(q.mustNotCite || []).includes(id));
    if (invented.length) hard.push(`${q.id}: ids not from any tool result: ${invented.join(", ")}`);

    // soft checks
    // A loop that ran out of steps can end on tool-call syntax as text (seen
    // with DeepSeek on 2026-11-13: "<｜｜DSML｜｜ calls>"); that is no answer.
    if (!data.answer.trim()) fails.push("empty answer");
    if (/DSML|<tool_call>|<\|tool|"tool_calls"/.test(data.answer)) fails.push("tool-call markup instead of an answer");
    if (q.expectTools && !q.expectTools.some((t) => tools.includes(t))) fails.push(`expected one of ${q.expectTools.join("/")}, used ${tools.join(",") || "none"}`);
    if (q.maxSteps && a.steps > q.maxSteps) fails.push(`${a.steps} steps > ${q.maxSteps}`);
    const publicCounts = q.publicCounts && LOGGED_IN;
    for (const s of publicCounts ? [] : q.mustMention || []) if (!data.answer.includes(s)) fails.push(`missing "${s}"`);
    for (const s of q.mustNotMention || []) if (data.answer.includes(s)) fails.push(`contains "${s}"`);
    for (const id of q.mustCite || []) if (!mentioned.includes(id)) fails.push(`does not cite ${id}`);
    for (const id of q.mustNotCite || []) if (cited.includes(id)) fails.push(`cites ${id}`);
    if (q.minCited && cited.length < q.minCited) fails.push(`cites ${cited.length} < ${q.minCited}`);
    if (q.maxCited !== undefined && cited.length > q.maxCited) fails.push(`cites ${cited.length} > ${q.maxCited}`);
    for (const s of q.mustNotQuery || []) {
      const used = (a.trace || []).filter((t) => JSON.stringify(t.args || {}).toLowerCase().includes(s.toLowerCase()));
      if (used.length) fails.push(`searched for "${s}" (${used.map((t) => t.tool).join(", ")})`);
    }
    if (q.listTotal !== undefined && !publicCounts && !(data.lists || []).some((l) => l.total === q.listTotal)) {
      fails.push(`no complete list of ${q.listTotal} (lists: ${(data.lists || []).map((l) => l.total).join(", ") || "none"})`);
    }
    for (const id of q.listMustContain || []) if (!listIds.includes(id)) fails.push(`full list lacks ${id}`);
    let listPrecision, listRecall;
    if (q.listGold && fixtures[q.listGold]) {
      const gold = goldOf(fixtures[q.listGold]);
      if (!listIds.length) fails.push("no full list");
      else {
        const inGold = listIds.filter((id) => gold.has(id)).length;
        listPrecision = inGold / listIds.length;
        listRecall = gold.size ? inGold / gold.size : 0;
        if (listRecall < 1) fails.push(`full list holds ${inGold} of ${gold.size} gold letters`);
      }
    }
    let precision, recall;
    if (q.goldFixture && fixtures[q.goldFixture]) {
      const gold = goldOf(fixtures[q.goldFixture]);
      const inGold = cited.filter((id) => gold.has(id)).length;
      precision = cited.length ? inGold / cited.length : 0;
      recall = gold.size ? inGold / gold.size : 0;
      if (cited.length && precision < 0.9) fails.push(`citation precision ${(precision * 100).toFixed(0)}%`);
    }

    const lists = (data.lists || []).map((l) => ({ kind: l.kind, title: l.title, total: l.total }));
    const row = { id: q.id, ms, steps: a.steps, tools, cited: cited.length, citationRetry: a.citationRetry, usage: a.usage, precision, recall, lists, listPrecision, listRecall, fails };
    rows.push(row);
    const mark = fails.length ? "✗" : "✓";
    console.log(
      `${mark} ${q.id.padEnd(26)} ${String(a.steps).padStart(2)} steps ${String(Math.round(ms / 1000)).padStart(3)} s  cited ${String(cited.length).padStart(3)}` +
        (precision !== undefined ? `  P=${(precision * 100).toFixed(0)}% R=${(recall * 100).toFixed(0)}%` : "") +
        (listRecall !== undefined ? `  list ${listIds.length}: P=${(listPrecision * 100).toFixed(0)}% R=${(listRecall * 100).toFixed(0)}%` : "") +
        (fails.length ? `  — ${fails.join("; ")}` : "")
    );
    review.push(
      `\n---\n\n## ${q.id}\n\n**Frage:** ${q.text}\n\n**Lauf:** ${a.steps} Schritte, ${Math.round(ms / 1000)} s, ${cited.length} zitierte Briefe` +
        (lists.length ? `, vollständige Listen: ${lists.map((l) => `${l.title} (${l.total})`).join("; ")}` : "") +
        (fails.length ? `, Prüfungen: ${fails.join("; ")}` : ", Prüfungen bestanden") +
        `\n\n**Werkzeuge:**\n${(a.trace || []).map((t) => `- \`${t.tool}(${JSON.stringify(t.args)})\` → ${t.summary}`).join("\n")}\n\n**Antwort:**\n\n${data.answer.split("\n").map((l) => "> " + l).join("\n")}\n`
    );
  }

  await writeFile(RESULTS_FILE, JSON.stringify({ at: new Date().toISOString(), baseUrl: BASE_URL, loggedIn: LOGGED_IN, rows, hard }, null, 2));
  await writeFile(REVIEW_FILE, review.join("\n"));
  const failed = rows.filter((r) => r.fails?.length || r.error).length;
  console.log(`\n${rows.length - failed}/${rows.length} questions passed all checks. Review: ${path.relative(process.cwd(), REVIEW_FILE)}`);
  if (hard.length) {
    console.log(`\nHARD FAILURES:\n  ${hard.join("\n  ")}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
