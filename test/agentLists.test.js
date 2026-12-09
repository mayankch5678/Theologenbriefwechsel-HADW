// node --test test/agentLists.test.js — literal term search (mentions) and the
// complete result lists (full_list) of the agent, offline: fake records and a
// scripted model client, no network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAgent } from "../server/agent.js";

const letter = (id, over) => ({
  id: String(id),
  url: `u/${id}`,
  long: `${id}: Brief`,
  senders: ["Absender"],
  recipients: ["Empfänger"],
  dateIso: `15${String(id).slice(-2)}-01-01`,
  dateDisplay: `15${String(id).slice(-2)}`,
  regest: "Grüße.",
  regestSynthetic: false,
  keywordSubjects: [],
  keywordPeople: [],
  keywordPlaces: [],
  subjectVariants: [],
  sichtbar: "offen",
  ...over,
});
const records = [
  letter(10001, { regest: "Klagt über seine Gicht." }),
  letter(10002, { regest: "Reise nach Basel.", keywordSubjects: ["Handgicht"] }),
  letter(10003, { regest: "Leidet am Podagra.", keywordSubjects: ["Podagra"], subjectVariants: ["Fußgicht"] }),
  letter(10004, { regest: "Der Komet ist erschienen." }),
  letter(10005, { regest: "Über die Kometen des Jahres." }),
  letter(10006, { regest: "Brief über Gicht ohne Regest.", regestSynthetic: true }),
  letter(10007, { regest: "Gichtanfall des Herzogs." }),
  letter(10008, { regest: "Podagra.", keywordSubjects: ["Podagra"], subjectVariants: ["Fußgicht"] }),
  letter(10009, { regest: "Reise nach Ofen.", keywordPlaces: ["Pest"] }), // the town, not the disease
  letter(10010, { regest: "Die Pest wütet in der Stadt." }),
];
const publicIndices = records.map((_, i) => i);
const normalize = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const extractCitedIds = (a) => [...new Set([...a.matchAll(/Brief\s+(\d{3,6})/gi)].map((m) => m[1]))];

function scripted(script) {
  let n = 0;
  const sent = [];
  return {
    sent,
    calls: () => n,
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
const call = (id, name, args) => ({ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } });

async function agentWith(script, hits = []) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "agent-lists-"));
  const client = scripted(script);
  const agent = await createAgent({
    records,
    indices: publicIndices,
    dataDir,
    hybridSearch: async () => ({ hits: hits.map((i) => ({ record: records[i], reasons: ["Schlagwort: Gicht"] })), retrieved: {} }),
    client,
    model: "fake",
    extractCitedIds,
    normalize,
  });
  return { agent, client };
}

test("mentions takes the term literally: regest or keyword name, inflections and compounds, no synonyms", async () => {
  const { agent } = await agentWith([]);
  const gicht = await agent.tools.filter_letters({ mentions: "Gicht" });
  // 10001 regest, 10002 keyword Handgicht, 10007 compound in the regest; not
  // 10003/10008 (Podagra, only its synonym variant says Fußgicht), not 10006
  // (synthetic regest).
  assert.deepEqual(gicht.briefe.map((b) => b.id).sort(), ["10001", "10002", "10007"]);
  assert.equal(gicht.begriff.im_regest, 2);
  assert.equal(gicht.begriff.nur_in_schlagworten, 1);
  assert.deepEqual(gicht.begriff.schlagworte, [{ wert: "Handgicht", briefe: 1 }]);
  assert.deepEqual(gicht.begriff.verwandt_nicht_in_liste, [{ schlagwort: "Podagra", variante: "Fußgicht", briefe: 2 }]);
  assert.equal(gicht.briefe.find((b) => b.id === "10002").fundstelle, "Schlagwort „Handgicht“");
  // "Kometen" (plural) finds the singular too
  const komet = await agent.tools.filter_letters({ mentions: "Kometen" });
  assert.deepEqual(komet.briefe.map((b) => b.id).sort(), ["10004", "10005"]);
  // a place keyword of the same name is not the term (Pest, the town)
  const pest = await agent.tools.filter_letters({ mentions: "Pest" });
  assert.deepEqual(pest.briefe.map((b) => b.id), ["10010"]);
});

test("full_list hands the complete set to the visitor, the model sees only its page", async () => {
  const filter = { mentions: "Gicht", full_list: true, limit: 1 };
  const { agent, client } = await agentWith([
    [call("c1", "filter_letters", filter)],
    [call("c2", "filter_letters", { ...filter, offset: 1 })], // paging: no second list
    [call("c3", "filter_letters", { mentions: "Komet", limit: 1 })], // no full_list: no list
    ["Drei Briefe nennen Gicht, etwa Brief 10001."],
  ]);
  const out = await agent.run("Welche Briefe erwähnen Gicht?");
  assert.equal(out.lists.length, 1);
  const [list] = out.lists;
  assert.equal(list.kind, "filter");
  assert.equal(list.total, 3);
  assert.equal(list.truncated, false);
  assert.equal(list.title, "Alle 3 Briefe, die „Gicht“ nennen");
  assert.deepEqual(list.letters.map((x) => x.id), ["10001", "10002", "10007"]); // the tool's own (date) order
  assert.equal(list.letters[1].src, "Schlagwort „Handgicht“");
  assert.equal(list.letters[0].from, "Absender");
  // the synonym ring's matches are named next to the list, never inside it
  assert.deepEqual(list.related, [{ subject: "Podagra", variant: "Fußgicht", letters: 2 }]);
  // the tool message the model got holds one letter and a note, not the list
  const toolMsg = client.sent[1].messages.find((m) => m.role === "tool");
  const shown = JSON.parse(toolMsg.content);
  assert.equal(shown.briefe.length, 1);
  assert.match(shown.hinweis_liste, /alle 3 Briefe als Liste/);
  assert.ok(!toolMsg.content.includes('"letters"'));
  // the summary facts cover the whole set, not the one letter shown
  assert.equal(shown.ueberblick.zeitraum, "1501–1507");
  assert.deepEqual(shown.ueberblick.haeufigste_absender, [{ wert: "Absender", briefe: 3 }]);
  assert.match(shown.seite, /gleichmäßig über den Zeitraum verteilt/);
});

test("an id only the full list holds is not citable: the citation guard still applies", async () => {
  const { agent, client } = await agentWith([
    [call("c1", "filter_letters", { mentions: "Gicht", full_list: true, limit: 1 })],
    ["Brief 10007 nennt einen Gichtanfall."], // 10007 is in the list, but the model never saw it
    ["Brief 10001 nennt die Gicht."],
  ]);
  const out = await agent.run("Welche Briefe erwähnen Gicht?");
  assert.equal(out.citationRetry, true);
  assert.equal(client.calls(), 3);
  assert.deepEqual(out.citedIds, ["10001"]);
  assert.equal(out.lists[0].total, 3);
});

test("search_letters lists its hits as search hits, not as all letters", async () => {
  const { agent } = await agentWith([[call("c1", "search_letters", { query: "Gicht", full_list: true })], ["Antwort."]], [6, 0]);
  const out = await agent.run("Briefe über Gicht");
  assert.equal(out.lists.length, 1);
  assert.equal(out.lists[0].kind, "search");
  assert.match(out.lists[0].title, /Treffer der Suche „Gicht“/);
  assert.match(out.lists[0].note, /keine vollständige Liste/);
  assert.deepEqual(out.lists[0].letters.map((x) => x.id), ["10007", "10001"]); // ranked order kept
});
