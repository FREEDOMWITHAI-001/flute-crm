// Identity normalisation and Zoom → learner matching.
// Order of trust: a decision someone made by hand → email (typos fixed) → phone → a full name that only one learner has
// → an email 80%+ the same as exactly one learner's email (review 2 Dec)
// → name and email letters both 80%+ the same, same first name (Kundan 2 Dec; 80% auto: Sai 7 Dec).
// → a whole name only one learner has (2 Dec). Shared names are never auto-matched; they only produce suggestions.

export function normEmail(email) {
  if (!email) return "";
  const e = String(email).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : "";
}

/** Digits with country code; Indian 10-digit mobiles get "91" prefixed. "" when unusable. */
export function normPhone(phone) {
  if (!phone) return "";
  let d = String(phone).replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  if (d.length === 10 && /^[6-9]/.test(d)) d = "91" + d;
  return d.length >= 8 ? d : "";
}

/** Key used to compare two phones: last 10 digits. */
export function phoneKey(phone) {
  const d = normPhone(phone);
  return d.length >= 10 ? d.slice(-10) : d;
}

export function normName(name) {
  return String(name || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ") // keep Hindi and other scripts, or every such name becomes "unknown"
    .replace(/\s+/g, " ")
    .trim();
}

const NOISE_TOKENS = new Set([
  "iphone", "ipad", "android", "zoom", "user", "guest", "mobile", "phone", "samsung", "galaxy",
  "s", "the", "my", "pc", "laptop", "air", "pro", "mac", "macbook", "redmi", "oneplus", "vivo",
  "oppo", "realme", "nokia", "tab", "tablet", "flute", "bansuri", "practice", "mr", "mrs", "ms", "dr",
  // membership labels people put in their Zoom name ("LIFETIME DIAMOND Kavin Karthi")
  "lifetime", "diamond", "member"
]);

const TITLES = new Set(["mr", "mrs", "ms", "dr"]);

export function nameTokens(name) {
  return normName(name).split(" ").filter(t => t.length > 1 && !NOISE_TOKENS.has(t) && !/^\d+$/.test(t));
}

export function regionFor({ phone, country } = {}) {
  const p = normPhone(phone);
  if (p) return p.startsWith("91") && p.length === 12 ? "India" : "Overseas";
  if (country) return /^(in|ind|india|bharat)$/i.test(String(country).trim()) ? "India" : "Overseas";
  return null;
}

/** Fix common domain typos people make when typing their email into Zoom (gmai.com, gmail.con, hotmsil.com…). */
export function fixEmailTypos(email) {
  const e = normEmail(email);
  if (!e) return "";
  return e
    .replace(/@(gmai|gmial|gmil|gmsil|gmqil|gmal|gamil|gnail|gmaill|g\.mail)\.(com|con|cpm|om|co|cm)$/, "@gmail.com")
    .replace(/@gmail\.(con|cpm|om|co|cm|comg)$/, "@gmail.com")
    .replace(/@(hotmsil|hitmail|hotmial|hotmil|hotmai)\.(com|con)$/, "@hotmail.com")
    .replace(/@(yahoo|hotmail|outlook|rediffmail|icloud)\.(con|cpm|om|cm)$/, "@$1.com")
    .replace(/\.(comm|coom|comn|xom|vom|comis|coms)$/, ".com");
}

/** Full-name key for name matching: needs 2+ real words ("Kumodini Jain", not "K M" or "Preeti"). */
export function fullNameKey(name) {
  const t = nameTokens(name);
  return t.length >= 2 && t.join("").length >= 6 ? t.join(" ") : "";
}

/** Name words sorted, so word order doesn't matter: needs 2+ real words, 6+ letters. */
export function anyOrderNameKey(name) {
  const t = nameTokens(name);
  return t.length >= 2 && t.join("").length >= 6 ? [...t].sort().join(" ") : "";
}

/** The whole name as letters only, initials kept, no titles or device words: 5+ letters ("Madhurya S" → "madhuryas"). */
export function exactNameKey(name) {
  // "Ravi's iPhone" → "ravi"; every other single letter is an initial and counts ("Raguraman S" ≠ "Raguraman")
  const words = normName(String(name || "").replace(/['’]s\b/gi, "")).split(" ")
    // a title only as the first word ("Dr. RN Yashodakrishna"); "Chandrashekar DR" keeps its initials
    .filter((w, i) => w && !(w.length > 1 && NOISE_TOKENS.has(w) && (i === 0 || !TITLES.has(w))) && !/^\d+$/.test(w));
  const k = words.join("").replace(/[^\p{L}]/gu, "");
  return k.length >= 5 ? k : "";
}

/** Email parts (split at . _ -) sorted: "kiran.patelkar" and "patelkar.kiran" give the same key. 2+ parts, 10+ letters. */
export function emailPartsKey(email) {
  const local = normEmail(email).split("@")[0].replace(/\+.*$/, "");
  const parts = local.split(/[._-]+/).filter(Boolean);
  return parts.length >= 2 && parts.join("").length >= 10 ? [...parts].sort().join(".") : "";
}

/** The two emails have the same letters (numbers and order ignored), or are 80%+ the same: 6+ letters. */
export function sameEmailLetters(a, b) {
  const x = emailLetters(a), y = emailLetters(b);
  if (x.length < 6 || y.length < 6) return false;
  return [...x].sort().join("") === [...y].sort().join("") || textSimilarity(x, y, 0.8) >= 0.8;
}

/**
 * Index learners for O(1) email / phone / unique-full-name lookups. Built once per learner list: opening one batch
 * builds 3–4 batch models (the batches around it too), and they share this index and its matching caches.
 */
const indexCache = new WeakMap();
export function buildLearnerIndex(learners) {
  let ix = indexCache.get(learners);
  if (!ix) { ix = makeLearnerIndex(learners); indexCache.set(learners, ix); }
  return ix;
}
function makeLearnerIndex(learners) {
  const byEmail = new Map();
  const byPhone = new Map();
  const byId = new Map();
  const byName = new Map(); // full name → learner, or null when two different learners share it
  const byNameAnyOrder = new Map(); // the same words in any order ("KB Vijayakumar" = "Vijayakumar KB"), null when shared
  const byEmailParts = new Map(); // email parts in any order ("vaibhav.cuse" = "cuse.vaibhav"), null when shared
  const byExactName = new Map(); // the whole name, letters only, initials kept ("Madhurya S"), null when two learners share it
  const putOnce = (map, k, l) => { if (k) map.set(k, map.has(k) && map.get(k)?.id !== l.id ? null : l); };
  for (const l of learners) {
    putOnce(byNameAnyOrder, anyOrderNameKey(l.name), l);
    putOnce(byEmailParts, emailPartsKey(l.email), l);
    putOnce(byExactName, exactNameKey(l.name), l);
    byId.set(l.id, l);
    const e = normEmail(l.email);
    if (e && !byEmail.has(e)) byEmail.set(e, l);
    const p = phoneKey(l.phone);
    if (p && !byPhone.has(p)) byPhone.set(p, l);
    const n = fullNameKey(l.name);
    if (n) byName.set(n, byName.has(n) && byName.get(n)?.id !== l.id ? null : l);
  }
  return { byEmail, byPhone, byName, byNameAnyOrder, byEmailParts, byExactName, byId, all: learners };
}

/**
 * Resolve one Zoom attendee to a person.
 * @returns {{ personKey, learnerId, via, excluded, identityKey }}
 */
export function resolveIdentity({ name, email, phone }, index, links) {
  const e = normEmail(email);
  const identityKey = e ? `email:${e}` : `name:${normName(name) || "unknown"}`;

  const link = links.get(identityKey);
  if (link && link.decision === "not_learner") {
    return { personKey: identityKey, learnerId: null, via: "excluded", excluded: true, identityKey };
  }
  if (link && link.decision === "match" && link.learnerId && index.byId.has(link.learnerId)) {
    return { personKey: `learner:${link.learnerId}`, learnerId: link.learnerId, via: "manual", excluded: false, identityKey };
  }
  if (e && index.byEmail.has(e)) {
    const l = index.byEmail.get(e);
    return { personKey: `learner:${l.id}`, learnerId: l.id, via: "email", excluded: false, identityKey };
  }
  const fixed = fixEmailTypos(e);
  if (fixed && fixed !== e && index.byEmail.has(fixed)) {
    const l = index.byEmail.get(fixed);
    return { personKey: `learner:${l.id}`, learnerId: l.id, via: "email", excluded: false, identityKey };
  }
  const p = phoneKey(phone);
  if (p && index.byPhone.has(p)) {
    const l = index.byPhone.get(p);
    return { personKey: `learner:${l.id}`, learnerId: l.id, via: "phone", excluded: false, identityKey };
  }
  // Then: the full name belongs to exactly one paid learner (spec: email, then phone, then name)
  const n = fullNameKey(name);
  const byName = n && index.byName ? index.byName.get(n) : null;
  if (byName) return { personKey: `learner:${byName.id}`, learnerId: byName.id, via: "name", excluded: false, identityKey };
  // Last (review 2 Dec): an email that is 80%+ the same as exactly one learner's email
  // "no_fuzzy" = an admin said the similar-email link was the wrong person: back to the review queue
  const fuzzy = e && !(link && link.decision === "no_fuzzy") ? fuzzyEmailMatch(e, index) : null;
  if (fuzzy) return { personKey: `learner:${fuzzy.learner.id}`, learnerId: fuzzy.learner.id, via: "email_fuzzy", similarity: fuzzy.similarity, excluded: false, identityKey };
  // Then (2 Dec, from the real review queue): the same email parts swapped (kiran.patelkar = patelkar.kiran), or the
  // same name words in another order AND the same email letters (Ravikumar KB <ravikumarkb128> = KB Ravikumar
  // <kbravikumar12>). Each for one learner only; both can be undone like the similar-email links.
  if (e && !(link && link.decision === "no_fuzzy")) {
    const byParts = index.byEmailParts?.get(emailPartsKey(e));
    if (byParts && emailCore(byParts.email) !== emailCore(e)) return { personKey: `learner:${byParts.id}`, learnerId: byParts.id, via: "email_parts", similarity: 1, excluded: false, identityKey };
    const byOrder = index.byNameAnyOrder?.get(anyOrderNameKey(name));
    if (byOrder && sameEmailLetters(e, byOrder.email)) return { personKey: `learner:${byOrder.id}`, learnerId: byOrder.id, via: "name_order", similarity: 1, nameSimilarity: 1, excluded: false, identityKey };
  }
  // Then (Kundan 2 Dec, Sai 7 Dec): the name AND the email letters 80%+ the same, the same first name, one learner
  const ne = e && !(link && link.decision === "no_fuzzy") ? nameEmailMatch({ name, email: e }, index.all) : null;
  if (ne) return { personKey: `learner:${ne.learner.id}`, learnerId: ne.learner.id, via: "name_email", similarity: ne.emailSimilarity, nameSimilarity: ne.nameSimilarity, excluded: false, identityKey };
  // Then (2 Dec, "the most matched we can confirm"): the whole Zoom name is exactly one paid learner's name and no
  // other learner of all of them has it ("Bromio", "Madhurya S"). Initials count, so "S Vaidya" is not "A vaidya".
  if (!(link && link.decision === "no_fuzzy")) {
    const byExact = index.byExactName?.get(exactNameKey(name));
    if (byExact) return { personKey: `learner:${byExact.id}`, learnerId: byExact.id, via: "name_exact", similarity: 1, nameSimilarity: 1, excluded: false, identityKey };
  }
  // Last (Sai, 7 Dec: "if it matches 80% we can auto approve"): the Check names score (name words + email words) is
  // 80%+ and clearly ahead of the next learner. A name alone tops out at 70, so the email must agree too.
  if (e && !(link && link.decision === "no_fuzzy") && index.all?.length) {
    const top = suggestLearners({ name, email: e }, index.all, { limit: 5, minConfidence: SUGGEST_AUTO - SUGGEST_LEAD });
    const [best, next] = top;
    let pick = best && best.confidence >= SUGGEST_AUTO && (!next || best.confidence - next.confidence >= SUGGEST_LEAD) ? best : null;
    if (!pick && best && best.confidence >= SUGGEST_AUTO) { // a tie: the same email provider breaks it
      const tied = top.filter(x => best.confidence - x.confidence < SUGGEST_LEAD);
      const one = sameDomainOne(e, tied);
      if (one) pick = one;
    }
    if (pick) return { personKey: `learner:${pick.learnerId}`, learnerId: pick.learnerId, via: "suggest", similarity: pick.confidence / 100, excluded: false, identityKey };
  }
  return { personKey: identityKey, learnerId: null, via: "none", excluded: false, identityKey };
}

// ---------------------------------------------------------------- Fuzzy email (review 2 Dec)
// Kundan: emails are more unique than names ("Raguraman"), so a Zoom email that is 80%+ the same, character by
// character, as one paid learner's email is that learner: kiran.patelkar@example.com = kiranpatelkar@example.com,
// qztr.web@example.org = qztr.web@example.com (made-up examples). Only the part before the @ is compared (Gmail vs Yahoo doesn't matter);
// dots, dashes and underscores are ignored. Phones are never fuzzy-matched; names only with the email (below).

export const FUZZY_EMAIL_MIN = 0.8;
const FUZZY_MIN_LEN = 5; // "ravi1" vs "ravi2": too short to tell people apart

/** The part of an email before the @, lower case, without . _ - (and without a +tag). */
export function emailCore(email) {
  const local = normEmail(email).split("@")[0] || "";
  return local.replace(/\+.*$/, "").replace(/[._-]/g, "");
}

/** Levenshtein distance, or limit+1 as soon as it is clearly above `limit`. */
function editDistance(a, b, limit) {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > limit) return limit + 1;
    prev = cur;
  }
  return prev[b.length];
}

/** Character-level similarity of two emails (0–1): 1 − edits / longer length, on emailCore. */
export function emailSimilarity(a, b) {
  const x = emailCore(a), y = emailCore(b);
  if (!x || !y) return 0;
  const len = Math.max(x.length, y.length);
  return 1 - editDistance(x, y, len) / len;
}

const fuzzyCache = new WeakMap();
function fuzzyIndex(index) {
  let f = fuzzyCache.get(index);
  if (f) return f;
  // Bigram → learners, so each lookup compares only learners that share enough pairs of letters
  const entries = [];
  const byGram = new Map();
  const seenCore = new Map(); // core → entry index; two learners with the same core = ambiguous
  for (const [email, l] of index.byEmail) {
    const core = emailCore(email);
    if (core.length < FUZZY_MIN_LEN) continue;
    if (seenCore.has(core)) { const k = seenCore.get(core); if (entries[k].learner.id !== l.id) entries[k].ambiguous = true; continue; }
    seenCore.set(core, entries.length);
    const k = entries.length;
    entries.push({ core, learner: l, ambiguous: false });
    for (const g of new Set(bigrams(core))) {
      if (!byGram.has(g)) byGram.set(g, []);
      byGram.get(g).push(k);
    }
  }
  f = { entries, byGram, cache: new Map() };
  fuzzyCache.set(index, f);
  return f;
}
/**
 * [entry index, shared bigram count] for entries sharing at least `need` bigrams. A reused number array instead of a
 * Map: the common pairs ("an", "ra"…) touch thousands of learners on every lookup (review 2 Dec: loading time).
 */
function sharedGrams(f, grams, need) {
  if (!f.counts || f.counts.length < f.entries.length) f.counts = new Int32Array(f.entries.length);
  const counts = f.counts, touched = [];
  for (const g of grams) for (const k of f.byGram.get(g) || []) { if (counts[k]++ === 0) touched.push(k); }
  const out = [];
  for (const k of touched) { if (counts[k] >= need) out.push([k, counts[k]]); counts[k] = 0; }
  return out;
}
const bigrams = s => Array.from({ length: Math.max(0, s.length - 1) }, (_, i) => s.slice(i, i + 2));
const lettersOnly = s => s.replace(/\d/g, "");
const digitsOnly = s => s.replace(/\D/g, "");

/**
 * The one learner whose email is FUZZY_EMAIL_MIN+ similar to `email`, or null.
 * Null when two different learners are both that close (can't tell which; it stays in the review queue),
 * and when the two emails have the same letters but different numbers of the same length (priya.sharma1 vs
 * priya.sharma2 are usually two people; a dropped digit, 2007 vs 207, is a typo and is still linked).
 */
export function fuzzyEmailMatch(email, index) {
  const core = emailCore(email);
  if (core.length < FUZZY_MIN_LEN || !index?.byEmail) return null;
  const f = fuzzyIndex(index);
  if (f.cache.has(core)) return f.cache.get(core);
  // One edit changes at most 2 bigrams, so a match needs at least (bigrams − 2 × allowed edits) shared bigrams
  const grams = new Set(bigrams(core));
  const maxLen = Math.floor(core.length / FUZZY_EMAIL_MIN);
  const maxEdits = Math.floor(maxLen * (1 - FUZZY_EMAIL_MIN) + 1e-9);
  const need = Math.max(1, grams.size - 2 * maxEdits);
  const shared = sharedGrams(f, grams, need);
  const hits = [];
  for (const [k, n] of shared) {
    if (n < need) continue;
    const c = f.entries[k];
    const len = Math.max(core.length, c.core.length);
    const limit = Math.floor(len * (1 - FUZZY_EMAIL_MIN) + 1e-9);
    const d = editDistance(core, c.core, limit);
    if (d > limit) continue;
    const similarity = 1 - d / len;
    if (similarity >= FUZZY_EMAIL_MIN) hits.push({ entry: c, similarity });
  }
  let out = null;
  if (hits.length === 1 && !hits[0].entry.ambiguous) {
    const c = hits[0].entry;
    const a = digitsOnly(c.core), b = digitsOnly(core);
    const onlyDigitsDiffer = a !== b && a.length === b.length && lettersOnly(c.core) === lettersOnly(core);
    if (!onlyDigitsDiffer) out = { learner: c.learner, similarity: Math.round(hits[0].similarity * 100) / 100, email: c.learner.email };
  }
  f.cache.set(core, out);
  return out;
}

// ---------------------------------------------------------------- Name + email (review 2 Dec, Kundan)
// "If the name matches 80% with the mail, consider them" (made-up example): Zoom "Seema Verma" <seemaverma2007.sv@…>
// is the paid learner "SeemaVerma" <seemaverma5628@…>. Zoom gives no phone, so name and email are all there is.
// A name alone is not enough (Mohit Kumar vs Rohit Kumar), so both must agree:
// - counted automatically (Sai, 7 Dec: "if it matches 80% auto approve, don't show it in Check names"):
//   name 80%+ AND email letters 80%+ the same (Sai asked twice: also when the first names differ; each auto link is
//   listed in Check names with "Not this person"). If several learners fit, the best one is taken only when they share one phone
//   (the same person with two TagMango accounts) or the best is clearly ahead; a true tie stays for a person.
// - "Likely match" in the review queue: 80%+ but the first name differs, or a tie between different people.
// Spaces are ignored in names ("SeemaVerma"), and numbers in emails (2007 vs 5628).

export const NAME_EMAIL_AUTO = 0.8;
export const SUGGEST_AUTO = 80, SUGGEST_LEAD = 10; // Check names score: 80%+ and 10 points ahead = approved
const NE_CLEAR_LEAD = 0.1; // name% + email% ahead of the next learner by this much = clearly the best
export const NAME_EMAIL_MIN = 0.8;
const NE_MIN_LEN = 6;

export const nameLetters = name => nameTokens(name).join("").replace(/[^a-z]/g, "");
export const emailLetters = email => emailCore(email).replace(/[^a-z]/g, "");

/** 1 − edits / longer length (0–1); with `min`, anything below it comes back as 0 (and is found faster). */
export function textSimilarity(a, b, min = 0) {
  if (!a || !b) return 0;
  const len = Math.max(a.length, b.length);
  const limit = Math.floor(len * (1 - min) + 1e-9);
  const d = editDistance(a, b, limit);
  return d > limit ? 0 : 1 - d / len;
}

const neCache = new WeakMap();
function neIndex(learners) {
  let f = neCache.get(learners);
  if (f) return f;
  const entries = [];
  const byGram = new Map();
  for (const l of learners) {
    const name = nameLetters(l.name), mail = emailLetters(l.email);
    if (name.length < NE_MIN_LEN || mail.length < NE_MIN_LEN) continue;
    const k = entries.length;
    entries.push({ l, name, mail });
    for (const g of new Set(bigrams(name))) {
      if (!byGram.has(g)) byGram.set(g, []);
      byGram.get(g).push(k);
    }
  }
  f = { entries, byGram, cache: new Map() };
  neCache.set(learners, f);
  return f;
}

/** Learners whose name AND email letters are both NAME_EMAIL_MIN+ the same as this Zoom person's, best first. */
export function nameEmailCandidates({ name, email }, learners) {
  const zn = nameLetters(name), zm = emailLetters(email);
  if (zn.length < NE_MIN_LEN || zm.length < NE_MIN_LEN || !learners?.length) return [];
  const f = neIndex(learners);
  const key = `${zn}|${zm}`;
  if (f.cache.has(key)) return f.cache.get(key);
  const grams = new Set(bigrams(zn));
  const maxEdits = Math.floor(Math.floor(zn.length / NAME_EMAIL_MIN) * (1 - NAME_EMAIL_MIN) + 1e-9);
  const need = Math.max(1, grams.size - 2 * maxEdits);
  const shared = sharedGrams(f, grams, need);
  const out = [];
  const seen = new Set();
  for (const [k, n] of shared) {
    if (n < need) continue;
    const c = f.entries[k];
    if (seen.has(c.l.id)) continue;
    const nameSimilarity = textSimilarity(zn, c.name, NAME_EMAIL_MIN);
    if (nameSimilarity < NAME_EMAIL_MIN) continue;
    const emailSimilarity = textSimilarity(zm, c.mail, NAME_EMAIL_MIN);
    if (emailSimilarity < NAME_EMAIL_MIN) continue;
    seen.add(c.l.id);
    out.push({ learner: c.l, nameSimilarity: Math.round(nameSimilarity * 100) / 100, emailSimilarity: Math.round(emailSimilarity * 100) / 100 });
  }
  out.sort((a, b) => b.nameSimilarity + b.emailSimilarity - a.nameSimilarity - a.emailSimilarity);
  f.cache.set(key, out);
  return out;
}

/** The one learner to count this Zoom person as (see above), or null. */
/** The first names agree: the same first word, or one name (spaces ignored) starts with the other's first word. */
export function sameFirstName(a, b) {
  const at = nameTokens(a), bt = nameTokens(b);
  if (!at.length || !bt.length) return false;
  return at[0] === bt[0] || (bt[0].length >= 3 && nameLetters(a).startsWith(bt[0])) || (at[0].length >= 3 && nameLetters(b).startsWith(at[0]));
}

export function nameEmailMatch(who, learners) {
  // Sai, 7 Dec (again): name AND email 80%+ = approved, even when the first names differ; "Not this person" undoes one
  const c = nameEmailCandidates(who, learners).filter(x => x.nameSimilarity >= NAME_EMAIL_AUTO);
  if (!c.length) return null;
  if (c.length === 1) return c[0];
  const phones = new Set(c.map(x => phoneKey(x.learner.phone)));
  if (phones.size === 1 && !phones.has("")) return c[0]; // one person, two accounts: the best-matching account
  const sum = x => x.nameSimilarity + x.emailSimilarity;
  if (sum(c[0]) - sum(c[1]) >= NE_CLEAR_LEAD - 1e-9) return c[0];
  // A tie: the one learner whose email is on the same provider as the Zoom email (gmail.com = gmail.com) wins
  const top = c.filter(x => sum(c[0]) - sum(x) < NE_CLEAR_LEAD - 1e-9);
  return sameDomainOne(who.email, top.map(x => x.learner)) ? top.find(x => x.learner === sameDomainOne(who.email, top.map(y => y.learner))) : null;
}

/** Of these learners, the only one whose email domain equals this email's domain; null if none or several. */
export function sameDomainOne(email, learners) {
  const dom = e => (normEmail(e).split("@")[1] || "");
  const d = dom(email);
  if (!d) return null;
  const same = learners.filter(l => dom(l.email) === d);
  return same.length === 1 ? same[0] : null;
}

// Name tokens / email local parts per learner list, computed once (the list has ~35k rows)
const preparedCache = new WeakMap();
function prepared(learners) {
  let p = preparedCache.get(learners);
  if (!p) {
    p = learners.map(l => ({ l, tokens: nameTokens(l.name), emailLocal: normEmail(l.email).split("@")[0] || "" })).filter(x => x.tokens.length);
    preparedCache.set(learners, p);
  }
  return p;
}

// Without a shared name word a learner scores at most 30 ("name starts the same") + 29 (email) = 59. So when only 60+
// counts (the automatic link asks for 70+), only learners sharing a word can make it: look those up by word instead of
// reading all 35k learners for every unmatched Zoom name (Sai, 15 Dec: this was 21 of the 33 s it took to build the
// numbers). Same learners, same order, so the same answer.
const NO_SHARED_WORD_MAX = 30 + 29;
function candidatesFor(all, zTokens, minConfidence) {
  if (minConfidence <= NO_SHARED_WORD_MAX || !zTokens.length) return all;
  if (!all.byToken) {
    all.byToken = new Map();
    all.forEach((x, i) => { for (const t of new Set(x.tokens)) { const a = all.byToken.get(t); if (a) a.push(i); else all.byToken.set(t, [i]); } });
  }
  const at = new Set();
  for (const t of zTokens) for (const i of all.byToken.get(t) || []) at.add(i);
  return [...at].sort((a, b) => a - b).map(i => all[i]);
}

/** Up to `limit` learner suggestions for an unmatched Zoom identity, best first. */
export function suggestLearners({ name, email }, learners, { limit = 3, minConfidence = 25 } = {}) {
  const zTokens = nameTokens(name);
  const emailLocal = normEmail(email).split("@")[0] || "";
  const emailTokens = emailLocal.split(/[._\-+0-9]+/).filter(t => t.length > 2);
  if (!zTokens.length && !emailTokens.length) return [];

  const all = prepared(learners);
  const out = [];
  for (const { l, tokens: lTokens, emailLocal: lEmailLocal } of candidatesFor(all, zTokens, minConfidence)) {
    let score = 0;
    const reasons = [];

    if (zTokens.length) {
      const shared = zTokens.filter(t => lTokens.includes(t));
      if (shared.length) {
        // A name alone tops out at 70: many learners share a name, so only email evidence can push it higher
        score += 50 * (shared.length / Math.max(zTokens.length, lTokens.length));
        if (zTokens[0] === lTokens[0]) { score += 10; reasons.push("first name matches"); }
        else reasons.push(`shares "${shared.join(" ")}"`);
        if (shared.length === lTokens.length && shared.length === zTokens.length) { score += 10; reasons[reasons.length - 1] = "full name matches"; }
      } else if (zTokens.some(t => t.length >= 4 && lTokens.some(lt => lt.startsWith(t) || t.startsWith(lt)))) {
        score += 30;
        reasons.push("name starts the same");
      }
    }

    if (emailTokens.length && lEmailLocal) {
      const hits = emailTokens.filter(t => lEmailLocal.includes(t)); // their own email, not their name
      if (hits.length) { score += 29 * (hits.length / emailTokens.length); reasons.push("email looks similar"); }
    }

    // 80%+ only when the email letters really are 80%+ the same (Sai, 7 Dec: 80% = approved). A shared surname in the
    // email ("singh") is a hint, not a match: Devendra Singh <devendras.singh05> is not <devenpsingh> or <hdsingh92>.
    let confidence = Math.min(99, Math.round(score));
    if (confidence >= 80 && textSimilarity(emailLetters(email), emailLetters(l.email)) < 0.8) confidence = 79;
    if (confidence >= minConfidence) {
      out.push({ learnerId: l.id, name: l.name, email: l.email || "", phone: l.phone || "", confidence, reason: reasons.join(" · ") || "similar name", nameKey: lTokens.join(" ") });
    }
  }
  out.sort((a, b) => b.confidence - a.confidence);
  // Several learners with the same name and the same score: the name can't tell them apart, say so
  const tied = new Map();
  for (const o of out) { const k = `${o.nameKey}|${o.confidence}`; tied.set(k, (tied.get(k) || 0) + 1); }
  return out.slice(0, limit).map(({ nameKey, ...o }) => {
    const n = tied.get(`${nameKey}|${o.confidence}`);
    return n > 1 ? { ...o, sameName: n, reason: `${o.reason} · ${n} learners have this name, check the email or phone` } : o;
  });
}
