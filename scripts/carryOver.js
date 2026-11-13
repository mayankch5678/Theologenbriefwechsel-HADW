// Carries the derived artefacts of an earlier data dir into DATA_DIR after a
// corpus rebuild, keeping only what is still valid there:
//
//   classify/*.jsonl  cached classify_letters labels: rows for letters that
//                     are in DATA_DIR and whose regest is unchanged
//   regest-check.jsonl  regest quality findings: same rule
//   places.json       place classification: names used by DATA_DIR letters
//
// A regest counts as unchanged when both versions agree once references to
// letters outside DATA_DIR are masked, so the masking of non-public ids by a
// public build is not a change. Quotes in carried rows get the same masking.
// Cache files without a .meta.json are skipped: cache reuse finds a cache
// through its meta file, so they could never be served.
//
//   DATA_DIR=<new> node scripts/carryOver.js --from=<old data dir>

import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { DATA_DIR } from "../server/config.js";
import { readCorpus, readJsonl, redactRefs } from "./publicData.js";

const FROM = process.argv.find((a) => a.startsWith("--from="))?.slice(7);
if (!FROM) {
  console.error("usage: DATA_DIR=<new> node scripts/carryOver.js --from=<old data dir>");
  process.exit(2);
}
const from = path.resolve(FROM);
if (from === DATA_DIR) {
  console.error("--from must be another data dir than DATA_DIR");
  process.exit(2);
}

async function main() {
  const target = await readCorpus(DATA_DIR);
  const ids = new Set(target.map((r) => String(r.id)));
  const outside = (id) => !ids.has(id);
  const mask = (text) => (typeof text === "string" ? redactRefs(text, outside).text : text);
  const regestOf = new Map(target.filter((r) => !r.regestSynthetic).map((r) => [String(r.id), mask(r.regest)]));
  const oldRegest = new Map((await readCorpus(from)).filter((r) => !r.regestSynthetic).map((r) => [String(r.id), mask(r.regest)]));
  const still = (id) => regestOf.has(id) && oldRegest.get(id) === regestOf.get(id);
  const report = {};

  // classify caches
  const srcDir = path.join(from, "classify");
  const dstDir = path.join(DATA_DIR, "classify");
  if (existsSync(srcDir)) {
    await mkdir(dstDir, { recursive: true });
    for (const f of (await readdir(srcDir)).filter((f) => f.endsWith(".jsonl")).sort()) {
      const key = f.slice(0, -".jsonl".length);
      const metaFile = path.join(srcDir, `${key}.meta.json`);
      if (!existsSync(metaFile)) {
        report[`classify/${f}`] = "skipped: no meta file";
        continue;
      }
      const rows = await readJsonl(path.join(srcDir, f));
      const kept = rows.filter((d) => still(String(d.id))).map((d) => ({ ...d, zitat: mask(d.zitat) }));
      await writeFile(path.join(dstDir, f), kept.map((d) => JSON.stringify(d)).join("\n") + (kept.length ? "\n" : ""));
      await writeFile(path.join(dstDir, `${key}.meta.json`), await readFile(metaFile, "utf8"));
      const meta = JSON.parse(await readFile(metaFile, "utf8"));
      report[`classify/${f}`] = `${kept.length} of ${rows.length} rows kept (${(meta.criterion || "").slice(0, 60)}…)`;
    }
  }

  // regest quality findings
  const rcFile = path.join(from, "regest-check.jsonl");
  if (existsSync(rcFile)) {
    const rows = await readJsonl(rcFile);
    const kept = rows
      .filter((d) => still(String(d.id)))
      .map((d) => ({
        ...d,
        heuristik: (d.heuristik || []).map((x) => ({ ...x, stelle: mask(x.stelle) })),
        maengel: (d.maengel || []).map((x) => ({ ...x, stelle: mask(x.stelle), hinweis: mask(x.hinweis) })),
      }));
    await writeFile(path.join(DATA_DIR, "regest-check.jsonl"), kept.map((d) => JSON.stringify(d)).join("\n") + (kept.length ? "\n" : ""));
    report["regest-check.jsonl"] = `${kept.length} of ${rows.length} rows kept`;
  }

  // place classification
  const placesFile = path.join(from, "places.json");
  if (existsSync(placesFile)) {
    const used = new Set(target.flatMap((r) => [...(r.placesSent || []), ...(r.placesReceived || []), ...(r.keywordPlaces || [])]));
    const all = JSON.parse(await readFile(placesFile, "utf8"));
    const kept = Object.fromEntries(Object.entries(all).filter(([name]) => used.has(name)));
    await writeFile(path.join(DATA_DIR, "places.json"), JSON.stringify(kept, null, 1) + "\n");
    const unclassified = [...used].filter((n) => !(n in kept)).length;
    report["places.json"] = `${Object.keys(kept).length} of ${Object.keys(all).length} names kept, ${unclassified} names in use still unclassified`;
  }

  console.log(`Carried over from ${from} into ${DATA_DIR}:`);
  for (const [k, v] of Object.entries(report)) console.log(`  ${k}: ${v}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
