// Which sentence of a cited letter's regest backs what the answer says about
// it. The side panel in the THBW site opens a cited letter in the middle of
// the page and marks this sentence in the regest, so the reader sees the
// source of the claim at once.
//
// The model does not quote regests on its own (only classify_letters asks for
// a quote), and asking it to would cost tokens and add a new way to be wrong.
// Instead: take the lines of the answer that name the letter, and pick the
// regest sentence that shares the most content words with them. No match
// with at least two shared words gives no quote; the letter then opens
// without a mark. The quote is always a verbatim piece of the regest.

const STOP = new Set(
  ("aber alle allem allen aller alles also auch auf aus bei beim bereits bis dabei damit dann darin darum dass dem den denen der "
    + "des dessen die dies diese diesem diesen dieser dieses doch dort durch eine einem einen einer eines einige etwa euch für "
    + "gegen hat hatte hier ihm ihn ihr ihre ihrem ihren ihrer ins ist jedoch jetzt kann keine man mehr mich mit nach nicht "
    + "noch nun nur oder ohne sehr sein seine seinem seinen seiner seit sich sie sind soll sollen sowie über um und uns unter "
    + "vom von vor war waren was weil wenn werden wie wieder will wird wurde wurden zum zur zwei zwischen brief briefe briefs "
    + "schreibt schrieb berichtet bittet dankt teilt").split(/\s+/)
);
// Crude stemming: the first five letters, so "Übersetzung" meets "übersetzt"
// and "Katechismus" meets "Katechismen".
const stems = (text) =>
  new Set(
    (text.toLowerCase().match(/[a-zäöüß]{4,}/g) || [])
      .filter((w) => !STOP.has(w))
      .map((w) => w.slice(0, 5))
  );

// Short words before a full stop that do not end a sentence.
const ABBR = /(?:^|[\s(])(?:bzw|usw|vgl|ca|Nr|nr|Hzg|Kf|Gf|Bf|Ebf|Kg|Ks|Mgf|Lgf|Pfgf|St|Dr|lat|dt|frz|engl|ital|sog|insbes|evtl|bes|geb|gest|hl|Hl|Jh|Kap|Bd|fol|fl|ff|f|d|s|l|J|Ä)\.$/;

// The regest cut into sentences, and at semicolons, so the mark stays on the
// clause that carries the claim.
export function sentences(regest) {
  const text = String(regest || "");
  const out = [];
  let start = 0;
  const re = /[.!?](?=\s+[„"(\[]?[A-ZÄÖÜ0-9])|;(?=\s)/g;
  let m;
  while ((m = re.exec(text))) {
    const end = m.index + 1;
    const piece = text.slice(start, end);
    if (m[0] === "." && ABBR.test(piece)) continue;
    out.push({ start, end });
    start = end;
    while (start < text.length && /\s/.test(text[start])) start++;
  }
  if (start < text.length) out.push({ start, end: text.length });
  return out
    .map(({ start: s, end: e }) => text.slice(s, e).trim())
    .filter((s) => s.length >= 12);
}

// The lines of the answer that name letter `id` ("Brief 18495", or the bare
// five-digit number in a table row), without the markup.
export function claimsAbout(answer, id) {
  const re = new RegExp(`(?:^|[^\\d])${id}(?!\\d)`);
  return String(answer || "")
    .split(/\n+/)
    .filter((line) => re.test(line))
    .map((line) => line.replace(/[*_`#>|]/g, " ").replace(/\bBrief\s+(?:Nr\.?\s*)?\d+/gi, " "));
}

// The regest sentence that best backs the answer's lines about `id`, or "".
export function quoteFor(answer, id, regest) {
  const claim = stems(claimsAbout(answer, id).join(" "));
  if (claim.size < 2 || !regest) return "";
  let best = "";
  let bestScore = 1; // at least two shared stems
  for (const s of sentences(regest)) {
    let score = 0;
    for (const w of stems(s)) if (claim.has(w)) score++;
    if (score > bestScore || (score === bestScore && best && s.length < best.length)) {
      best = s;
      bestScore = score;
    }
  }
  return best.length > 400 ? best.slice(0, 400).replace(/\s+\S*$/, "") : best;
}
