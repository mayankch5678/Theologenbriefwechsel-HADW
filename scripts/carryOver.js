// Carries the derived artefacts of an earlier data dir into DATA_DIR after a
// corpus rebuild, keeping only what is still valid there:
//
//   classify/<scope>/*.jsonl  cached classify_letters labels per scope
//                     (public: guests, all: logged-in visitors): rows for
//                     letters that are in that scope of DATA_DIR and whose
//                     regest is unchanged
//   regest-check.jsonl  regest quality findings: same rule
//   places.json       place classification: names used by DATA_DIR letters
//
// A regest counts as unchanged when both versions agree once references to
// non-public letters are masked, so an earlier public-only build (which had
// them masked in its files) carries over too. Cache files without a
// .meta.json are skipped: cache reuse finds a cache through its meta file.
//
// The source may have the old layout (classify/*.jsonl, one scope: the
// public letters). Those caches become classify/public/. The logged-in
// scope's cache of a criterion is filled up with the public rows of the
// same criterion where it lacks a letter: a public letter's label does not
// depend on who asks, and scripts/topUpClassify.js then reads the letters
// only the logged-in scope has (the intern ones). Each scope keeps its own
// files; the server never reads across them.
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
  const offen = new Set(target.filter((r) => r.sichtbar === "offen").map((r) => String(r.id)));
  const nonPublic = (id) => !offen.has(id);
  const mask = (text) => (typeof text === "string" ? redactRefs(text, nonPublic).text : text);
  const regestOf = new Map(target.filter((r) => !r.regestSynthetic).map((r) => [String(r.id), mask(r.regest)]));
  const oldRegest = new Map((await readCorpus(from)).filter((r) => !r.regestSynthetic).map((r) => [String(r.id), mask(r.regest)]));
  const still = (id) => regestOf.has(id) && oldRegest.get(id) === regestOf.get(id);
  const inScope = { public: (id) => offen.has(id), all: (id) => ids.has(id) };
  const report = {};

  // classify caches: { scope -> { key -> {rows, meta} } } from the source
  const src = { public: new Map(), all: new Map() };
  const readCaches = async (dir, into) => {
    if (!existsSync(dir)) return;
    for (const f of (await readdir(dir)).filter((f) => f.endsWith(".jsonl")).sort()) {
      const key = f.slice(0, -".jsonl".length);
      const metaFile = path.join(dir, `${key}.meta.json`);
      if (!existsSync(metaFile)) {
        report[`${path.relative(from, path.join(dir, f))}`] = "skipped: no meta file";
        continue;
      }
      into.set(key, { rows: await readJsonl(path.join(dir, f)), meta: await readFile(metaFile, "utf8") });
    }
  };
  const root = path.join(from, "classify");
  await readCaches(root, src.public); // old layout: the public scope
  await readCaches(path.join(root, "public"), src.public);
  await readCaches(path.join(root, "all"), src.all);
  for (const scope of ["public", "all"]) {
    const dstDir = path.join(DATA_DIR, "classify", scope);
    const keys = new Set([...src[scope].keys(), ...(scope === "all" ? src.public.keys() : [])]);
    if (!keys.size) continue;
    await mkdir(dstDir, { recursive: true });
    for (const key of [...keys].sort()) {
      const own = src[scope].get(key);
      // the logged-in scope fills gaps of its own cache from the public one
      const seed = scope === "all" ? src.public.get(key) : null;
      const byId = new Map();
      for (const d of [...(seed?.rows || []), ...(own?.rows || [])]) byId.set(String(d.id), d);
      const kept = [...byId.values()].filter((d) => inScope[scope](String(d.id)) && still(String(d.id)));
      await writeFile(path.join(dstDir, `${key}.jsonl`), kept.map((d) => JSON.stringify(d)).join("\n") + (kept.length ? "\n" : ""));
      const metaText = (own || seed).meta;
      await writeFile(path.join(dstDir, `${key}.meta.json`), metaText);
      const meta = JSON.parse(metaText);
      const from_ = own && seed ? "own cache + public rows" : own ? "own cache" : "public rows";
      report[`classify/${scope}/${key}`] = `${kept.length} rows kept (${from_}; ${(meta.criterion || "").slice(0, 50)}…)`;
    }
  }
  const tp = path.join(root, "throughput.json");
  if (existsSync(tp)) await writeFile(path.join(DATA_DIR, "classify", "throughput.json"), await readFile(tp, "utf8"));

  // regest quality findings
  const rcFile = path.join(from, "regest-check.jsonl");
  if (existsSync(rcFile)) {
    const rows = await readJsonl(rcFile);
    const kept = rows.filter((d) => still(String(d.id)));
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
