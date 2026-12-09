// node --test test/scope.test.js — the guest view of a full data set: only
// offen letters, references to the others masked, and the hard check.

import { test } from "node:test";
import assert from "node:assert/strict";
import { buildGuestView, checkGuestView } from "../server/scope.js";

const records = [
  { id: "10001", sichtbar: "offen", regest: "Antwort auf [Brief-ID 10002]; vgl. Brief 10003.", erlaeuterung: "VD16 ZV 10002", keywordSubjects: ["Abendmahl"] },
  { id: "10002", sichtbar: "intern", regest: "Geheimes Regest", keywordSubjects: [] },
  { id: "10003", sichtbar: "offen", regest: "Ohne Verweis", keywordSubjects: [] },
  { id: "10004", sichtbar: "verbergen", regest: "Verborgen", keywordSubjects: [] },
];

test("guests get the offen letters only, with references to the others masked", () => {
  const v = buildGuestView(records);
  assert.deepEqual(v.indices, [0, 2]);
  assert.equal(v.recs[1], null);
  assert.equal(v.recs[3], null);
  assert.equal(v.recs[0].regest, "Antwort auf [Brief-ID nicht öffentlich]; vgl. Brief 10003.");
  assert.equal(v.recs[0].erlaeuterung, "VD16 ZV 10002"); // a bibliographic number, not a reference
  assert.equal(records[0].regest, "Antwort auf [Brief-ID 10002]; vgl. Brief 10003."); // the full view keeps it
  assert.equal(v.recs[2], records[2]); // unchanged records are shared, not copied
  assert.equal(v.mask("siehe Brief-IDs 10004 und 10003"), "siehe Brief-IDs nicht öffentlich und 10003");
  assert.equal(checkGuestView({ records, view: v, texts: [["chunk", v.mask("vgl. Brief 10002")]] }).letters, 2);
});

test("the check fails on an intern letter or an unmasked reference in reach", () => {
  const v = buildGuestView(records);
  assert.throws(() => checkGuestView({ records, view: v, texts: [["chunk 1", "vgl. Brief 10002"]] }), /guest view check failed/);
  const leaky = { ...v, indices: [0, 1, 2], recs: [v.recs[0], records[1], v.recs[2], null] };
  assert.throws(() => checkGuestView({ records, view: leaky }), /not offen/);
});
