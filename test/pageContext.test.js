// node --test test/pageContext.test.js — the side panel's page context (what
// "dieser Brief" means) and the regest sentence the site marks when it opens
// a cited letter. Offline: fake records and a scripted model client.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAgent } from "../server/agent.js";
import { sanitizeContext, contextNote } from "../server/pageContext.js";
import { quoteFor, sentences, claimsAbout } from "../server/quotes.js";

test("sanitizeContext keeps known kinds and plain short strings only", () => {
  assert.equal(sanitizeContext(null), null);
  assert.equal(sanitizeContext("brief"), null);
  assert.equal(sanitizeContext({ kind: "admin", id: "1" }), null);
  assert.equal(sanitizeContext({ kind: "brief", id: "abc", label: "x" }), null); // a letter id is a number
  assert.deepEqual(sanitizeContext({ kind: "brief", id: "18494", label: "Brief 18494", sub: "Olevian an\nBullinger", extra: 1 }), {
    kind: "brief", id: "18494", label: "Brief 18494", sub: "Olevian an Bullinger",
  });
  const long = sanitizeContext({ kind: "person", id: "5c18e349b8b1730eeb705868", label: "x".repeat(500) });
  assert.equal(long.label.length, 160);
  assert.equal(sanitizeContext({ kind: "ort", id: "a b<script>", label: "Heidelberg" }).id, ""); // odd id dropped, label kept
  assert.equal(sanitizeContext({ kind: "sache", id: "", label: "" }), null);
});

test("contextNote names the page and leaves questions about the archive alone", () => {
  assert.equal(contextNote(null), "");
  const brief = contextNote({ kind: "brief", id: "18494", label: "Brief 18494", sub: "Kaspar Olevian an Heinrich Bullinger, 3. April 1563" });
  assert.match(brief, /Brief 18494 \(Kaspar Olevian an Heinrich Bullinger, 3\. April 1563\)/);
  assert.match(brief, /read_letter, id "18494"/);
  assert.match(brief, /gilt die Frage dem ganzen Archiv/);
  assert.match(contextNote({ kind: "person", id: "x", label: "Kaspar Olevian" }), /Personenseite „Kaspar Olevian“/);
  assert.match(contextNote({ kind: "liste", id: "", label: "Trefferliste, 48 Briefe", sub: "Alle 48 Briefe, die „Gicht“ nennen" }), /genau diese Liste/);
});

const REGEST =
  "Freude über den Frieden in Frankreich; möge Gott auch Deutschland seine Gnade schenken und Calvin für Deutschland beten. " +
  "Olevian schickt Calvin und Beza die lateinische Übersetzung des Heidelberger Katechismus; in der ersten, deutschsprachigen Fassung fehlte die Frage zum Unterschied zwischen Abendmahl und päpstlicher Messe. " +
  "Der Kanzler Probus hat ein lateinisches Exemplar an die französische Königin geschickt.";

test("sentences cut at sentence ends and semicolons, not after abbreviations", () => {
  const s = sentences("Johannes Brenz (d. Ä.) schreibt an Bucer. Grüße an Hzg. Christoph; er bittet um Antwort.");
  assert.deepEqual(s, ["Johannes Brenz (d. Ä.) schreibt an Bucer.", "Grüße an Hzg. Christoph;", "er bittet um Antwort."]);
  assert.equal(sentences(REGEST).length, 5);
});

test("quoteFor picks the regest sentence that backs the answer's line about the letter", () => {
  const answer = [
    "Das Schlagwort „Heidelberger Katechismus“ tragen 1563 **16 Briefe**.",
    "- **Brief 18495**: Am selben Tag schickt Olevian die lateinische Übersetzung des Katechismus auch an Calvin und Beza.",
    "- Brief 18570: Thomas Erastus an Bullinger.",
  ].join("\n");
  assert.deepEqual(claimsAbout(answer, "18495").length, 1);
  const q = quoteFor(answer, "18495", REGEST);
  assert.equal(q, "Olevian schickt Calvin und Beza die lateinische Übersetzung des Heidelberger Katechismus;");
  assert.ok(REGEST.includes(q), "the quote is verbatim");
  // a table row with the bare number counts as a line about the letter
  assert.equal(quoteFor("| 18495 | Übersetzung des Katechismus an Calvin |", "18495", REGEST), q);
  // too little in common: no quote rather than a wrong one
  assert.equal(quoteFor("- Brief 18495: ein Brief.", "18495", REGEST), "");
  assert.equal(quoteFor("- Brief 18495: Übersetzung des Katechismus.", "18495", ""), "");
});

