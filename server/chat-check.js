// The claim checker (Kundan's FG chatbot pack, 2 Dec): every number in the assistant's answer must come from
// the data it looked up in this conversation, the question, or the app's own rules. If one doesn't, the
// answer is not shown; the user gets a plain summary of what the tools returned instead.
// Pure functions, no I/O.

// "1,112" and "1,25,000" (Indian grouping) are one number; "27%" is a percentage
const NUM_RE = /(?<![\w.])(\d{1,3}(?:,\d{2,3})+|\d+(?:\.\d+)?)(\s?%)?/g;

/** Every number in a text, as plain numbers (commas removed). */
export function numbersIn(text) {
  const out = [];
  for (const m of String(text ?? "").matchAll(NUM_RE)) out.push({ value: Number(m[1].replace(/,/g, "")), pct: !!m[2], raw: m[0] });
  return out;
}

/** Remove what is not a claim: links (#/learner/12), emails, clock times (7:00), phone numbers seen in the data. */
function stripNonClaims(reply, sourceDigits) {
  return String(reply ?? "")
    .replace(/#\/[\w/-]+/g, " ")
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, " ")
    .replace(/\b\d{1,2}:\d{2}\b/g, " ")
    .replace(/\+?\d[\d\s-]{7,}\d/g, m => {
      const d = m.replace(/\D/g, "");
      return sourceDigits.includes(d.slice(-10)) ? " " : m;
    });
}

const round1 = v => Math.round(v * 10) / 10;

/**
 * Check an answer. sources = { tools: [text], other: [text] } — tool results, and the question / system rules.
 * Returns { ok, unknown: [raw numbers not found] }.
 * A number is fine when it appears in a source, is 0–14 (week numbers), or, from tool results:
 * a percentage of two numbers (a / b), a sum or a difference of two numbers, or a fraction (0.27 = 27%).
 */
export function checkNumbers(reply, sources) {
  const toolText = (sources.tools || []).join("\n");
  const allText = [toolText, ...(sources.other || [])].join("\n");
  const sourceDigits = allText.replace(/\D/g, "");
  const known = new Set(numbersIn(allText).map(n => n.value));
  const toolNums = [...new Set(numbersIn(toolText).map(n => n.value))].filter(v => Number.isFinite(v) && v < 1e6);
  const derivedPct = new Set(), derived = new Set();
  for (const v of toolNums) if (v > 0 && v <= 1) { derivedPct.add(Math.round(v * 100)); derivedPct.add(round1(v * 100)); }
  // Pairs only over a manageable set (a page of numbers, not a list of 900 ids)
  const pairNums = toolNums.length <= 400 ? toolNums : [];
  for (const a of pairNums) for (const b of pairNums) {
    if (b > 0 && a <= b) { derivedPct.add(Math.round((a / b) * 100)); derivedPct.add(round1((a / b) * 100)); }
    derived.add(a + b);
    if (a >= b) derived.add(round1(a - b));
  }
  const unknown = [];
  for (const n of numbersIn(stripNonClaims(reply, sourceDigits))) {
    const v = n.value;
    if (known.has(v) || (Number.isInteger(v) && v >= 0 && v <= 14)) continue;
    if (n.pct ? derivedPct.has(v) || derivedPct.has(round1(v)) : derived.has(v)) continue;
    unknown.push(n.raw.trim());
  }
  return { ok: unknown.length === 0, unknown };
}

const words = k => String(k).replace(/([a-z])([A-Z0-9])/g, "$1 $2").replace(/_/g, " ").toLowerCase();

/** A plain, short summary of tool results: their top-level numbers and short texts (max 8 lines). */
export function plainSummary(results) {
  const lines = [];
  for (const { label, result } of results) {
    if (!result || typeof result !== "object") continue;
    if (result.error) { lines.push(`${label}: ${result.error}`); continue; }
    const parts = [];
    for (const [k, v] of Object.entries(result)) {
      if (typeof v === "number" || (typeof v === "string" && v.length <= 40 && !/id$/i.test(k))) parts.push(`${words(k)} ${v}`);
      if (parts.length >= 6) break;
    }
    if (parts.length) lines.push(`${label}: ${parts.join(", ")}`);
    if (lines.length >= 8) break;
  }
  return lines;
}
