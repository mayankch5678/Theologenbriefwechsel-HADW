// Anonymous usage statistics from the agent log (server/agentLog.js), for the
// project lead: questions per day and week, logged-in visitors vs guests,
// the tools used, the letters cited most often. The log holds no account,
// address or answer, so neither does this summary.
//
//   npm run stats                         LOG_DIR/agent-log.jsonl, every entry
//   npm run stats -- --days=30            the last 30 days only
//   npm run stats -- --file=<path>        another log (e.g. a rotated one)
//   npm run stats -- --json               the same numbers as JSON
//
// Entries written before 2026-12-09 have no `loggedIn` field and only a count
// of cited letters; they are counted as "unknown" and left out of the list
// of cited letters.

import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { LOG_DIR } from "../server/config.js";

const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const FILE = path.resolve(arg("file") || path.join(LOG_DIR, "agent-log.jsonl"));
const DAYS = arg("days") ? Number(arg("days")) : null;
const JSON_OUT = process.argv.includes("--json");
const TOP = 15;

// ISO week "2026-W49" of a date.
function isoWeek(d) {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const start = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return `${t.getUTCFullYear()}-W${String(Math.ceil(((t - start) / 86400000 + 1) / 7)).padStart(2, "0")}`;
}

const inc = (map, key, n = 1) => map.set(key, (map.get(key) || 0) + n);
const top = (map, n = TOP) => [...map.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]))).slice(0, n);

async function main() {
  if (!existsSync(FILE)) {
    console.error(`No agent log at ${FILE} (AGENT_LOG off, or LOG_DIR elsewhere: npm run stats -- --file=<path>).`);
    process.exit(1);
  }
  const since = DAYS ? Date.now() - DAYS * 86400000 : -Infinity;
  const entries = [];
  let broken = 0;
  for (const line of (await readFile(FILE, "utf8")).split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      const at = new Date(e.at);
      if (!Number.isNaN(at.getTime()) && at.getTime() >= since) entries.push({ ...e, at });
    } catch {
      broken++;
    }
  }

  const perDay = new Map();
  const perWeek = new Map();
  const who = new Map([["angemeldet", 0], ["Gast", 0], ["unbekannt", 0]]);
  const toolCalls = new Map();
  const toolQuestions = new Map();
  const cited = new Map();
  let steps = 0;
  let stopped = 0;
  let citedTotal = 0;
  for (const e of entries) {
    inc(perDay, e.at.toISOString().slice(0, 10));
    inc(perWeek, isoWeek(e.at));
    inc(who, e.loggedIn === true ? "angemeldet" : e.loggedIn === false ? "Gast" : "unbekannt");
    const tools = Array.isArray(e.tools) ? e.tools : Array.isArray(e.trace) ? e.trace.map((t) => t.tool) : [];
    for (const t of tools) inc(toolCalls, t);
    for (const t of new Set(tools)) inc(toolQuestions, t);
    steps += Number(e.steps) || 0;
    if (e.aborted) stopped++;
    if (Array.isArray(e.cited)) {
      citedTotal += e.cited.length;
      for (const id of new Set(e.cited)) inc(cited, String(id));
    } else citedTotal += Number(e.cited) || 0;
  }
  const n = entries.length;
  const result = {
    file: FILE,
    period: n ? { from: entries[0].at.toISOString(), to: entries[n - 1].at.toISOString(), days: DAYS } : null,
    questions: n,
    loggedIn: Object.fromEntries(who),
    stopped,
    meanToolSteps: n ? Number((steps / n).toFixed(2)) : 0,
    meanCitedLetters: n ? Number((citedTotal / n).toFixed(2)) : 0,
    perWeek: Object.fromEntries([...perWeek.entries()].sort()),
    perDay: Object.fromEntries([...perDay.entries()].sort()),
    tools: top(toolCalls, 50).map(([tool, calls]) => ({ tool, calls, questions: toolQuestions.get(tool) })),
    mostCitedLetters: top(cited).map(([id, questions]) => ({ id, questions, url: `https://thbw.hadw-bw.de/brief/${id}` })),
    unreadableLines: broken,
  };
  if (JSON_OUT) return console.log(JSON.stringify(result, null, 1));

  const pct = (k) => (n ? `${Math.round((100 * k) / n)} %` : "–");
  const de = (x) => x.toLocaleString("de-DE");
  console.log(`Nutzungsstatistik des Recherche-Assistenten (${FILE})`);
  if (!n) return console.log("Keine Fragen im Zeitraum.");
  console.log(`Zeitraum: ${result.period.from.slice(0, 10)} bis ${result.period.to.slice(0, 10)}${DAYS ? ` (letzte ${DAYS} Tage)` : ""}`);
  console.log(`\nFragen: ${de(n)}`);
  console.log(`  angemeldet: ${de(who.get("angemeldet"))} (${pct(who.get("angemeldet"))}), Gäste: ${de(who.get("Gast"))} (${pct(who.get("Gast"))})` + (who.get("unbekannt") ? `, unbekannt (ältere Einträge): ${de(who.get("unbekannt"))}` : ""));
  console.log(`  abgebrochen: ${de(stopped)} (${pct(stopped)}); im Mittel ${String(result.meanToolSteps).replace(".", ",")} Werkzeugschritte und ${String(result.meanCitedLetters).replace(".", ",")} zitierte Briefe je Frage`);
  console.log(`\nFragen pro Woche:`);
  for (const [w, k] of Object.entries(result.perWeek)) console.log(`  ${w}  ${String(k).padStart(5)}`);
  const days = Object.entries(result.perDay).slice(-14);
  console.log(`\nFragen pro Tag (letzte ${days.length} Tage mit Fragen):`);
  for (const [d, k] of days) console.log(`  ${d}  ${String(k).padStart(5)}`);
  console.log(`\nWerkzeuge (Aufrufe · in wie vielen Fragen):`);
  for (const t of result.tools) console.log(`  ${t.tool.padEnd(18)} ${String(t.calls).padStart(6)} · ${t.questions} (${pct(t.questions)})`);
  console.log(`\nAm häufigsten zitierte Briefe (in wie vielen Antworten):`);
  if (!result.mostCitedLetters.length) console.log("  (keine Einträge mit Brief-Nummern)");
  for (const c of result.mostCitedLetters) console.log(`  Brief ${c.id}  ${String(c.questions).padStart(4)}  ${c.url}`);
  if (broken) console.log(`\n${broken} unlesbare Zeilen übersprungen.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