// The run: the note goes to the model in front of the question, the log and
// the sources stay as before, cited sources carry their quote.
const records = [
  { id: "18494", url: "u", long: "18494", senders: ["Kaspar Olevian"], recipients: ["Heinrich Bullinger"], placesSent: ["Heidelberg"], dateIso: "1563-04-03", dateDisplay: "3. April 1563", regest: "Olevian dankt Bullinger für die Übersendung eines Buches und schickt ihm den Heidelberger Katechismus.", regestSynthetic: false, keywordSubjects: [], keywordPeople: [], keywordPlaces: [], subjectVariants: [], sichtbar: "offen" },
];
function scripted(script) {
  let n = 0;
  const sent = [];
  return {
    sent,
    chat: {
      completions: {
        async create(body) {
          sent.push(structuredClone(body));
          const reply = script[n++] || ["(no more script)"];
          return {
            async *[Symbol.asyncIterator]() {
              for (const d of reply) {
                if (typeof d === "string") yield { choices: [{ delta: { content: d } }] };
                else yield { choices: [{ delta: { tool_calls: [d] } }] };
              }
              yield { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } };
            },
          };
        },
      },
    },
  };
}

test("run reads the open letter first, puts the page note before the question and returns the quote of a cited letter", async () => {
  const client = scripted([
    ["In Brief 18494 schickt Olevian Bullinger den Heidelberger Katechismus und dankt für das Buch."],
  ]);
  const agent = await createAgent({
    records,
    indices: [0],
    dataDir: await mkdtemp(path.join(tmpdir(), "page-ctx-")),
    hybridSearch: async () => ({ hits: [], retrieved: {} }),
    client,
    model: "fake",
    extractCitedIds: (a) => [...new Set([...a.matchAll(/Brief\s+(\d{3,6})/gi)].map((m) => m[1]))],
    normalize: (s) => s.toLowerCase(),
  });
  const context = sanitizeContext({ kind: "brief", id: "18494", label: "Brief 18494", sub: "Kaspar Olevian an Heinrich Bullinger, 3. April 1563" });
  const out = await agent.run("Worum geht es in diesem Brief?", [], { context });
  const sent = client.sent[0].messages;
  const user = sent.find((m) => m.role === "user").content;
  assert.match(user, /^\[Seitenkontext: .*Brief 18494/);
  assert.match(user, /\n\nWorum geht es in diesem Brief\?$/);
  // the letter was read before the model's first call, as a visible step
  assert.equal(sent[sent.length - 2].tool_calls[0].function.name, "read_letter");
  assert.match(sent[sent.length - 1].content, /Olevian dankt Bullinger/);
  assert.deepEqual(out.trace.map((t) => t.tool), ["read_letter"]);
  assert.equal(client.sent.length, 1); // answered in one model call, no guard retry
  const src = out.sources.find((s) => s.id === "18494");
  assert.equal(src.cited, true);
  assert.equal(src.quote, records[0].regest);
  // a letter outside the visitor's scope (here: unknown) is not put in front of the model
  const client3 = scripted([["Diesen Brief finde ich nicht."]]);
  const agent3 = await createAgent({ records, indices: [0], dataDir: await mkdtemp(path.join(tmpdir(), "page-ctx-")), hybridSearch: async () => ({ hits: [], retrieved: {} }), client: client3, model: "fake", extractCitedIds: () => [], normalize: (s) => s });
  await agent3.run("Worum geht es?", [], { context: sanitizeContext({ kind: "brief", id: "99999", label: "Brief 99999" }) });
  assert.equal(client3.sent[0].messages.filter((m) => m.role === "tool").length, 0);
  // without context the question goes alone
  const client2 = scripted([["Keine Briefe."]]);
  const agent2 = await createAgent({ records, indices: [0], dataDir: await mkdtemp(path.join(tmpdir(), "page-ctx-")), hybridSearch: async () => ({ hits: [], retrieved: {} }), client: client2, model: "fake", extractCitedIds: () => [], normalize: (s) => s });
  await agent2.run("Hallo?");
  assert.equal(client2.sent[0].messages.find((m) => m.role === "user").content, "Hallo?");
});
