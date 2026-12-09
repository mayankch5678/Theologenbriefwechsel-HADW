// Two views of one loaded data set (decided 2026-11-27 and 2026-12-09), the
// same boundary the THBW website draws:
//
//   "all"     a visitor logged in to THBW (any role that can log in: Admin,
//             Mitarbeiter, Hiwi, Gast): every letter, offen and intern, as
//             THBW itself shows them to logged-in users
//   "public"  a guest: only letters with sichtbar = offen
//
// The data dir is a full build (scripts/refresh-data.sh). The guest view gets
// its own copies of the public records in which references to letters that
// are not public ("[Brief-ID 31028]") read "[Brief-ID nicht öffentlich]", the
// same masking the earlier public-only build wrote into its files. Every text
// a guest's tools or answers can reach goes through it: corpus fields,
// transcriptions and commentary (fulltext.jsonl), passages (chunks.jsonl),
// regest findings, classify quotes. checkGuestView() proves at startup that
// the guest view holds no intern letter and no reference to one; the server
// refuses to start otherwise.

import { redactRefs, referencedIds, HIDDEN_ID_TEXT } from "../scripts/publicData.js";

export const SCOPES = ["public", "all"];
export const isPublicRecord = (r) => r?.sichtbar === "offen";

// Masks references to non-public letters in every string field of an object
// (one level deep, plus string arrays). Returns the same object when nothing
// changed, so most records are shared between the views.
export function maskFields(obj, mask) {
  if (!obj || typeof obj !== "object") return obj;
  let out = obj;
  for (const [k, v] of Object.entries(obj)) {
    let next = v;
    if (typeof v === "string") next = mask(v);
    else if (Array.isArray(v) && v.some((x) => typeof x === "string")) {
      const arr = v.map((x) => (typeof x === "string" ? mask(x) : x));
      if (arr.some((x, i) => x !== v[i])) next = arr;
    }
    if (next !== v) {
      if (out === obj) out = { ...obj };
      out[k] = next;
    }
  }
  return out;
}

// records: the full corpus. Returns the guest view: records[i] masked for
// every public i (null elsewhere, so a stray intern index fails loudly), the
// public indices, and the mask for other texts (passages, findings, quotes).
export function buildGuestView(records) {
  const publicIds = new Set();
  for (const r of records) if (isPublicRecord(r)) publicIds.add(String(r.id));
  const hidden = (id) => !publicIds.has(String(id));
  const mask = (text) => (typeof text === "string" && text ? redactRefs(text, hidden).text : text);
  const recs = new Array(records.length).fill(null);
  const indices = [];
  for (let i = 0; i < records.length; i++) {
    if (!isPublicRecord(records[i])) continue;
    indices.push(i);
    recs[i] = maskFields(records[i], mask);
  }
  return { recs, indices, publicIds, hidden, mask };
}

// The hard check behind the guest view. texts: further strings the guest can
// reach (already masked), as [label, text] pairs. Throws with a summary
// (counts and the first few places, never text) when anything intern is in
// reach; returns counts otherwise.
export function checkGuestView({ records, view, texts = [] }) {
  const problems = [];
  let checked = 0;
  for (const i of view.indices) {
    const r = view.recs[i];
    if (!isPublicRecord(r) || !isPublicRecord(records[i])) problems.push(`record ${i} is not offen`);
    for (const [k, v] of Object.entries(r)) {
      for (const s of typeof v === "string" ? [v] : Array.isArray(v) ? v.filter((x) => typeof x === "string") : []) {
        checked++;
        if (referencedIds(s).some(view.hidden)) problems.push(`record ${r.id}, field ${k}: reference to a non-public letter`);
      }
    }
  }
  for (const [label, text] of texts) {
    checked++;
    if (referencedIds(text).some(view.hidden)) problems.push(`${label}: reference to a non-public letter`);
  }
  const ids = new Set(view.indices.map((i) => String(view.recs[i].id)));
  if (ids.size !== view.indices.length) problems.push("duplicate ids in the guest view");
  for (const id of ids) if (!view.publicIds.has(id)) problems.push(`id ${id} not public`);
  if (problems.length) {
    const err = new Error(`guest view check failed (${problems.length} findings): ${problems.slice(0, 5).join("; ")}`);
    err.findings = problems.length;
    throw err;
  }
  return { letters: view.indices.length, texts: checked, maskedAs: HIDDEN_ID_TEXT };
}
