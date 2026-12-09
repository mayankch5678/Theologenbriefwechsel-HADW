// The page a visitor has open next to the assistant (the side panel inside
// the THBW site, `?embed=panel`). The site sends it with each question as
// `context`: what kind of page, its id and a short label, e.g.
//   {kind: "brief", id: "18494", label: "Brief 18494", sub: "Kaspar Olevian an Heinrich Bullinger, 3. April 1563"}
// It only tells the model what "dieser Brief" or "diese Person" means. It
// never widens what the visitor may see: the tools still walk the visitor's
// own scope, so an id the visitor may not see finds nothing.

const KINDS = new Set(["brief", "person", "ort", "sache", "liste", "suche"]);
const clean = (s, max) =>
  typeof s === "string" ? s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "";

// The context as the request carried it, or null when it is missing or not
// one of the known kinds. Anything else in the object is dropped.
export function sanitizeContext(raw) {
  if (!raw || typeof raw !== "object" || !KINDS.has(raw.kind)) return null;
  const id = clean(raw.id, 40);
  const ctx = { kind: raw.kind, id: /^[\w.-]*$/.test(id) ? id : "", label: clean(raw.label, 160), sub: clean(raw.sub, 240) };
  if (ctx.kind === "brief" && !/^\d{1,6}$/.test(ctx.id)) return null;
  if (!ctx.label && !ctx.id) return null;
  return ctx;
}

// A note put in front of the question for the model, or "" without context.
export function contextNote(ctx) {
  if (!ctx) return "";
  const sub = ctx.sub ? ` (${ctx.sub})` : "";
  const name = ctx.label || ctx.id;
  const lead = "[Seitenkontext: Der Nutzer stellt die Frage im Seitenfenster der THBW-Website und hat daneben";
  const tail = "Ohne solchen Bezug gilt die Frage dem ganzen Archiv, und du gehst auf den Seitenkontext nicht ein.]";
  switch (ctx.kind) {
    case "brief":
      return `${lead} Brief ${ctx.id}${sub} geöffnet. Bezieht sich die Frage darauf („dieser Brief“, „hier“, „der Absender“, „der Empfänger“), stütze dich auf seinen Eintrag (read_letter, id "${ctx.id}"). ${tail}`;
    case "person":
      return `${lead} die Personenseite „${name}“${sub} geöffnet. Bezieht sich die Frage darauf („diese Person“, „er“, „sie“, „seine Briefe“), ist diese Person gemeint. ${tail}`;
    case "ort":
      return `${lead} die Ortsseite „${name}“${sub} geöffnet. Bezieht sich die Frage darauf („dieser Ort“, „hier“, „dort“), ist dieser Ort gemeint. ${tail}`;
    case "sache":
      return `${lead} die Seite zum Schlagwort „${name}“${sub} geöffnet. Bezieht sich die Frage darauf („dieses Schlagwort“, „dieses Thema“), ist dieses Schlagwort gemeint. ${tail}`;
    case "liste":
      return `${lead} eine Trefferliste geöffnet: ${name}${sub}. Bezieht sich die Frage darauf („diese Briefe“, „davon“), ist genau diese Liste gemeint; stelle sie mit denselben Werkzeugen wieder her und grenze sie dann ein. ${tail}`;
    case "suche":
      return `${lead} die Briefsuche der Website geöffnet: ${name}${sub}. Bezieht sich die Frage darauf („diese Treffer“, „davon“), sind diese Suchtreffer gemeint. ${tail}`;
    default:
      return "";
  }
}
