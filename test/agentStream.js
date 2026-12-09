// Offline check of the agent loop and its streaming events (no server, no
// API calls): agent.run() is driven by a scripted fake model client.
//
//   npm run test:stream
//
// Covers what the streaming UI relies on: a short note next to a tool call
// is held back, a long first section is shown and kept, tool-call markup in
// the text is dropped, the step limit ends with an answer, the citation guard
// resets the streamed text before the corrected answer, an abort stops the
// loop during a model call and during a slow tool, and a 429 is retried after
// an announced wait.
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAgent } from "../server/agent.js";

const records = [
  { id: "18494", url: "u", long: "18494: Olevian an Bullinger", senders: ["Kaspar Olevian"], recipients: ["Heinrich Bullinger"], placesSent: ["Heidelberg"], dateIso: "1563-04-03", dateDisplay: "3. April 1563", regest: "Olevian dankt.", keywordSubjects: [], sichtbar: "offen" },
];
const normalize = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const extractCitedIds = (a) => [...new Set([...a.matchAll(/Brief\s+(?:Nr\.?\s*)?(\d{3,6})/gi)].map((m) => m[1]))];

// Each scripted reply is a list of deltas: strings are content, objects are tool calls.
function fakeClient(script) {
  let n = 0;
  const choices = [];
  return {
    calls: () => n,
    choices,
    chat: {
      completions: {
        async create(body, { signal } = {}) {
          choices.push(body.tool_choice);
          const reply = script[n++] || ["(no more script)"];
          if (reply instanceof Error) throw reply;
          return {
            async *[Symbol.asyncIterator]() {
              for (const d of reply) {
                if (signal?.aborted) return; // the SDK ends quietly on abort
                await new Promise((r) => setTimeout(r, 5));
                if (typeof d === "string") yield { choices: [{ delta: { content: d } }] };
                else yield { choices: [{ delta: { tool_calls: [d] } }] };
              }
              yield { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } };
            },
          };
        },
      },
    },
  };
}

async function agentWith(script) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "fake-agent-"));
  const client = fakeClient(script);
  const agent = await createAgent({ records, indices: [0], dataDir, hybridSearch: async () => ({ hits: [], retrieved: {} }), client, model: "fake", extractCitedIds, normalize });
  return { agent, client };
}
const read = { index: 0, id: "c1", type: "function", function: { name: "read_letter", arguments: '{"id":"18494"}' } };
let failures = 0;
const check = (cond, msg) => { console.log(`${cond ? "PASS" : "FAIL"}  ${msg}`); if (!cond) failures++; };
const long = "Erster Abschnitt der Antwort. ".repeat(10); // > 200 chars

