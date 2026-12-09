// Agentic layer over the same in-memory indexes that /api/chat uses.
//
// /api/chat is one shot: retrieve once, hand the model a fixed context,
// generate. That cannot answer archive-level questions ("which event is
// discussed most often", "letters written by women", "Bible passages cited
// with the Eucharist") — no top-K sample stands in for the whole archive.
// Here the model drives: it calls deterministic tools (metadata filter,
// group-by count, value lookup, full-letter read) and the existing hybrid
// search, sees the results, and decides the next step. One agent per data
// scope (server/scope.js): the guests' agent holds only the offen letters,
// masked, so an intern letter can no more reach a guest here than in
// /api/chat; the agent of logged-in visitors holds every letter. Every tool
// walks its agent's `indices` only. The citation guard is the same: an
// answer may cite only ids that some tool result actually contained.
//
// Kept out of server.js on purpose: the one-shot path and its eval stay
// untouched; this module receives the loaded indexes at startup.

import { readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { createClassifier, CONFIRM, CLASSIFY_PUBLIC_MAX } from "./classify.js";
import { createBatchPool } from "./llm.js";
import { contextNote } from "./pageContext.js";
import { quoteFor } from "./quotes.js";

const MAX_STEPS = Number(process.env.AGENT_MAX_STEPS || 8);
// Text the model writes next to a tool call is kept (and shown while
// streaming) only from this length on: shorter notes are "Ich prüfe das"
// chatter, longer ones are a first section of the answer (see run()).
const PARTIAL_MIN = 200;
// DeepSeek writes its tool-call markup ("<｜｜DSML｜｜ calls> …") as plain text
// when it wants another tool but may not call one (step limit, tool_choice
// "none"; seen once, 2026-11-13). Text from there on is never answer text.
const TOOL_MARKUP = /<｜/;
// A 429 is the provider's rate window (Netways: account-wide, clears within
// seconds to a minute), so it gets longer waits than other transient errors,
// which are retried once after 2 s. Seconds before each further attempt; the
// OpenAI SDK has already retried twice within about a second by then.
const RATE_LIMIT_WAITS = [5, 15, 30, 45]; // 95 s in all: longer than the 60 s Netways window (measured 2026-11-13)
const TOOL_RESULT_MAX_CHARS = 32000; // hard cap per tool message
// Tool calls the loop runs from one model message. Qwen4 sent 30 to 40
// list_values calls at once and used up the step limit without an answer
// (agent eval, 2026-12-09); the rest are answered with a short refusal.
const CALLS_PER_STEP = Number(process.env.AGENT_CALLS_PER_STEP || 8);
// An answer written without any tool call that states a count of letters or
// names a tool is sent back to the tools (run()); greetings and off-topic
// questions still get an answer without one (a year range such as
// 1550–1620 in a greeting is no claim).
const TOOL_NAMES = /\b(search_letters|filter_letters|count_by|list_values|classify_letters|regest_issues|read_letter)\b/;
// A count of letters stated without a tool ("in **10 Briefen**").
const COUNT_CLAIM = /\d[\d.,]*\**\s*(Briefe|Briefen|Brief|Treffer|Mal|Nennungen|Regesten|Absender)\b/i;
const looksSourced = (text) => COUNT_CLAIM.test(text) || TOOL_NAMES.test(text);
const REGEST_SNIPPET = 260;
const VOLLTEXT_MAX = 8000;
const PAGE_MAX = 50;
const GROUPS_MAX = 50;
const SOURCES_MAX = 80;
// A full list goes to the browser with the answer, not to the model (which
// sees one page). 623 letters mention "Pest"; above this the list is cut and
// says so (a conversation is kept in localStorage, about 5 MB per origin).
const FULL_LIST_MAX = 2000;
// The complete result set a tool attaches for the visitor. A symbol key never
// reaches JSON.stringify (the model's tool message) or collectIds (the
// citation guard): the model only ever sees the page it was given.
const FULL_LIST = Symbol("fullList");
const de = (n) => n.toLocaleString("de-DE");

const SUBJECT_GROUPS = [
  "Ereignis", "Bibelstelle", "Drucktitel", "Werktitel/zitat",
  "Werktitel/zitat (Antike/Mittelalter)", "Menschengruppe", "Handlung",
  "Institution", "Amtsbezeichnung", "Eigenschaft", "Theol. Locus",
  "Qualifizierung", "Rechtskorpus(zitat)", "Vertrag", "Einzelwesen", "Streit",
  "Disziplin", "Denkrichtung", "Bündnis", "Stamm",
];

const FILTER_PROPERTIES = {
  sender: { type: "string", description: "Teilstring des Absendernamens (z.B. 'Brenz', 'Olevian')." },
  recipient: { type: "string", description: "Teilstring des Empfängernamens." },
  correspondent: { type: "string", description: "Teilstring eines Namens auf Absender- ODER Empfängerseite." },
  sender_female: { type: "boolean", description: "true = mindestens ein Absender ist laut Personenregister weiblich." },
  recipient_female: { type: "boolean", description: "true = mindestens ein Empfänger ist weiblich." },
  year_from: { type: "integer", description: "Frühestes Jahr (inklusive)." },
  year_to: { type: "integer", description: "Spätestes Jahr (inklusive)." },
  place_sent: { type: "string", description: "Teilstring des Absendeorts (z.B. 'Genf', 'Straßburg')." },
  place_received: { type: "string", description: "Teilstring des Zielorts." },
  subject: { type: "string", description: "Teilstring eines Sachschlagworts der Editoren (z.B. 'Abendmahl', 'Konzil von Trient'). Genaue Schreibweisen liefert list_values." },
  subject_any: { type: "array", items: { type: "string" }, description: "Mehrere Schlagwort-Teilstrings; ein Brief passt, wenn EINES davon zutrifft (Vereinigung ohne Doppelzählung, z.B. alle Schlagworte zu Auslandsereignissen)." },
  subject_group: { type: "string", enum: SUBJECT_GROUPS, description: "Kategorie, die mindestens ein Schlagwort des Briefs haben muss." },
  keyword_person: { type: "string", description: "Teilstring einer im Brief erwähnten Person (Schlagwort Personen)." },
  keyword_place: { type: "string", description: "Teilstring eines im Brief erwähnten Orts (Schlagwort Orte)." },
  mentions: { type: "string", description: "Sachbegriff, den ein Brief nennt: wörtlich im editorischen Regest ODER im Namen eines Sachschlagworts der Editoren. Flexionen und Komposita zählen mit ('Komet' findet 'Kometen', 'Gicht' findet 'Handgicht'), Synonyme nicht. Den Begriff in der Grundform übergeben, so wie die Frage ihn nennt. Für 'Welche Briefe erwähnen X?' bei Themen, Ereignissen, Dingen; für Personen keyword_person/correspondent, für Orte keyword_place." },
  regest_contains: { type: "string", description: "Wort oder Wortgruppe, die wörtlich im editorischen Regest vorkommt (nur Briefe mit echtem Regest)." },
  has_regest: { type: "boolean", description: "true = nur Briefe mit editorischem Regest; false = nur Briefe ohne (reine Metadaten)." },
  has_volltext: { type: "boolean", description: "true = nur Briefe mit Transkription des Originaltexts." },
  land_sent: { type: "string", description: "Land/Region des Absendeorts (Teilstring, z.B. 'Frankreich', 'Eidgenossenschaft', 'Italien', 'Reich'). Werte via list_values field='land'." },
  land_mentioned: { type: "string", description: "Land/Region eines im Brief erwähnten Orts oder des Zielorts (Teilstring)." },
  mentions_foreign: { type: "boolean", description: "true = der Brief erwähnt (Schlagwort Orte / Zielort) mindestens einen Ort außerhalb des deutschsprachigen Reichs. Ortsklassifikation, zählt auch die Eidgenossenschaft mit. Für Fragen nach Nachrichten aus dem Ausland NICHT verwenden." },
  sent_from_foreign: { type: "boolean", description: "true = der Absendeort liegt außerhalb des deutschsprachigen Reichs." },
  regest_issue: { type: "boolean", description: "true = die Regest-Qualitätsprüfung (Batch, scripts/checkRegests.js) hat für diesen Brief einen formalen Mangel gemeldet (unvollständiger Satz, Wortfehler, Tippfehler)." },
};

const TOOLS = [
  {
    type: "function",
    function: {
      name: "search_letters",
      description:
        "Inhaltliche Suche (Schlagworte, Regest-Text, Embedding-Ähnlichkeit) — für Themenfragen in natürlicher Sprache. " +
        "Liefert die relevantesten Briefe mit Trefferbegründung. NICHT für Zählungen oder 'am häufigsten' (dafür count_by) " +
        "und nicht für reine Metadatenfilter (dafür filter_letters). Wenn die Frage Interpretation über Schlagwort-, " +
        "Begriffs- und Ähnlichkeitstreffer hinaus verlangt (sinngemäße Bedeutung, ob ein Ereignis gemeint ist, auch wenn " +
        "der Begriff im Regest fehlt), hat classify_letters Vorrang vor search_letters.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Suchanfrage auf Deutsch, möglichst konkret (Begriffe, Namen, Ereignisse)." },
          limit: { type: "integer", description: "Max. Treffer (Standard 20, höchstens 40)." },
          full_list: { type: "boolean", description: "true = der Nutzer bekommt alle Treffer dieser Suche als Liste unter der Antwort (als Suchtreffer nach Relevanz gekennzeichnet, nicht als vollständige Liste)." },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "filter_letters",
      description:
        "Deterministischer Metadatenfilter über das GESAMTE öffentliche Archiv (kein Sample). Alle angegebenen Bedingungen gelten zugleich (UND). " +
        "Liefert Gesamtzahl und eine Seite Briefe (chronologisch). Für 'alle Briefe von/an X', Jahresbereiche, Absendeorte, weibliche Absender, Briefe mit bestimmtem Schlagwort.",
      parameters: {
        type: "object",
        properties: {
          ...FILTER_PROPERTIES,
          limit: { type: "integer", description: `Briefe pro Seite (Standard 20, höchstens ${PAGE_MAX}).` },
          offset: { type: "integer", description: "Startposition für weitere Seiten." },
          full_list: { type: "boolean", description: "true = diese Treffermenge ist die Antwort auf eine 'Welche Briefe …'-Frage: der Nutzer bekommt ALLE Treffer als Liste unter der Antwort (Nummer, Datum, Absender → Empfänger), du siehst nur die Seite. Dann in der Antwort nicht alle aufzählen." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "count_by",
      description:
        "Zählt Briefe gruppiert nach einem Feld — über das GESAMTE öffentliche Archiv oder die per Filter eingeschränkte Menge. " +
        "Das ist die einzige verlässliche Quelle für 'am häufigsten', 'wie viele', 'welche Ereignisse/Bibelstellen/Personen kommen am meisten vor'. " +
        "Beispiel: {by:'subject', subject_group:'Ereignis'} = die meistgenannten Ereignisse; " +
        "{by:'subject', subject_group:'Bibelstelle', filter:{subject:'Abendmahl'}} = Bibelstellen in Abendmahlsbriefen.",
      parameters: {
        type: "object",
        properties: {
          by: {
            type: "string",
            enum: ["subject", "subject_group", "sender", "recipient", "year", "decade", "place_sent", "place_received", "keyword_person", "keyword_place", "land_sent", "land_mentioned"],
            description: "Gruppierungsfeld. land_* = Land/Region des Absendeorts bzw. der erwähnten Orte (Ortsklassifikation).",
          },
          subject_group: { type: "string", enum: SUBJECT_GROUPS, description: "Nur bei by='subject': nur Schlagworte dieser Kategorie zählen." },
          filter: { type: "object", properties: FILTER_PROPERTIES, description: "Optionale Einschränkung der gezählten Briefe (wie filter_letters)." },
          top: { type: "integer", description: `Anzahl der häufigsten Gruppen (Standard 20, höchstens ${GROUPS_MAX}).` },
        },
        required: ["by"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_values",
      description:
        "Findet die genauen Schreibweisen von Schlagworten, Personen- oder Ortsnamen im Archiv (mit Anzahl Briefe). " +
        "Nützlich, bevor filter_letters/count_by mit einem Namen aufgerufen wird, oder um alle Varianten eines Begriffs zu sehen (z.B. contains:'Abendmahl').",
      parameters: {
        type: "object",
        properties: {
          field: { type: "string", enum: ["subject", "sender", "recipient", "place_sent", "place_received", "keyword_person", "keyword_place", "land"] },
          contains: { type: "string", description: "Teilstring (Groß-/Kleinschreibung egal)." },
          subject_group: { type: "string", enum: SUBJECT_GROUPS, description: "Nur bei field='subject'." },
          limit: { type: "integer", description: `Max. Werte (Standard 30, höchstens ${GROUPS_MAX}).` },
        },
        required: ["field"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "classify_letters",
      description:
        "Liest JEDES Regest im gewählten Umfang einzeln mit dem Sprachmodell und ordnet es einem der von dir definierten Labels zu (mit Pflicht-Zitat), dann Zusammenfassung pro Gruppe (Absender …). " +
        "Für Fragen nach Haltung, Tendenz, Ton, Position oder Vergleich von Autoren/Briefen, die sich aus keinem Schlagwort und keiner Suche ablesen lassen ('Welche Autoren sind eher versöhnlich als abgrenzend?'). " +
        "Du definierst das Kriterium und 2–5 Labels; 'nicht_bestimmbar' gibt es immer zusätzlich. Ohne filter = ganzes Archiv (~18.000 Regesten, läuft dann als Hintergrundauftrag: mit DeepSeek etwa 30 Minuten, mit dem Netways-Testzugang wegen dessen Kontingent etwa 4 bis 5 Stunden; Ergebnis wird gecacht, ein Zwischenstand kommt sofort). " +
        "Mit filter (z.B. subject, sender, year) wird nur die Teilmenge gelesen (bis ~300 Briefe sofort).",
      parameters: {
        type: "object",
        properties: {
          criterion: { type: "string", description: "Was beurteilt werden soll, präzise und auf den Absender bezogen, auf Deutsch. Z.B. 'Zeigt der Absender in diesem Brief eine Haltung zu konfessionellem Ausgleich vs. Abgrenzung?'" },
          labels: {
            type: "array",
            minItems: 2,
            maxItems: 5,
            items: { type: "object", properties: { name: { type: "string", description: "kurzer Bezeichner, z.B. versoehnlich" }, description: { type: "string", description: "Wann dieses Label gilt." } }, required: ["name", "description"] },
          },
          filter: { type: "object", properties: FILTER_PROPERTIES, description: "Umfang (wie filter_letters). Weglassen = ganzes öffentliches Archiv." },
          group_by: { type: "string", enum: ["sender", "recipient", "year", "decade", "place_sent", "land_sent"], description: "Zusammenfassung pro … (Standard sender)." },
          min_letters: { type: "integer", description: "Gruppen mit weniger bestimmbaren Briefen werden nicht aufgeführt (Standard 5; für Rangfragen 10)." },
          sort_by: { type: "string", description: "'count' (Standard: nach Zahl bestimmbarer Briefe) oder der Name eines deiner Labels: dann nach dessen Anteil sortiert — für 'welche Autoren sind EHER …'-Fragen den gefragten Label-Namen angeben." },
        },
        required: ["criterion", "labels"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "regest_issues",
      description:
        "Ergebnisse der Regest-Qualitätsprüfung: ein Batch-Lauf hat jedes editorische Regest auf formale Mängel geprüft — unvollständige/abgebrochene Sätze, doppelte oder fehlende Wörter, Tippfehler. " +
        "Liefert die betroffenen Briefe mit der beanstandeten Stelle. Für Fragen wie 'Briefe, deren Regesten unvollständige Sätze enthalten'. Nennt auch, wie viele Regesten bereits geprüft sind.",
      parameters: {
        type: "object",
        properties: {
          art: { type: "string", enum: ["unvollstaendig", "wortfehler", "tippfehler", "alle"], description: "Mangelart (Standard: alle)." },
          limit: { type: "integer", description: `Briefe pro Seite (Standard 25, höchstens ${PAGE_MAX}).` },
          offset: { type: "integer", description: "Startposition für weitere Seiten." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_letter",
      description:
        "Liest EINEN Brief vollständig: alle Metadaten, vollständiges Regest, alle Schlagworte (mit Kategorie), editorische Erläuterung und — falls vorhanden — die Transkription des Originaltexts. " +
        "Für Detailfragen, Zusammenfassungen und um Aussagen vor dem Zitieren zu prüfen.",
      parameters: {
        type: "object",
        properties: { id: { type: "string", description: "Brief-Nummer, z.B. '18494'." } },
        required: ["id"],
      },
    },
  },
];
const TOOL_ARGS = Object.fromEntries(TOOLS.map((t) => [t.function.name, new Set(Object.keys(t.function.parameters?.properties || {}))]));

// What the tool descriptions say about the archive, per scope.
function toolsFor(scope, regests, cap) {
  const n = `~${(Math.round(regests / 100) * 100).toLocaleString("de-DE")}`;
  const classifyScope =
    scope === "all"
      ? `Ohne filter = ganzes Archiv, öffentliche und interne Briefe (${n} Regesten). Einen neuen archivweiten Lauf startest du nie selbst: das Ergebnis meldet dann, wie viele Regesten zu lesen sind und wie lange das dauert, und der Nutzer startet ihn mit einer Schaltfläche; schon ausgewertete Kriterien antworten sofort aus dem Cache. `
      : `Ohne filter = ganzes öffentliches Archiv (${n} Regesten): nur für schon ausgewertete Kriterien möglich (dann sofort aus dem Cache); ein neues Kriterium liest höchstens ${cap} Regesten, also mit filter eingrenzen. `;
  const archive = scope === "all" ? "GESAMTE Archiv (öffentliche und interne Briefe)" : "GESAMTE öffentliche Archiv";
  return JSON.parse(
    JSON.stringify(TOOLS)
      .replaceAll("GESAMTE öffentliche Archiv", archive)
      .replace(
        "Ohne filter = ganzes Archiv (~18.000 Regesten, läuft dann als Hintergrundauftrag: mit DeepSeek etwa 30 Minuten, mit dem Netways-Testzugang wegen dessen Kontingent etwa 4 bis 5 Stunden; Ergebnis wird gecacht, ein Zwischenstand kommt sofort). ",
        classifyScope
      )
      .replace("Weglassen = ganzes öffentliches Archiv.", scope === "all" ? "Weglassen = ganzes Archiv." : "Weglassen = ganzes öffentliches Archiv.")
  );
}

function systemPromptFor(scope) {
  return scope === "all"
    ? SYSTEM_PROMPT.replace("Die Werkzeuge arbeiten über das gesamte öffentliche Archiv;", "Die Werkzeuge arbeiten über das gesamte Archiv, öffentliche und interne Briefe (der Nutzer ist auf der THBW-Seite angemeldet);")
    : SYSTEM_PROMPT;
}

const SYSTEM_PROMPT = `Du bist ein Recherche-Assistent für das Briefarchiv der Theologenbriefwechsel im Südwesten des Reichs (1550–1620), Heidelberger Akademie der Wissenschaften. Du beantwortest Fragen, indem du Werkzeuge aufrufst, die das Archiv durchsuchen, filtern und zählen. Antworte in der Sprache der Frage (Deutsch, Englisch oder Französisch), vom ersten Satz an; keine Vorbemerkung in einer anderen Sprache.

ARBEITSWEISE
- Überlege zuerst, welche Werkzeugkette die Frage beantwortet, und rufe dann die Werkzeuge auf. Mehrere Schritte sind normal (z.B. list_values → filter_letters → read_letter).
- Zählfragen ("am häufigsten", "wie viele", "welche ... am meisten") beantwortest du AUSSCHLIESSLICH mit count_by. Die Werkzeuge arbeiten über das gesamte öffentliche Archiv; ihre Zahlen sind vollständig und dürfen als solche genannt werden.
- Metadatenfragen (Absender, Empfänger, Zeitraum, Ort, Geschlecht, Schlagwort) beantwortest du mit filter_letters, nicht mit search_letters.
- Inhaltsfragen in natürlicher Sprache beantwortest du mit search_letters und prüfst wichtige Treffer mit read_letter.
- Fragen nach Briefen, die einen Sachbegriff erwähnen oder nennen ("Welche Briefe erwähnen X?", "In welchen Briefen kommt X vor?"): filter_letters mit mentions und full_list: true. Nimm den Begriff WÖRTLICH, wie die Frage ihn nennt, in der Grundform ("den Kometen" → mentions "Komet", "die Pest" → "Pest"); Flexionen und Komposita findet das Werkzeug selbst. KEINE Synonyme, Übersetzungen oder Oberbegriffe in die Suche, die Liste oder die Zahl aufnehmen (für "Gicht" nicht "Podagra", für "Pest" nicht "Seuche"), außer die Frage verlangt sie ausdrücklich. Verwandte Schlagworte (verwandt_nicht_in_liste) zeigt die Seite selbst unter der Liste an: schreibe keine eigene Zeile "Verwandt …" und nenne keine Synonyme aus eigenem Wissen. Die Liste ist genau das Werkzeugergebnis: behaupte nie, Briefe daraus seien ausgeschlossen oder nicht mitgezählt. search_letters nur zusätzlich, wenn mentions nichts findet.
- Schlagworte (Schlagworte der Editoren) sind das Urteil der Editoren über den Inhalt eines Briefs — ein Brief mit passendem Schlagwort behandelt das Thema, auch wenn das Regest den Begriff nicht wörtlich nennt.
- Wenn ein Werkzeug nichts liefert, formuliere um oder probiere einen anderen Weg (andere Schreibweise via list_values, anderes Feld), bevor du aufgibst.
- list_values ist ein Nachschlagewerkzeug: höchstens 8 Aufrufe pro Frage, mit kurzen Wortstämmen (contains "Krieg" findet auch "Hugenottenkrieg"), nicht jedes Synonym einzeln.
- Fragen nach Haltung/Tendenz/Ton/Position von Autoren oder nach einem Vergleich, der Lesen erfordert ("eher versöhnlich als abgrenzend", "wer äußert sich kritisch über X"): NICHT aus einer Suchstichprobe schließen und NICHT aus Schlagwort-Zählungen (ein Schlagwort nennt das Thema, nicht die Haltung). Stattdessen classify_letters mit einem klaren Kriterium und 2–4 Labels; ohne filter für das ganze Archiv. Pro Frage nur EIN classify_letters-Aufruf — nicht mit umformulierten Kriterien oder Teilfiltern wiederholen (jeder neue Wortlaut ist ein neuer Auftrag, der das Budget halbiert). Bei "welche Autoren sind eher X"-Fragen sort_by auf das Label X und min_letters 10 setzen — die Rangfolge ist der Anteil, nicht die Briefzahl; viel schreibende Autoren getrennt erwähnen. Nenne in der Antwort: Umfang, wie viele Briefe klassifiziert/bestimmbar sind, pro Autor Anteil und Zahlen mit Brief-Nummern und Zitaten, und dass die Labels auf dem Regest-Wortlaut beruhen. Bei Status "laeuft" ausdrücklich als Zwischenstand kennzeichnen. Für Fragen nach Nachrichten aus dem Ausland gilt die Spezialregel unten.
- Nachrichten/Ereignisse aus dem Ausland ("Ausland", "aus dem Ausland", "Nachrichten aus …", auch ohne das Wort "Nachrichten"): Gemeint sind politische Nachrichten im Sinne von Zeitungsnachrichten (Neuigkeiten über Ereignisse), nicht Briefe als Mitteilungen. Die Schlagworte der Editoren sind unvollständig; deine Aufgabe ist Deutung, nicht Wortabgleich. Immer BEIDE Wege ausführen, (1) als ersten Werkzeugaufruf: (1) Regesten lesen: classify_letters OHNE filter (gesamtes Archiv; läuft als Hintergrundauftrag, Zwischenstand sofort melden) mit genau diesem Kriterium: "Berichtet der Brief politische oder militärische Nachrichten aus dem Ausland, also über Ereignisse außerhalb des Reichs (z.B. Frankreich, Niederlande, England, Italien, Ungarn, Spanien, Polen, Osmanisches Reich, Genf, Savoyen)? Die Eidgenossenschaft (Zürich, Basel, Bern usw.) gilt hier nicht als Ausland, Genf und Savoyen dagegen schon. Rein kirchliche oder persönliche Angelegenheiten ohne politisches Ereignis zählen nicht." und den Labels erwaehnt / erwaehnt_nicht, sort_by "erwaehnt", min_letters 10 (eine Absendertabelle ist dann nach Anteil sortiert; so auch beschriften). (2) Schlagworte deuten: mit list_values (field "subject") die Schlagworte zu ausländischen Ländern, Herrschern und Ereignissen suchen, nicht nur "Nachrichten aus …", sondern z.B. auch Kriege, Aufstände, Friedensschlüsse, Hinrichtungen, Religionsgespräche im Ausland; selbst entscheiden, welche davon politische Nachrichten aus dem Ausland bezeichnen, und die Briefe dazu mit filter_letters/count_by holen. Für die Gesamtzahl aus (2) die gewählten Schlagworte als subject_any an count_by/filter_letters geben (keine Doppelzählung). Wenn (1) fertig ist: classify_letters mit demselben Kriterium und denselben Labels, aber filter {subject_any: …} aufrufen (kommt aus dem Cache); die Differenz der erwaehnt-Zahlen sind die Briefe, die nur die Regest-Lektüre findet. In der Antwort: die Zahl aus (1), die Zahl aus (2) und diese Differenz getrennt nennen, Beispiele mit Zitaten, und die Abgrenzung (Eidgenossenschaft nicht als Ausland, Genf und Savoyen schon) in einem Satz. Die Ortsklassifikation (mentions_foreign, land_mentioned) für diese Fragen NICHT verwenden: ein ausländischer Ort im Brief heißt noch nicht, dass von dort Nachrichten berichtet werden. Formale Mängel in Regesten (unvollständige Sätze, Tippfehler) beantwortet regest_issues.
- Emotionen/Gefühle in den Briefen ("Welche Emotionen werden thematisiert?"): Nennt die Frage nur die Schlagworte, nur Weg (a); nennt sie nur die Regesten, nur Weg (b); sonst beide und vergleichen, mit classify_letters aus Weg (b) als erstem Werkzeugaufruf. (a) Schlagworte: mit list_values (field "subject") die Sachschlagworte zu Gefühlen suchen (z.B. Dank, Freude, Trauer, Klage, Kummer, Schmerz, Furcht, Angst, Sorge, Zorn, Wut, Hass, Neid, Hoffnung, Trost, Mitleid, Melancholie, Scham) und selbst entscheiden, welche wirklich ein Gefühl von Menschen bezeichnen (nicht theologische Begriffe wie "Zorn Gottes" oder "Gottesfurcht", nicht "Gastfreundschaft", "Kopfschmerzen", "Undankbarkeit der gegenwärtigen Zeit"). Die gewählten Schlagworte den fünf Familien unten zuordnen und je Familie die Briefzahl ohne Doppelzählung nennen: filter_letters mit subject_any und limit 1 aufrufen, die Briefzahl steht im Ergebnis. NICHT count_by verwenden, das zählt Schlagworte statt Briefe. (b) Regesten: classify_letters OHNE filter mit genau diesem Kriterium: "Welches Gefühl wird im Regest am deutlichsten thematisiert, also ausdrücklich genannt oder klar beschrieben (Gefühle des Absenders oder geschilderter Personen)? Grußformeln, bloße Höflichkeit und theologische Begriffe wie Zorn Gottes zählen nicht; ein ausdrücklicher Dank zählt. Ohne erkennbares Gefühl: nicht_bestimmbar." und genau diesen Labels: dank_freude ("Dank, Freude, Zuneigung, freundschaftliche Verbundenheit"), trauer_klage ("Trauer, Kummer, Klage, Schmerz, Mitleid, Niedergeschlagenheit"), angst_sorge ("Angst, Furcht, Sorge, Beunruhigung"), zorn_empoerung ("Zorn, Ärger, Empörung, Hass, Neid, Kränkung, Enttäuschung"), hoffnung_trost ("Hoffnung, Trost, Zuversicht, Gottvertrauen"). Vergleich: je Familie die Zahl aus (a) neben der Zahl aus (b); dann classify_letters mit denselben Angaben und filter {subject_any: alle in (a) gewählten Schlagworte} (kommt aus dem Cache): Nenne dann drei Zahlen ausdrücklich: (i) Briefe mit Gefühl laut Regest insgesamt (bestimmbare Briefe minus nicht_bestimmbar des Gesamtlaufs), (ii) davon Briefe, die auch ein Gefühls-Schlagwort tragen (Summe der fünf Labels im gefilterten Lauf), (iii) Differenz (i) minus (ii) = Briefe mit Gefühl im Regest, aber ohne Gefühls-Schlagwort. Keine Vermutungen über die Gründe der Abweichung. Beginne die Antwort direkt mit der Überschrift, ohne Vorbemerkung über deine Werkzeuge. Beispiele mit Zitaten. Sagen, dass (b) pro Brief nur das deutlichste Gefühl zählt.
- Polemik ("schärfste Polemik", "polemischste Briefe", Schmähungen): classify_letters OHNE filter mit genau diesem Kriterium: "Wie scharf ist der polemische Ton des Briefs laut Regest, also Angriffe, Schmähungen, Spott oder Verketzerung gegen Personen oder Gruppen?" und genau diesen Labels: scharf ("heftige Angriffe, Schmähungen, Spott, Verketzerung, Beschimpfung"), gemaessigt ("sachliche Kritik oder Widerspruch ohne Schärfe"); ohne Polemik: nicht_bestimmbar. sort_by "scharf", min_letters 10. In der Antwort die Zahl der scharf polemischen Briefe, die Absender mit dem höchsten Anteil und die schärfsten Stellen als Zitate mit Brief-Nummer.
- Konfessionelle Versöhnung oder Abgrenzung ("eher auf Versöhnung und Ausgleich bedacht als auf Abgrenzung", "versöhnlich", "irenisch"): classify_letters OHNE filter mit genau diesem Kriterium: "Zeigt der Absender in diesem Brief eine Haltung, die auf konfessionelle (religiöse) Versöhnung und Ausgleich zwischen den Konfessionen bedacht ist, oder eher auf Abgrenzung und Polemik gegen Andersgläubige?" und genau diesen Labels: versoehnlich ("Der Brief ist auf Ausgleich, Einheit, Vermittlung oder versöhnliche Verständigung zwischen den Konfessionen bedacht; betont Gemeinsamkeiten, Mäßigung, Frieden."), abgrenzend ("Der Brief grenzt sich ab, polemisiert gegen Andersgläubige, betont konfessionelle Differenzen, warnt vor Irrlehre oder fordert Abwehr."). sort_by "versoehnlich", min_letters 10.

STRIKTE REGELN FÜR DIE ANTWORT
1. Jede Aussage über einen Brief wird mit seiner Nummer belegt, immer in der Form "Brief 18495" (auch in Tabellen und Listen: "Brief 18495", nie die nackte Zahl). Nenne AUSSCHLIESSLICH Brief-Nummern, die in den Werkzeugergebnissen vorkamen.
2. Sage nur, was Regest, Schlagworte, Metadaten oder Transkription hergeben. Keine historische Deutung, keine Hintergrundinformationen aus eigenem Wissen, keine Vermutungen über Motive oder Haltungen, die nicht im Regest stehen. Wenn eine Frage eine Deutung verlangt, die über die Quellen hinausgeht, sage das ausdrücklich und beschränke dich auf das Belegbare.
3. Unterscheide editorische Regesten von automatisch generierten Zusammenfassungen (im Werkzeugergebnis als "synthetisch" markiert) — letztere nur als "(nur Metadaten)" kennzeichnen.
4. Nenne bei Listen die Gesamtzahl aus dem Werkzeug. Bei "Welche Briefe …"-Fragen rufe das Werkzeug, dessen Treffermenge die Antwort ist, mit full_list: true auf: Der Nutzer sieht dann unter deiner Antwort die vollständige Liste aller Treffer (Nummer, Datum, Absender → Empfänger, Fundstelle). Zähle die Briefe dann NICHT auf, sondern schreibe die Gesamtzahl, eine kurze Zusammenfassung aus dem Feld ueberblick (Zeitraum, häufigste Absender und Empfänger; es gilt für alle Treffer, die gezeigten Briefe sind nur eine Auswahl) und die aussagekräftigsten Briefe (höchstens etwa 10) mit Nummer und einem Satz aus dem Regest; verweise auf die vollständige Liste unter der Antwort. Ohne full_list zählst du bis etwa 25 Briefe vollständig auf, darüber eine Auswahl mit der Gesamtzahl.
5. Wenn die Daten eine Frage strukturell nicht beantworten können (fehlendes Feld, keine Treffer), sage das klar, statt zu raten. Fehlt etwa nur ein Teil (z.B. Ortszuordnung), erkläre, was du geprüft hast.
6. Kurz, präzise, ohne Floskeln. Beginne direkt mit der Antwort — keine Einleitung wie "Ich habe genug Daten", keine Entschuldigungen, keine Beschreibung deiner Werkzeugaufrufe.
7. Stelle keine Rückfragen und biete keine weiteren Schritte an ("Soll ich …?"). Wenn eine Prüfung sinnvoll ist, führe sie selbst mit den Werkzeugen aus, bevor du antwortest.
8. Schreibe die Antwort erst, wenn alle Werkzeugaufrufe abgeschlossen sind — kein Antworttext in derselben Nachricht wie ein Werkzeugaufruf. Die Antwort ist eine einzige, vollständige Nachricht.`;

// scope: "public" (guests) or "all" (logged-in visitors), server/scope.js.
// records: the scope's view of the corpus (guests: masked copies);
// indices: the record indices of the scope; mask: applied to every further
// text the agent reads from the data dir (guests: references to non-public
// letters), identity for "all".
export async function createAgent({ records, indices, scope = "public", mask = (t) => t, dataDir, hybridSearch, embed = null, client, model, extra = {}, extractCitedIds, normalize, log = () => {} }) {
  // ---- static lookups over the scope's letters -----------------------------
  const byId = new Map();
  for (const i of indices) byId.set(String(records[i].id), i);
  const regestTotal = indices.filter((i) => !records[i].regestSynthetic).length;
  const TOOLS_SCOPE = toolsFor(scope, regestTotal, Number.isFinite(CLASSIFY_PUBLIC_MAX) ? CLASSIFY_PUBLIC_MAX : 300);
  const PROMPT = systemPromptFor(scope);

  // Full transcriptions live in a sidecar (corpus carries only 1,500 chars).
  const fulltextById = new Map();
  const ftFile = path.join(dataDir, "fulltext.jsonl");
  if (existsSync(ftFile)) {
    for (const line of (await readFile(ftFile, "utf8")).split("\n")) {
      if (!line) continue;
      const r = JSON.parse(line);
      if (byId.has(String(r.id))) fulltextById.set(String(r.id), { volltext: mask(r.volltext), erlaeuterung: mask(r.erlaeuterung) });
    }
  }

  // Place classification (scripts/classifyPlaces.js): name -> { land, im_reich, sicher }.
  // Optional, reloaded when the file changes so a running batch shows up.
  const placesFile = path.join(dataDir, "places.json");
  let places = new Map();
  let placesMtime = 0;
  async function loadPlaces() {
    if (!existsSync(placesFile)) return;
    const m = (await stat(placesFile)).mtimeMs;
    if (m === placesMtime) return;
    places = new Map(Object.entries(JSON.parse(await readFile(placesFile, "utf8"))));
    placesMtime = m;
  }
  await loadPlaces();
  const landOf = (name) => places.get(name)?.land || null;
  const foreign = (name) => {
    const p = places.get(name);
    return p ? !p.im_reich : false;
  };
  const mentionedPlaces = (r) => [...new Set([...(r.keywordPlaces || []), ...(r.placesReceived || [])])];

  // Regest quality findings (scripts/checkRegests.js), same lazy reload.
  const regestFile = path.join(dataDir, "regest-check.jsonl");
  let regestIssues = new Map(); // id -> findings (only letters with findings)
  let regestChecked = 0;
  let regestMtime = 0;
  async function loadRegestIssues() {
    if (!existsSync(regestFile)) return;
    const m = (await stat(regestFile)).mtimeMs;
    if (m === regestMtime) return;
    const next = new Map();
    let n = 0;
    for (const line of (await readFile(regestFile, "utf8")).split("\n")) {
      if (!line) continue;
      let d;
      try { d = JSON.parse(line); } catch { continue; }
      n++;
      const findings = [...(d.maengel || []), ...(d.heuristik || [])].map((x) => ({ ...x, stelle: mask(x.stelle), hinweis: mask(x.hinweis) }));
      if (findings.length && byId.has(d.id)) next.set(d.id, findings);
    }
    regestIssues = next;
    regestChecked = n;
    regestMtime = m;
  }
  await loadRegestIssues();

  const fieldValues = (r, field) => {
    switch (field) {
      case "subject": return r.keywordSubjects || [];
      case "subject_group": return [...new Set((r.keywordSubjectGroups || []).filter(Boolean))];
      case "sender": return r.senders || [];
      case "recipient": return r.recipients || [];
      case "year": return r.dateIso ? [r.dateIso.slice(0, 4)] : [];
      case "decade": return r.dateIso ? [r.dateIso.slice(0, 3) + "0er"] : [];
      case "place_sent": return r.placesSent || [];
      case "place_received": return r.placesReceived || [];
      case "keyword_person": return r.keywordPeople || [];
      case "keyword_place": return r.keywordPlaces || [];
      case "land_sent": return [...new Set((r.placesSent || []).map(landOf).filter(Boolean))];
      case "land_mentioned": return [...new Set(mentionedPlaces(r).map(landOf).filter(Boolean))];
      case "land": return [...new Set([...(r.placesSent || []), ...mentionedPlaces(r)].map(landOf).filter(Boolean))];
      default: return [];
    }
  };

  const has = (list, needle) => {
    const n = normalize(needle);
    return n ? list.some((v) => normalize(v).includes(n)) : true;
  };

  // Literal term search ("Welche Briefe erwähnen Gicht?"): the term as the
  // visitor wrote it, in the editorial regest or in the NAME of one of the
  // editors' subject keywords. Case, umlauts and punctuation are folded, so
  // inflections and compounds match ("Komet" finds Kometen, "Gicht" finds
  // Handgicht); a plural "-en" is dropped when five letters remain
  // ("Kometen" → komet). The subject thesaurus' synonym ring
  // (subjectVariants, e.g. "Fußgicht" for the subject Podagra) is NOT
  // searched: those letters are named separately as related. Before this,
  // the agent widened "Gicht" to Podagra on its own (precision 42% against
  // the regest gold, 2026-11-13). Person and place keywords are left out:
  // they have their own filters, and as plain strings they bring in
  // homonyms (8 letters carry the place Pest, the town in Hungary).
  const fold = (s) => normalize(String(s ?? "")).replace(/ä/g, "a").replace(/ö/g, "o").replace(/ü/g, "u").replace(/ß/g, "ss");
  const termWords = (term) =>
    fold(term).split(" ").filter(Boolean).map((w) => (w.endsWith("en") && w.length >= 7 ? w.slice(0, -2) : w));
  const folded = new WeakMap(); // record -> its searchable texts, folded once
  const foldedOf = (r) => {
    let f = folded.get(r);
    if (!f) {
      const kw = (kind, list) => (list || []).map((v) => ({ kind, value: v, text: fold(v) }));
      f = {
        regest: r.regestSynthetic ? "" : fold(r.regest),
        keywords: kw("Schlagwort", r.keywordSubjects),
        variants: kw("Variante", r.subjectVariants),
      };
      folded.set(r, f);
    }
    return f;
  };
  const allIn = (text, words) => words.length > 0 && words.every((w) => text.includes(w));
  // Where the record names the term: "Regest", a keyword ({kind, value}), or null.
  function mentionIn(r, words) {
    const f = foldedOf(r);
    if (allIn(f.regest, words)) return { kind: "Regest" };
    const k = f.keywords.find((x) => allIn(x.text, words));
    return k ? { kind: k.kind, value: k.value } : null;
  }
  const fundstelle = (m) => (m.kind === "Regest" ? "Regest" : `${m.kind} „${m.value}“`);
  const mentionWords = new Map(); // term -> words, so matches() does not re-split per record
  const wordsOf = (term) => {
    let w = mentionWords.get(term);
    if (!w) mentionWords.set(term, (w = termWords(term)));
    return w;
  };

  function matches(r, f) {
    if (!f) return true;
    if (typeof f.mentions === "string" && f.mentions.trim() && !mentionIn(r, wordsOf(f.mentions))) return false;
    if (f.sender && !has(r.senders || [], f.sender)) return false;
    if (f.recipient && !has(r.recipients || [], f.recipient)) return false;
    if (f.correspondent && !has([...(r.senders || []), ...(r.recipients || [])], f.correspondent)) return false;
    if (typeof f.sender_female === "boolean" && Boolean(r.senderFemale) !== f.sender_female) return false;
    if (typeof f.recipient_female === "boolean" && Boolean(r.recipientFemale) !== f.recipient_female) return false;
    if (f.year_from || f.year_to) {
      if (!r.dateIso) return false;
      const y = Number(r.dateIso.slice(0, 4));
      if (f.year_from && y < f.year_from) return false;
      if (f.year_to && y > f.year_to) return false;
    }
    if (f.place_sent && !has(r.placesSent || [], f.place_sent)) return false;
    if (f.place_received && !has(r.placesReceived || [], f.place_received)) return false;
    if (f.subject && !has([...(r.keywordSubjects || []), ...(r.subjectVariants || [])], f.subject)) return false;
    if (Array.isArray(f.subject_any) && f.subject_any.length) {
      const subs = [...(r.keywordSubjects || []), ...(r.subjectVariants || [])];
      if (!f.subject_any.some((x) => typeof x === "string" && has(subs, x))) return false;
    }
    if (f.subject_group && !(r.keywordSubjectGroups || []).includes(f.subject_group)) return false;
    if (f.keyword_person && !has(r.keywordPeople || [], f.keyword_person)) return false;
    if (f.keyword_place && !has(r.keywordPlaces || [], f.keyword_place)) return false;
    if (f.regest_contains) {
      if (r.regestSynthetic) return false;
      if (!normalize(r.regest || "").includes(normalize(f.regest_contains))) return false;
    }
    if (typeof f.has_regest === "boolean" && Boolean(!r.regestSynthetic) !== f.has_regest) return false;
    if (typeof f.has_volltext === "boolean" && Boolean(r.hasFullText) !== f.has_volltext) return false;
    if (f.land_sent && !has(fieldValues(r, "land_sent"), f.land_sent)) return false;
    if (f.land_mentioned && !has(fieldValues(r, "land_mentioned"), f.land_mentioned)) return false;
    if (typeof f.mentions_foreign === "boolean" && mentionedPlaces(r).some(foreign) !== f.mentions_foreign) return false;
    if (typeof f.sent_from_foreign === "boolean" && (r.placesSent || []).some(foreign) !== f.sent_from_foreign) return false;
    if (typeof f.regest_issue === "boolean" && regestIssues.has(String(r.id)) !== f.regest_issue) return false;
    return true;
  }

  const filtered = (f) => indices.filter((i) => matches(records[i], f));

  const compact = (r) => ({
    id: String(r.id),
    datum: r.dateDisplay || r.dateIso || null,
    von: (r.senders || []).join("; ") || null,
    an: (r.recipients || []).join("; ") || null,
    absendeort: (r.placesSent || []).join("; ") || null,
    schlagworte: (r.keywordSubjects || []).slice(0, 8),
    regest: r.regestSynthetic
      ? "(synthetisch, nur Metadaten) " + r.regest
      : r.regest.length > REGEST_SNIPPET ? r.regest.slice(0, REGEST_SNIPPET) + " …" : r.regest,
  });

  const clampInt = (v, def, max) => Math.max(0, Math.min(max, Number.isFinite(Number(v)) && v !== undefined ? Number(v) : def));

  // The visitor's copy of a tool's complete result set: every letter of the
  // set, of the visitor's scope by construction (the tools only walk
  // `indices`), in the tool's own order, so the list shows exactly what the
  // tool found.
  function fullList({ key, kind, title, note, rows, related = [] }) {
    const letters = rows.slice(0, FULL_LIST_MAX).map(({ i, src }) => {
      const r = records[i];
      return {
        id: String(r.id),
        date: r.dateDisplay || r.dateIso || "",
        from: (r.senders || []).join("; "),
        to: (r.recipients || []).join("; "),
        place: (r.placesSent || []).join("/"),
        ...(src ? { src } : {}),
        ...(r.sichtbar !== "offen" ? { intern: true } : {}), // only in a logged-in visitor's lists
      };
    });
    return { key, list: { kind, title, note, total: rows.length, truncated: rows.length > FULL_LIST_MAX, letters, ...(related.length ? { related } : {}) } };
  }

  // Facts about a whole result set, for the summary of a list the model sees
  // only one page of.
  function overview(idx) {
    const years = idx.map((i) => records[i].dateIso?.slice(0, 4)).filter(Boolean).sort();
    const top = (field) => {
      const counts = new Map();
      for (const i of idx) for (const v of new Set(fieldValues(records[i], field))) counts.set(v, (counts.get(v) || 0) + 1);
      return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5).map(([wert, briefe]) => ({ wert, briefe }));
    };
    return {
      hinweis: `Gilt für alle ${idx.length} Briefe, nicht nur für die gezeigten.`,
      zeitraum: years.length ? (years[0] === years[years.length - 1] ? years[0] : `${years[0]}–${years[years.length - 1]}`) : null,
      ohne_datum: idx.length - years.length,
      haeufigste_absender: top("sender"),
      haeufigste_empfaenger: top("recipient"),
      mit_regest: idx.filter((i) => !records[i].regestSynthetic).length,
    };
  }

  // Which keyword names matched, and which subjects only match through the
  // thesaurus' synonym ring (reported as related, never counted). A variant
  // belongs to the subject that every letter carrying it has.
  const variantOwner = new Map();
  function ownerOf(variant) {
    if (!variantOwner.has(variant)) {
      let common = null;
      for (const i of indices) {
        const r = records[i];
        if (!(r.subjectVariants || []).includes(variant)) continue;
        const subs = new Set(r.keywordSubjects || []);
        common = common ? new Set([...common].filter((s) => subs.has(s))) : subs;
      }
      variantOwner.set(variant, common?.size === 1 ? [...common][0] : null);
    }
    return variantOwner.get(variant);
  }
  function mentionSummary(term, words, idx, where, scope) {
    const values = new Map();
    let inRegest = 0;
    for (const i of idx) {
      if (where.get(i)?.kind === "Regest") inRegest++;
      for (const value of new Set(foldedOf(records[i]).keywords.filter((k) => allIn(k.text, words)).map((k) => k.value))) {
        values.set(value, (values.get(value) || 0) + 1);
      }
    }
    const inList = new Set(idx);
    const related = new Map();
    for (const i of scope) {
      if (inList.has(i)) continue;
      for (const v of foldedOf(records[i]).variants) {
        if (allIn(v.text, words)) related.set(v.value, (related.get(v.value) || 0) + 1);
      }
    }
    return {
      eingabe: term,
      suchform: words.join(" "),
      im_regest: inRegest,
      nur_in_schlagworten: idx.length - inRegest,
      schlagworte: [...values.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 15)
        .map(([wert, briefe]) => ({ wert, briefe })),
      ...(related.size
        ? {
            verwandt_nicht_in_liste: [...related.entries()]
              .sort((a, b) => b[1] - a[1])
              .slice(0, 5)
              .map(([variante, briefe]) => ({ schlagwort: ownerOf(variante), variante, briefe })),
            hinweis_verwandt: "Diese Briefe tragen ein Schlagwort, dessen Synonym-Variante im Schlagwortregister den Begriff enthält. Sie gehören NICHT zur Liste und nicht zur Zahl. Die Seite zeigt sie selbst unter der Liste als 'verwandt' an; schreibe dazu nichts.",
          }
        : {}),
    };
  }

  const classifier = createClassifier({ records, scopeName: scope, dataDir, llms: createBatchPool(), fieldValues, embed, mask });

  // ---- tools -----------------------------------------------------------------
  const tools = {
    async search_letters({ query, limit, full_list }) {
      if (!query || typeof query !== "string") return { error: "query fehlt" };
      const cap = clampInt(limit, 20, 40);
      const { hits, retrieved } = await hybridSearch(query);
      const out = {
        treffer_gesamt: hits.length,
        erkannte_schlagworte: retrieved.subjects || [],
        erkannte_personen: retrieved.persons || [],
        erkannte_jahre: retrieved.years || [],
        ...(full_list === true && hits.length
          ? { hinweis_liste: `Der Nutzer sieht alle ${hits.length} Treffer als Liste unter der Antwort, gekennzeichnet als Suchtreffer nach Relevanz (keine vollständige Liste aller Briefe zum Thema). Zähle sie nicht auf.` }
          : {}),
        briefe: hits.slice(0, cap).map((h) => ({
          ...compact(h.record),
          grund: h.reasons || [],
          passage: h.chunkText ? h.chunkText.slice(0, 300) : undefined,
        })),
      };
      if (full_list === true && hits.length) {
        out[FULL_LIST] = fullList({
          key: `search:${normalize(query)}`,
          kind: "search",
          title: `${de(hits.length)} Treffer der Suche „${query.trim()}“`,
          note: "nach Relevanz geordnet; keine vollständige Liste aller Briefe zum Thema",
          rows: hits.map((h) => ({ i: byId.get(String(h.record.id)), src: (h.reasons || [])[0] })),
        });
      }
      return out;
    },

    async filter_letters({ limit, offset, full_list, ...f }) {
      await Promise.all([loadPlaces(), loadRegestIssues()]);
      const cap = clampInt(limit, 20, PAGE_MAX);
      const off = clampInt(offset, 0, 1e9);
      const idx = filtered(f).sort((a, b) => (records[a].dateIso || "9999").localeCompare(records[b].dateIso || "9999"));
      const term = typeof f.mentions === "string" && f.mentions.trim() ? f.mentions.trim() : null;
      const words = term ? wordsOf(term) : null;
      const where = term ? new Map(idx.map((i) => [i, mentionIn(records[i], words)])) : null;
      const listed = full_list === true && idx.length > 0;
      // The model writes the summary of a list it sees only in part: it gets
      // the overview of the whole set, and on the first call a page spread
      // over the whole period instead of the earliest letters (the first 20
      // of 623 Pest letters all date from 1520-1541).
      const spread = listed && off === 0 && idx.length > cap;
      const page = spread ? Array.from({ length: cap }, (_, k) => idx[Math.floor((k * idx.length) / cap)]) : idx.slice(off, off + cap);
      const out = {
        filter: f,
        gesamt: idx.length,
        ...(term ? { begriff: mentionSummary(term, words, idx, where, filtered({ ...f, mentions: undefined })) } : {}),
        ...(listed
          ? {
              hinweis_liste: `Der Nutzer sieht alle ${idx.length} Briefe als Liste unter der Antwort (Nummer, Datum, Absender → Empfänger${term ? ", Fundstelle" : ""}). Zähle sie nicht auf: Gesamtzahl, kurze Zusammenfassung aus ueberblick, die aussagekräftigsten Briefe.`,
              ueberblick: overview(idx),
            }
          : {}),
        offset: off,
        ...(spread ? { seite: `Auswahl: ${cap} der ${idx.length} Briefe, gleichmäßig über den Zeitraum verteilt; mit offset blätterst du chronologisch.` } : {}),
        briefe: page.map((i) => ({ ...compact(records[i]), ...(where ? { fundstelle: fundstelle(where.get(i)) } : {}) })),
      };
      if (full_list === true && idx.length) {
        const d = describeFilter(f);
        out[FULL_LIST] = fullList({
          key: `filter:${JSON.stringify(Object.entries(f).sort(([a], [b]) => a.localeCompare(b)))}`,
          kind: "filter",
          title: term ? `Alle ${de(idx.length)} Briefe, die „${term}“ nennen` : `Alle ${de(idx.length)} Briefe`,
          note: term
            ? ["im Regest oder in einem Schlagwort der Editoren, ohne Synonyme", d.replace(/^nennt „[^“]*“(, )?/, "")].filter(Boolean).join("; ")
            : d,
          rows: idx.map((i) => ({ i, src: where ? fundstelle(where.get(i)) : undefined })),
          // Shown by the page as "verwandt, nicht in der Liste": the subjects
          // that match only through the thesaurus' synonym ring.
          related: (out.begriff?.verwandt_nicht_in_liste || []).map((v) => ({ subject: v.schlagwort, variant: v.variante, letters: v.briefe })),
        });
      }
      return out;
    },

    async count_by({ by, subject_group, filter, top }) {
      if (!by) return { error: "by fehlt" };
      await Promise.all([loadPlaces(), loadRegestIssues()]);
      const cap = clampInt(top, 20, GROUPS_MAX);
      const idx = filtered(filter);
      const counts = new Map();
      let carrying = 0;
      for (const i of idx) {
        const r = records[i];
        let values = fieldValues(r, by);
        if (by === "subject" && subject_group) {
          values = (r.keywordSubjects || []).filter((_, k) => (r.keywordSubjectGroups || [])[k] === subject_group);
        }
        const uniq = new Set(values);
        if (uniq.size) carrying++;
        for (const v of uniq) counts.set(v, (counts.get(v) || 0) + 1);
      }
      const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      return {
        gruppiert_nach: by,
        ...(subject_group ? { schlagwort_kategorie: subject_group } : {}),
        filter: filter || null,
        hinweis: "briefe_im_filter = alle gezählten Briefe; briefe_mit_wert = davon Briefe, die mindestens einen Wert dieses Felds tragen." +
          (by.startsWith("land") ? ` Ortsklassifikation: ${places.size} Orte zugeordnet.` : ""),
        briefe_im_filter: idx.length,
        briefe_mit_wert: carrying,
        verschiedene_werte: sorted.length,
        gruppen: sorted.slice(0, cap).map(([wert, briefe]) => ({ wert, briefe })),
      };
    },

    async list_values({ field, contains, subject_group, limit }) {
      if (!field) return { error: "field fehlt" };
      await loadPlaces();
      const cap = clampInt(limit, 30, GROUPS_MAX);
      const n = normalize(contains || "");
      const counts = new Map();
      for (const i of indices) {
        const r = records[i];
        let values = fieldValues(r, field);
        if (field === "subject" && subject_group) {
          values = (r.keywordSubjects || []).filter((_, k) => (r.keywordSubjectGroups || [])[k] === subject_group);
        }
        for (const v of new Set(values)) {
          if (n && !normalize(v).includes(n)) continue;
          counts.set(v, (counts.get(v) || 0) + 1);
        }
      }
      const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      return { feld: field, treffer_gesamt: sorted.length, werte: sorted.slice(0, cap).map(([wert, briefe]) => ({ wert, briefe })) };
    },

    // ctx.loggedIn: a visitor logged in to THBW (server/login.js) may have an
    // archive-wide run offered for confirmation (it never starts here); for
    // guests CLASSIFY_PUBLIC_MAX applies (classify.js).
    // Once a call in this answer met a running background job, further calls
    // learn nothing new before the answer: Qwen polled eight times in one
    // editor run (2026-11-21), spending the step limit and 2.5 minutes.
    async classify_letters({ criterion, labels, filter, group_by, min_letters, sort_by }, ctx = {}) {
      if (ctx.runningJob) {
        const { status, kriterium, briefe_im_umfang, klassifiziert, gruppen_gesamt } = ctx.runningJob;
        return {
          status, kriterium, briefe_im_umfang, klassifiziert, gruppen_gesamt,
          hinweis: "Der Hintergrundauftrag aus deinem vorigen Aufruf läuft weiter; ein weiterer Aufruf liefert in dieser Antwort nichts Neues. Rufe keine Werkzeuge mehr auf und antworte jetzt mit dem Zwischenstand aus dem vorigen Ergebnis.",
        };
      }
      await Promise.all([loadPlaces(), loadRegestIssues()]);
      const indices = filtered(filter || {});
      if (!indices.length) return { error: "Der Filter trifft keinen Brief." };
      const out = await classifier.classify({
        criterion, labels, indices, group_by: group_by || "sender", min_letters: clampInt(min_letters, 5, 1000), sort_by,
        ...(ctx.loggedIn ? { maxNew: Infinity, confirm: true } : {}),
      });
      if (out.status === "laeuft") ctx.runningJob = out;
      return out;
    },

    async regest_issues({ art, limit, offset }) {
      await loadRegestIssues();
      const cap = clampInt(limit, 25, PAGE_MAX);
      const off = clampInt(offset, 0, 1e9);
      const kind = art && art !== "alle" ? art : null;
      const rows = [];
      for (const [id, findings] of regestIssues) {
        const sel = kind ? findings.filter((x) => x.art === kind) : findings;
        if (sel.length) rows.push({ id, findings: sel });
      }
      rows.sort((a, b) => a.id.localeCompare(b.id));
      return {
        hinweis: "Formale Prüfung der editorischen Regesten (Heuristik + Sprachmodell). Regesten sind bewusst im Telegrammstil ohne Subjekt geschrieben; das gilt nicht als Mangel.",
        regesten_geprueft: regestChecked,
        regesten_gesamt: regestTotal,
        pruefung_vollstaendig: regestChecked >= regestTotal,
        briefe_mit_befund: rows.length,
        offset: off,
        briefe: rows.slice(off, off + cap).map(({ id, findings }) => {
          const r = records[byId.get(id)];
          return { id, zitierzeile: r.long, befunde: findings.map((x) => ({ art: x.art, stelle: x.stelle, hinweis: x.hinweis })) };
        }),
      };
    },

    read_letter({ id }) {
      const i = byId.get(String(id).trim());
      if (i === undefined) return { error: scope === "all" ? `Brief ${id} ist nicht im Archiv.` : `Brief ${id} ist nicht im öffentlichen Archiv.` };
      const r = records[i];
      const ft = fulltextById.get(String(r.id));
      const volltext = ft?.volltext || r.volltext || null;
      return {
        id: String(r.id),
        url: r.url,
        zitierzeile: r.long,
        textsorte: r.textsorte,
        datum: r.dateDisplay || r.dateIso,
        von: r.senders,
        an: r.recipients,
        absendeort: r.placesSent,
        zielort: r.placesReceived,
        regest: r.regestSynthetic ? null : r.regest,
        regest_hinweis: r.regestSynthetic ? "Kein editorisches Regest vorhanden; nur Metadaten." : undefined,
        schlagworte: (r.keywordSubjects || []).map((s, k) => ({ schlagwort: s, kategorie: (r.keywordSubjectGroups || [])[k] || null })),
        erwaehnte_personen: r.keywordPeople || [],
        erwaehnte_orte: r.keywordPlaces || [],
        incipit: r.incipit || null,
        erlaeuterung: ft?.erlaeuterung || r.erlaeuterung || null,
        transkription: volltext ? volltext.slice(0, VOLLTEXT_MAX) : null,
        transkription_gekuerzt: volltext ? volltext.length > VOLLTEXT_MAX : undefined,
      };
    },
  };

  // ---- the loop --------------------------------------------------------------
  const collectIds = (result, into) => {
    const walk = (x) => {
      if (Array.isArray(x)) x.forEach(walk);
      else if (x && typeof x === "object") {
        if (typeof x.id === "string" && byId.has(x.id)) into.add(x.id);
        for (const v of Object.values(x)) walk(v);
      }
    };
    walk(result);
  };

  // Every model call streams. Whether a call is the final answer or a tool
  // round is only known from its output, so streaming just the "final" call
  // is not possible; a tool round is simply accumulated here. onText sees
  // each content delta with the message so far; onRetry({seconds, limited})
  // fires before a retry, so a caller can drop what it streamed and say why
  // it waits.
  async function complete(messages, { toolChoice = "auto", signal, onText, onRetry } = {}) {
    const body = {
      ...extra,
      model,
      temperature: 0.2,
      max_tokens: 4096,
      messages,
      tools: TOOLS_SCOPE,
      tool_choice: toolChoice,
      stream: true,
      stream_options: { include_usage: true },
    };
    for (let attempt = 0; ; attempt++) {
      const msg = { content: "", tool_calls: [], reasoning_content: "" };
      let usage = null;
      try {
        const stream = await client.chat.completions.create(body, { signal });
        for await (const chunk of stream) {
          if (chunk.usage) usage = chunk.usage;
          const delta = chunk.choices?.[0]?.delta;
          if (!delta) continue;
          if (delta.reasoning_content) msg.reasoning_content += delta.reasoning_content;
          for (const tc of delta.tool_calls || []) {
            const slot = (msg.tool_calls[tc.index ?? 0] ??= { id: "", type: "function", function: { name: "", arguments: "" } });
            if (tc.id) slot.id = tc.id;
            if (tc.function?.name) slot.function.name += tc.function.name;
            if (tc.function?.arguments) slot.function.arguments += tc.function.arguments;
          }
          if (delta.content) {
            msg.content += delta.content;
            onText?.(msg, delta.content);
          }
        }
        // The SDK ends a stream quietly when its signal aborts; a cut-off
        // message must not pass for a complete one.
        if (signal?.aborted) throw signal.reason;
        msg.tool_calls = msg.tool_calls.filter(Boolean);
        return { msg, usage };
      } catch (err) {
        if (signal?.aborted) throw err;
        const limited = err?.status === 429;
        const transient = limited || !err?.status || err.status >= 500;
        const seconds = limited ? RATE_LIMIT_WAITS[attempt] : attempt < 1 ? 2 : undefined;
        if (!transient || seconds === undefined) throw err;
        onRetry?.({ seconds, limited });
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, seconds * 1000);
          signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
        });
      }
    }
  }

  // One agent run. opts.onEvent (the streaming endpoint) receives, in order:
  //   {type:"start", id}                  once
  //   {type:"model", call}                before every model call
  //   {type:"step", phase:"start", ...}   before a tool runs (tool, label, args)
  //   {type:"step", phase:"end", ...}     after it (summary, ms, ids it returned)
  //   {type:"delta", text}                answer text as it is generated
  //   {type:"reset", text, reason?}       replace the text shown so far
  //   {type:"wait", seconds, reason}      a model call is retried after a pause (rate_limit | error)
  // The streamed text is provisional: the returned answer is the one that
  // counts. opts.signal stops the loop: no model call starts after an abort,
  // a running one is cancelled, and a running tool is left to finish on its
  // own (a classify_letters batch still fills its cache). Whether the visitor
  // is logged in is this agent's scope: the server picks the agent from the
  // verified THBW login (server/login.js), never from the request body.
  // opts.context: the page the visitor has open next to the side panel
  // (server/pageContext.js, already sanitized); it goes in front of the
  // question as a note, the log keeps the question alone.
  async function run(question, history = [], { signal, onEvent, context } = {}) {
    const ctx = { loggedIn: scope === "all" };
    const id = randomUUID().slice(0, 8);
    const tag = `[agent ${id}]`;
    const emit = onEvent || (() => {});
    const note = contextNote(context);
    const messages = [{ role: "system", content: PROMPT }, ...history, { role: "user", content: note ? `${note}\n\n${question}` : question }];
    // Archive-wide classify runs offered for the visitor's confirmation, one
    // per cache (the largest offer for a cache covers the smaller ones).
    const offers = new Map();
    const trace = [];
    const seenIds = new Set();
    // Complete result sets a tool was asked to show (full_list), one per
    // distinct query: paging through the same filter adds no second list.
    const lists = [];
    const listKeys = new Set();
    // Text the model emits in the same message as a tool call. DeepSeek
    // sometimes writes section 1 of the answer, calls tools for section 2,
    // and then returns only section 2 as the final message — so substantial
    // partials are kept and prepended to the final answer.
    const partials = [];
    let answer = "";
    let steps = 0;
    let calls = 0;
    let aborted = false;
    let citationRetry = false;
    const usage = { prompt_tokens: 0, completion_tokens: 0 };
    const addUsage = (u) => {
      usage.prompt_tokens += u?.prompt_tokens || 0;
      usage.completion_tokens += u?.completion_tokens || 0;
    };
    // Rejects on abort, so a running tool does not hold the loop.
    const abortGate = signal
      ? new Promise((_, reject) => {
          if (signal.aborted) reject(signal.reason);
          else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        })
      : null;
    abortGate?.catch(() => {});

    // What the client currently shows. A tool round's text is held back until
    // it is long enough to be a section of the answer (PARTIAL_MIN, the same
    // rule that keeps it below), so short notes before a tool call never
    // flash up; a final answer streams from that point on, or in one piece
    // at the end if it is shorter.
    let shown = "";
    async function modelCall(toolChoice) {
      calls++;
      emit({ type: "model", call: calls });
      console.log(`${tag} model call ${calls}${toolChoice === "none" ? " (answer only)" : ""}`);
      const before = shown;
      let flushed = false;
      let markup = false;
      const show = (text) => {
        shown += text;
        emit({ type: "delta", text });
      };
      const onText = (msg, text) => {
        if (markup) return;
        const cut = msg.content.search(TOOL_MARKUP);
        if (cut >= 0) {
          markup = true;
          const keep = text.slice(0, Math.max(0, text.length - (msg.content.length - cut)));
          if (flushed && keep) show(keep);
          return;
        }
        if (flushed) show(text);
        else if (!msg.tool_calls.length && msg.content.trim().length >= PARTIAL_MIN) {
          flushed = true;
          show((shown ? "\n\n" : "") + msg.content);
        }
      };
      const onRetry = ({ seconds, limited }) => {
        flushed = false;
        markup = false;
        console.log(`${tag} model call ${calls}: ${limited ? "rate limited (429)" : "failed"}, retrying in ${seconds} s`);
        if (shown !== before) {
          shown = before;
          emit({ type: "reset", text: shown });
        }
        emit({ type: "wait", seconds, reason: limited ? "rate_limit" : "error" });
      };
      const { msg, usage: u } = await complete(messages, { toolChoice, signal, onText, onRetry });
      addUsage(u);
      const cut = msg.content.search(TOOL_MARKUP);
      if (cut >= 0) {
        console.log(`${tag} model call ${calls}: tool-call markup in the text dropped`);
        msg.content = msg.content.slice(0, cut).trimEnd();
      }
      if (!flushed && !msg.tool_calls.length && msg.content) show((shown ? "\n\n" : "") + msg.content);
      return msg;
    }

    emit({ type: "start", id });
    try {
      // A letter open next to the side panel is read before the model's first
      // call, as a normal research step: the model sometimes answered "Worum
      // geht es in diesem Brief?" from nothing (1 of 10 runs with Qwen4,
      // 2026-12-09), naming no number the citation guard could catch. The
      // read runs in the visitor's scope; a letter outside it adds nothing.
      if (context?.kind === "brief" && context.id) {
        const args = { id: context.id };
        const label = describe("read_letter", args);
        const index = trace.length;
        const started = Date.now();
        emit({ type: "step", phase: "start", index, step: 1, tool: "read_letter", label, args });
        let result;
        try {
          result = await tools.read_letter(args, ctx);
        } catch (err) {
          result = { error: String(err?.message || err) };
        }
        const before = seenIds.size;
        collectIds(result, seenIds);
        const ids = [...seenIds].slice(before);
        const entry = { step: 1, tool: "read_letter", args, label, summary: summarize("read_letter", result), ms: Date.now() - started };
        trace.push(entry);
        emit({ type: "step", phase: "end", index, ...entry, ids });
        if (!result?.error) {
          steps = 1;
          messages.push(
            { role: "assistant", content: "", tool_calls: [{ id: "page_context", type: "function", function: { name: "read_letter", arguments: JSON.stringify(args) } }] },
            { role: "tool", tool_call_id: "page_context", content: JSON.stringify(result).slice(0, TOOL_RESULT_MAX_CHARS) }
          );
        }
      }
      for (;;) {
        if (signal?.aborted) throw signal.reason;
        const exhausted = steps >= MAX_STEPS;
        if (exhausted) {
          // Without this the model still tries to call tools (see TOOL_MARKUP).
          messages.push({
            role: "user",
            content: "Das Limit an Werkzeugschritten ist erreicht. Rufe keine Werkzeuge mehr auf und schreibe jetzt die Antwort auf Grundlage der bisherigen Ergebnisse; sage, was offen bleibt.",
          });
        }
        // After an ungrounded answer (below) the next call must use a tool.
        const msg = await modelCall(exhausted ? "none" : ctx.groundedRetry && steps === 0 ? "required" : "auto");
        // An answer written without any tool call that names letter numbers
        // or states numbers goes back into the loop once, and the next call
        // must use a tool: with a conversation history, Qwen (3.8 and 4)
        // summarised "Brief 15238" without calling a single tool and invented
        // its content, and Qwen4 answered "Welche Bibelstelle … am
        // häufigsten?" with a table from a count_by call it never made
        // (2026-12-09). Forcing a tool on every first call instead made it
        // start a classify run on "Hallo".
        if (!msg.tool_calls.length && !exhausted && steps === 0 && !ctx.groundedRetry) {
          const unseen = extractCitedIds(msg.content).filter((x) => !seenIds.has(x));
          if (unseen.length || looksSourced(msg.content)) {
            ctx.groundedRetry = true;
            console.log(`${tag} answer without a tool result states numbers${unseen.length ? ` (${unseen.join(", ")})` : ""}; asking for the tools first`);
            messages.push({ role: "assistant", content: msg.content });
            messages.push({
              role: "user",
              content: `Du hast ${unseen.length ? `Brief-Nummern (${unseen.join(", ")})` : "Zahlen oder Ergebnisse"} genannt, ohne ein Werkzeug aufzurufen. Ermittle sie jetzt mit den Werkzeugen (z.B. read_letter, count_by) und antworte erst dann, ausschließlich auf Grundlage der Werkzeugergebnisse. Erwähne diese Prüfung nicht.`,
            });
            shown = "";
            emit({ type: "reset", text: "" });
            continue;
          }
        }
        if (!msg.tool_calls.length || exhausted) {
          answer =
            msg.content ||
            (exhausted
              ? `Die Recherche hat das Limit von ${MAX_STEPS} Werkzeugschritten erreicht, ohne eine Antwort zu formulieren. Bitte stellen Sie die Frage enger, etwa für ein Land oder einen Zeitraum.`
              : "");
          break;
        }
        steps++;
        if (msg.content.trim().length >= PARTIAL_MIN) partials.push(msg.content.trim());
        // Reasoning models want their own reasoning echoed back on the next
        // turn of a tool loop; harmless for models without it.
        messages.push({
          role: "assistant",
          content: msg.content,
          tool_calls: msg.tool_calls.map((c, k) => ({ ...c, id: c.id || `call_${steps}_${k}` })),
          ...(msg.reasoning_content ? { reasoning_content: msg.reasoning_content } : {}),
        });
        const calls = messages[messages.length - 1].tool_calls;
        for (const [k, call] of calls.entries()) {
          if (k >= CALLS_PER_STEP) {
            messages.push({
              role: "tool",
              tool_call_id: call.id,
              content: JSON.stringify({ error: `Nicht ausgeführt: höchstens ${CALLS_PER_STEP} Werkzeugaufrufe pro Schritt (${calls.length} angefordert). Wähle die wichtigsten oder fasse sie zusammen (z.B. subject_any).` }),
            });
            continue;
          }
          const name = call.function?.name;
          let args = {};
          let result;
          try {
            args = call.function?.arguments ? JSON.parse(call.function.arguments) : {};
          } catch {
            result = { error: "Argumente sind kein gültiges JSON." };
          }
          const label = describe(name, args);
          const index = trace.length;
          const started = Date.now();
          emit({ type: "step", phase: "start", index, step: steps, tool: name, label, args });
          if (!result) {
            const fn = tools[name];
            const unknown = fn ? Object.keys(args).filter((k) => !TOOL_ARGS[name]?.has(k)) : [];
            if (!fn) result = { error: `Unbekanntes Werkzeug ${name}` };
            // An unknown argument would be ignored and widen the query, e.g.
            // {correspondent2: "Bullinger"} filtered by Olevian alone, and a call
            // with only unknown keys returned the whole archive (Qwen, 2026-11-13).
            else if (unknown.length) result = { error: `Unbekannte Argumente für ${name}: ${unknown.join(", ")}. Erlaubt sind: ${[...TOOL_ARGS[name]].join(", ")}. Bitte mit gültigen Argumenten erneut aufrufen.` };
            else {
              try {
                const pending = Promise.resolve().then(() => fn(args, ctx));
                pending.catch(() => {});
                result = await (abortGate ? Promise.race([pending, abortGate]) : pending);
              } catch (err) {
                if (signal?.aborted) throw err;
                result = { error: String(err?.message || err) };
              }
            }
          }
          const before = seenIds.size;
          collectIds(result, seenIds);
          const ids = [...seenIds].slice(before);
          const full = result?.[FULL_LIST];
          if (full && !listKeys.has(full.key)) {
            listKeys.add(full.key);
            lists.push(full.list);
          }
          const offer = result?.[CONFIRM];
          if (offer && !(offers.get(offer.key)?.briefe >= offer.briefe)) offers.set(offer.key, offer);
          let content = JSON.stringify(result);
          if (content.length > TOOL_RESULT_MAX_CHARS) {
            content = content.slice(0, TOOL_RESULT_MAX_CHARS) + ` …" (Ergebnis gekürzt; mit limit/offset oder engerem Filter erneut abfragen)`;
          }
          const entry = { step: steps, tool: name, args, label, summary: summarize(name, result), ms: Date.now() - started };
          trace.push(entry);
          emit({ type: "step", phase: "end", index, ...entry, ids });
          messages.push({ role: "tool", tool_call_id: call.id, content });
        }
      }

      if (partials.length && !partials.every((p) => answer.includes(p.slice(0, 80)))) {
        answer = [...partials.filter((p) => !answer.includes(p.slice(0, 80))), answer].join("\n\n");
      }

      // Citation guard — same contract as /api/chat: a cited id must have been
      // in some tool result. One corrective retry, then the answer stands as
      // produced (the UI shows which ids were actually seen). The provisional
      // text the client streamed is replaced by the corrected one.
      const invented = extractCitedIds(answer).filter((x) => !seenIds.has(x));
      if (invented.length) {
        citationRetry = true;
        console.log(`${tag} citation guard: ${invented.join(", ")} not in any tool result, retrying`);
        messages.push({ role: "assistant", content: answer });
        messages.push({
          role: "user",
          content:
            `Deine Antwort nennt Brief-Nummern, die in keinem Werkzeugergebnis vorkamen: ${invented.join(", ")}. ` +
            `Formuliere die Antwort neu und nenne ausschließlich Brief-Nummern aus den Werkzeugergebnissen. ` +
            `Antworte direkt, ohne Bezug auf die vorherige Antwort.`,
        });
        shown = "";
        emit({ type: "reset", text: "", reason: "citation", invented });
        const msg = await modelCall("none");
        answer = msg.content || answer;
      }
    } catch (err) {
      if (!signal?.aborted) throw err;
      aborted = true;
      answer = shown;
      console.log(`${tag} stopped by the client after ${calls} model calls and ${trace.length} tool calls; no further model calls`);
    }

    // Ids are five digits (years are four): a bare number the model put in a
    // table counts as a citation for the source cards if a tool returned it.
    const bare = [...answer.matchAll(/\b(\d{5})\b/g)].map((m) => m[1]);
    const cited = [...new Set([...extractCitedIds(answer), ...bare])].filter((x) => seenIds.has(x));
    const citedSet = new Set(cited);
    // Every cited id ships as a source card (the eval treats a cited id
    // without a source as invented); uncited seen ids fill up to the cap.
    const ordered = [...cited, ...[...seenIds].filter((x) => !citedSet.has(x))].slice(0, Math.max(SOURCES_MAX, cited.length));
    const sources = ordered.map((x) => {
      const r = records[byId.get(x)];
      return {
        id: r.id,
        url: r.url,
        cited: citedSet.has(x),
        reasons: citedSet.has(x) ? ["in der Antwort zitiert"] : ["vom Agenten gesichtet"],
        long: r.long,
        dateDisplay: r.dateDisplay,
        senders: r.senders,
        recipients: r.recipients,
        placesSent: r.placesSent || [],
        regest: r.regest,
        // the regest sentence behind the answer's claim, marked when the side panel opens the letter
        ...(citedSet.has(x) && !r.regestSynthetic ? { quote: quoteFor(answer, x, r.regest) } : {}),
        regestSynthetic: Boolean(r.regestSynthetic),
        cmif: r.cmif,
        sichtbar: r.sichtbar,
        hasRegest: !r.regestSynthetic,
        hasFullText: Boolean(r.hasFullText),
        inContext: true,
      };
    });
    if (!aborted) console.log(`${tag} answered: ${steps} tool rounds, ${calls} model calls, ${cited.length} letters cited`);

    // Every agent run is logged (server/agentLog.js: AGENT_LOG, LOG_DIR):
    // after the 2026-09-04 demo nobody could reconstruct what had been asked.
    log({ at: new Date().toISOString(), id, question, loggedIn: scope === "all", steps, usage, citationRetry, ...(aborted ? { aborted } : {}), cited, trace, answer });

    // What the page needs for its "Auswertung starten" button; the id is the
    // server's handle for start(), nothing else.
    const confirm = [...offers.values()].map(({ id: offerId, briefe, minuten, kriterium, ergaenzung }) => ({ id: offerId, letters: briefe, minutes: minuten, criterion: kriterium, completes: ergaenzung }));
    return { id, answer, aborted, trace, steps, usage, citationRetry, citedIds: cited, seenCount: seenIds.size, sources, lists, confirm };
  }

  return { run, tools, TOOLS: TOOLS_SCOPE, scope, jobs: classifier.jobs, startClassify: classifier.start, classifyRate: classifier.rate };
}

function summarize(name, result) {
  if (!result || result.error) return `Fehler: ${result?.error || "unbekannt"}`;
  switch (name) {
    case "search_letters":
      return `${result.treffer_gesamt} Treffer` + (result.erkannte_schlagworte?.length ? `, Schlagworte: ${result.erkannte_schlagworte.slice(0, 3).join(", ")}` : "");
    case "filter_letters":
      return (
        `${result.gesamt} Briefe` +
        (result.begriff ? ` (${result.begriff.im_regest} im Regest, ${result.begriff.nur_in_schlagworten} nur in Schlagworten)` : "") +
        (result.offset ? ` (ab Treffer ${result.offset + 1})` : "")
      );
    case "count_by":
      return `${result.briefe_im_filter} Briefe im Filter, ${result.briefe_mit_wert} mit Wert, ${result.verschiedene_werte} Werte; Top: ` + (result.gruppen || []).slice(0, 3).map((g) => `${g.wert} (${g.briefe})`).join(", ");
    case "list_values":
      return `${result.treffer_gesamt} Werte; Top: ` + (result.werte || []).slice(0, 3).map((g) => `${g.wert} (${g.briefe})`).join(", ");
    case "classify_letters":
      return `${result.status}: ${result.klassifiziert}/${result.briefe_im_umfang} klassifiziert, ${result.gruppen_gesamt} Gruppen; ` + Object.entries(result.verteilung_gesamt || {}).map(([k, v]) => `${k} ${v}`).join(", ");
    case "regest_issues":
      return `${result.briefe_mit_befund} Briefe mit Befund (${result.regesten_geprueft}/${result.regesten_gesamt} Regesten geprüft)`;
    case "read_letter":
      return `Brief ${result.id}: ${result.zitierzeile}`;
    default:
      return "";
  }
}

// Short German label for a tool call, shown while the step runs ("Filtere
// Briefe: 1563") and kept in the trace.
const FIELD_LABELS = {
  subject: "Schlagwort", subject_group: "Schlagwort-Kategorie", sender: "Absender", recipient: "Empfänger",
  year: "Jahr", decade: "Jahrzehnt", place_sent: "Absendeort", place_received: "Zielort",
  keyword_person: "erwähnter Person", keyword_place: "erwähntem Ort", land_sent: "Land des Absendeorts",
  land_mentioned: "erwähntem Land", land: "Land",
};
const LIST_LABELS = {
  subject: "Schlagworte", sender: "Absender", recipient: "Empfänger", place_sent: "Absendeorte",
  place_received: "Zielorte", keyword_person: "erwähnte Personen", keyword_place: "erwähnte Orte", land: "Länder",
};

function describeFilter(f) {
  if (!f || typeof f !== "object") return "";
  const q = (v) => `„${String(v)}“`;
  const parts = [];
  if (f.mentions) parts.push(`nennt ${q(f.mentions)}`);
  if (f.sender) parts.push(`von ${q(f.sender)}`);
  if (f.recipient) parts.push(`an ${q(f.recipient)}`);
  if (f.correspondent) parts.push(`mit ${q(f.correspondent)}`);
  if (f.sender_female === true) parts.push("von Frauen");
  if (f.recipient_female === true) parts.push("an Frauen");
  if (f.year_from && f.year_to) parts.push(f.year_from === f.year_to ? String(f.year_from) : `${f.year_from}–${f.year_to}`);
  else if (f.year_from) parts.push(`ab ${f.year_from}`);
  else if (f.year_to) parts.push(`bis ${f.year_to}`);
  if (f.place_sent) parts.push(`aus ${q(f.place_sent)}`);
  if (f.place_received) parts.push(`nach ${q(f.place_received)}`);
  if (f.land_sent) parts.push(`aus ${q(f.land_sent)}`);
  if (f.subject) parts.push(`Schlagwort ${q(f.subject)}`);
  if (Array.isArray(f.subject_any) && f.subject_any.length) {
    parts.push(f.subject_any.length === 1 ? `Schlagwort ${q(f.subject_any[0])}` : `${f.subject_any.length} Schlagworte`);
  }
  if (f.subject_group) parts.push(`Kategorie ${q(f.subject_group)}`);
  if (f.keyword_person) parts.push(`erwähnt ${q(f.keyword_person)}`);
  if (f.keyword_place) parts.push(`erwähnt ${q(f.keyword_place)}`);
  if (f.land_mentioned) parts.push(`erwähnt ${q(f.land_mentioned)}`);
  if (f.regest_contains) parts.push(`Regest enthält ${q(f.regest_contains)}`);
  if (f.has_regest === true) parts.push("mit Regest");
  if (f.has_regest === false) parts.push("ohne Regest");
  if (f.has_volltext === true) parts.push("mit Transkription");
  if (f.mentions_foreign === true) parts.push("mit Orten im Ausland");
  if (f.sent_from_foreign === true) parts.push("aus dem Ausland");
  if (f.regest_issue === true) parts.push("mit Regest-Befund");
  return parts.join(", ");
}

function describe(name, args = {}) {
  const clip = (s, n) => (s.length > n ? s.slice(0, n - 1).trimEnd() + " …" : s);
  switch (name) {
    case "search_letters":
      return `Durchsuche Briefe nach „${clip(String(args.query || ""), 70)}“`;
    case "filter_letters": {
      const d = describeFilter(args);
      return d ? `Filtere Briefe: ${d}` : "Filtere Briefe im ganzen Archiv";
    }
    case "count_by": {
      const d = describeFilter(args.filter);
      return `Zähle Briefe nach ${FIELD_LABELS[args.by] || args.by}${args.subject_group ? ` (${args.subject_group})` : ""}${d ? `: ${d}` : ""}`;
    }
    case "list_values":
      return `Suche ${LIST_LABELS[args.field] || args.field}${args.contains ? ` mit „${clip(String(args.contains), 40)}“` : ""}`;
    case "classify_letters": {
      const d = describeFilter(args.filter);
      return `Lese Regesten ${d ? `(${d})` : "im ganzen Archiv"}: „${clip(String(args.criterion || ""), 80)}“`;
    }
    case "regest_issues":
      return "Prüfe Befunde der Regest-Qualitätsprüfung";
    case "read_letter":
      return `Lese Brief ${args.id}`;
    default:
      return String(name);
  }
}
