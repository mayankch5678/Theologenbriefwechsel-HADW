// Helpers for the public-only data build (PUBLIC_ONLY=1).
//
// Editorial regests and commentary of public letters cite other letters by
// id: "[Brief-ID 31028]", "(Brief-ID 60229)", "vgl. Brief-IDs 13234 und
// 13235". When the cited letter is not public, its id must not reach the
// public data dir, and the model must not be handed a letter number it could
// cite; 121 such references were found in the 2026-11-13 dump. The number is
// replaced, the reference itself stays readable:
// "[Brief-ID 31028]" -> "[Brief-ID nicht öffentlich]".
//
// Bibliographic numbers that merely look like letter ids ("VD16 ZV 24459",
// "STC 24673") are not references and are left alone.

import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

export const HIDDEN_ID_TEXT = "nicht öffentlich";

const LIST_SEP = String.raw`\s*(?:,|;|/|und|bzw\.|oder|sowie|u\.)\s*`;
const REF = new RegExp(String.raw`\b(Brief-IDs?|Brief-Id|Briefe?|ID)(\s*:?\s*)(\d{5}(?:${LIST_SEP}\d{5})*)(?!\d)`, "g");

// isHidden(id) -> true for ids that must not appear. Returns the new text and
// the number of ids replaced.
export function redactRefs(text, isHidden) {
  if (typeof text !== "string" || !text) return { text, redacted: 0 };
  let redacted = 0;
  const out = text.replace(REF, (m, word, sep, list) =>
    word + sep + list.replace(/\d{5}/g, (id) => {
      if (!isHidden(id)) return id;
      redacted++;
      return HIDDEN_ID_TEXT;
    })
  );
  return { text: out, redacted };
}

// 5-digit tokens in text that are letter references (as REF matches them).
export function referencedIds(text) {
  const ids = [];
  if (typeof text !== "string") return ids;
  for (const m of text.matchAll(REF)) for (const id of m[3].match(/\d{5}/g)) ids.push(id);
  return ids;
}

export async function readJsonl(file) {
  if (!existsSync(file)) return [];
  const out = [];
  for (const line of (await readFile(file, "utf8")).split("\n")) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* partial line from an interrupted append */
    }
  }
  return out;
}

export const readCorpus = (dataDir) => readJsonl(path.join(dataDir, "corpus.jsonl"));