{
  // 1. short note before a tool call is not shown; final answer streams
  const { agent } = await agentWith([["Ich prüfe ", "das.", read], ["Brief 18494 ", "behandelt ", "den Dank."]]);
  const ev = [];
  const out = await agent.run("Frage", [], { onEvent: (e) => ev.push(e) });
  const shown = ev.filter((e) => e.type === "delta").map((e) => e.text).join("");
  check(!shown.includes("Ich prüfe"), "1: short note next to a tool call never reaches the client");
  check(shown === out.answer && out.answer === "Brief 18494 behandelt den Dank.", `1: streamed text equals the answer (${JSON.stringify(shown)})`);
  check(ev.map((e) => e.type).join(",") === "start,model,step,step,model,delta", `1: event order ${ev.map((e) => e.type + (e.phase ? ":" + e.phase : "")).join(",")}`);
  const end = ev.find((e) => e.phase === "end");
  check(end.label === "Lese Brief 18494" && end.ids.join() === "18494" && typeof end.ms === "number", "1: step end carries label, ids and ms");
}
{
  // 2. long first section next to a tool call is shown and kept
  const { agent } = await agentWith([[long, read], ["Zweiter Abschnitt zu Brief 18494."]]);
  const ev = [];
  const out = await agent.run("Frage", [], { onEvent: (e) => ev.push(e) });
  const shown = ev.filter((e) => e.type === "delta").map((e) => e.text).join("");
  check(out.answer.startsWith(long.trim()) && out.answer.endsWith("Zweiter Abschnitt zu Brief 18494."), "2: long partial kept in the answer");
  check(shown.startsWith(long) && shown.includes("\n\nZweiter Abschnitt"), "2: both sections streamed, separated by a blank line");
}
{
  // 3. tool-call markup in the final text is dropped, the text before it stays
  const { agent } = await agentWith([[long, "Ende.", "<｜｜DSML｜｜ calls>", "<｜｜DSML｜｜ invoke name=\"list_values\">"]]);
  const ev = [];
  const out = await agent.run("Frage", [], { onEvent: (e) => ev.push(e) });
  const shown = ev.filter((e) => e.type === "delta").map((e) => e.text).join("");
  check(!shown.includes("｜") && !out.answer.includes("｜"), "3: no markup streamed or answered");
  check(out.answer === (long + "Ende.").trimEnd(), "3: text before the markup kept");
}
{
  // 4. step limit (AGENT_MAX_STEPS, default 8) reached and only markup comes back: fallback text
  const max = Number(process.env.AGENT_MAX_STEPS || 8);
  const { agent } = await agentWith([...Array(max).fill([read]), ["<｜｜DSML｜｜ calls>"]]);
  const ev = [];
  const out = await agent.run("Frage", [], { onEvent: (e) => ev.push(e) });
  check(out.steps === max && out.answer.includes(`Limit von ${max} Werkzeugschritten`), `4: step limit gives the fallback answer (${out.answer.slice(0, 60)})`);
  check(!ev.some((e) => e.type === "delta" && e.text.includes("｜")), "4: markup never streamed");
}
{
  // 5. invented id: reset event, corrected answer streamed after it
  const { agent, client } = await agentWith([[read], ["Siehe Brief 99999 und Brief 18494."], ["Siehe Brief 18494."]]);
  const ev = [];
  const out = await agent.run("Frage", [], { onEvent: (e) => ev.push(e) });
  const reset = ev.findIndex((e) => e.type === "reset");
  const after = ev.slice(reset + 1).filter((e) => e.type === "delta").map((e) => e.text).join("");
  check(reset > 0 && ev[reset].reason === "citation" && ev[reset].invented.join() === "99999", "5: citation guard emits reset with the invented id");
  check(after === "Siehe Brief 18494." && out.answer === after && out.citationRetry && client.calls() === 3, "5: corrected answer streamed after the reset, 3 model calls");
}
{
  // 6. abort during the second model call: loop stops, no further calls
  const { agent, client } = await agentWith([[read], ["Teil ".repeat(100), "mehr ".repeat(100)], ["never"]]);
  const ac = new AbortController();
  const ev = [];
  const p = agent.run("Frage", [], { signal: ac.signal, onEvent: (e) => { ev.push(e); if (e.type === "delta") ac.abort(); } });
  const out = await p;
  await new Promise((r) => setTimeout(r, 100));
  check(out.aborted === true && client.calls() === 2, `6: aborted after ${client.calls()} model calls`);
}
{
  // 7. abort while a tool is running: the loop returns at once
  const dataDir = await mkdtemp(path.join(tmpdir(), "fake-agent-"));
  const client = fakeClient([[{ index: 0, id: "c1", type: "function", function: { name: "search_letters", arguments: '{"query":"x"}' } }], ["never"]]);
  const agent = await createAgent({ records, indices: [0], dataDir, hybridSearch: () => new Promise((r) => setTimeout(() => r({ hits: [], retrieved: {} }), 3000)), client, model: "fake", extractCitedIds, normalize });
  const ac = new AbortController();
  const t0 = Date.now();
  const p = agent.run("Frage", [], { signal: ac.signal, onEvent: (e) => { if (e.type === "step" && e.phase === "start") setTimeout(() => ac.abort(), 50); } });
  const out = await p;
  check(out.aborted && Date.now() - t0 < 1000 && client.calls() === 1, `7: abort during a 3 s tool returned after ${Date.now() - t0} ms, ${client.calls()} model call`);
}
{
  // 8. a 429 is retried after a visible wait; the answer then streams
  const limited = Object.assign(new Error("429 Configured rate limit reached"), { status: 429 });
  const { agent, client } = await agentWith([limited, ["Antwort ohne Werkzeug."]]);
  const ev = [];
  const t0 = Date.now();
  const out = await agent.run("Frage", [], { onEvent: (e) => ev.push(e) });
  const wait = ev.find((e) => e.type === "wait");
  check(wait && wait.reason === "rate_limit" && wait.seconds === 5 && Date.now() - t0 >= 5000, "8: 429 announced as a 5 s wait, then retried");
  check(out.answer === "Antwort ohne Werkzeug." && client.calls() === 2, "8: answer after the retry");
}
{
  // 9. an unknown argument is refused instead of silently widening the filter
  const bad = { index: 0, id: "c9", type: "function", function: { name: "filter_letters", arguments: '{"correspondent2":"Bullinger"}' } };
  const { agent } = await agentWith([[bad], ["Keine Briefe gefunden."]]);
  const ev = [];
  await agent.run("Frage", [], { onEvent: (e) => ev.push(e) });
  const done = ev.find((e) => e.type === "step" && e.phase === "end");
  const text = JSON.stringify(done || {});
  check(/Unbekannte Argumente/.test(text) && /correspondent2/.test(text), "9: unknown filter argument refused with the allowed names");
}
{
  // 10. at most AGENT_CALLS_PER_STEP (8) tool calls of one message run; the rest are refused
  const many = Array.from({ length: 12 }, (_, k) => ({ index: k, id: `m${k}`, type: "function", function: { name: "list_values", arguments: `{"field":"subject","contains":"x${k}"}` } }));
  const { agent, client } = await agentWith([many, ["Antwort."]]);
  const out = await agent.run("Frage");
  check(out.trace.length === 8 && out.answer === "Antwort." && client.calls() === 2, `10: 12 calls in one message, ${out.trace.length} run, the rest refused`);
  check(client.choices.join() === "auto,auto", `10: model calls may answer without a tool by default (${client.choices.join()})`);
}
{
  // 11. an answer naming a letter no tool returned goes back into the loop once: the tool runs, then the answer
  const { agent, client } = await agentWith([["Brief 18494 ist ein Brief über X."], [read], ["Laut Regest: Olevian dankt (Brief 18494)."]]);
  const out = await agent.run("Fasse den Brief 18494 zusammen.", [{ role: "user", content: "vorher" }, { role: "assistant", content: "Antwort" }]);
  check(out.trace.length === 1 && out.trace[0].tool === "read_letter" && /Olevian dankt/.test(out.answer) && !out.citationRetry && client.calls() === 3, "11: ungrounded letter number sends the model to the tools first");
  check(client.choices.join() === "auto,required,auto", `11: the call after the ungrounded answer must use a tool (${client.choices.join()})`);
}
{
  // 12. a count without a tool result goes back too; a greeting does not
  const count = { index: 0, id: "c12", type: "function", function: { name: "count_by", arguments: '{"by":"sender"}' } };
  const a = await agentWith([["Die häufigste Stelle kommt in 10 Briefen vor."], [count], ["Laut Zählung: 1 Brief."]]);
  const out = await a.agent.run("Welche Stelle am häufigsten?");
  check(out.trace[0]?.tool === "count_by" && out.answer === "Laut Zählung: 1 Brief.", "12: a number without a tool result sends the model to the tools");
  const g = await agentWith([["Guten Tag! Fragen Sie mich zum Briefarchiv."]]);
  const hi = await g.agent.run("Hallo");
  check(hi.trace.length === 0 && g.client.calls() === 1, "12: a greeting is answered without a tool");
}
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
