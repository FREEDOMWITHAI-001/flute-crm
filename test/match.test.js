import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normEmail, normPhone, phoneKey, normName, nameTokens, regionFor, fixEmailTypos, fullNameKey,
  buildLearnerIndex, resolveIdentity, suggestLearners
} from "../server/match.js";

// ---------- normEmail ----------
test("normEmail: lower-cases and trims surrounding whitespace", () => {
  assert.equal(normEmail("  Asha.Rao@GMAIL.com \n"), "asha.rao@gmail.com");
});

test("normEmail: anything that is not a plausible address becomes empty", () => {
  for (const bad of [null, undefined, "", "   ", "asha", "asha@", "@gmail.com", "asha@gmail", "as ha@gmail.com", "a@@b.com"]) {
    assert.equal(normEmail(bad), "", String(bad));
  }
});

test("normEmail: does not fix domain typos by itself (that is fixEmailTypos' job)", () => {
  assert.equal(normEmail("A@Gmai.com"), "a@gmai.com");
  assert.equal(fixEmailTypos("A@Gmai.com"), "a@gmail.com");
});

test("fixEmailTypos: covers gmial/gamil/g.mail, yahoo/outlook .con and returns '' for invalid input", () => {
  assert.equal(fixEmailTypos("x@gmial.com"), "x@gmail.com");
  assert.equal(fixEmailTypos("x@gamil.co"), "x@gmail.com");
  assert.equal(fixEmailTypos("x@g.mail.com"), "x@gmail.com");
  assert.equal(fixEmailTypos("x@yahoo.con"), "x@yahoo.com");
  assert.equal(fixEmailTypos("x@outlook.cm"), "x@outlook.com");
  assert.equal(fixEmailTypos("x@company.co"), "x@company.co"); // a real .co domain is left alone
  assert.equal(fixEmailTypos("not-an-email"), "");
});

// ---------- normPhone / phoneKey ----------
test("normPhone: a bare Indian 10-digit mobile gets the 91 country code", () => {
  assert.equal(normPhone("98765 43210"), "919876543210");
  assert.equal(normPhone("98765-43210"), "919876543210");
});

test("normPhone: +91, 0091 and a leading trunk 0 all normalise to the same number", () => {
  for (const p of ["+91 98765 43210", "0091 9876543210", "09876543210", "(+91) 98765-43210"]) {
    assert.equal(normPhone(p), "919876543210", p);
  }
});

test("normPhone: a 10-digit number not starting 6-9 is kept as is (not an Indian mobile)", () => {
  assert.equal(normPhone("2025550123"), "2025550123");
});

test("normPhone: foreign numbers keep their own country code", () => {
  assert.equal(normPhone("+1 (415) 555-0123"), "14155550123");
  assert.equal(normPhone("+44 7911 123456"), "447911123456");
  assert.equal(normPhone("+971 50 123 4567"), "971501234567");
});

test("normPhone: empty, too short or digit-free input is unusable", () => {
  for (const p of [null, undefined, "", "1234567", "abc", "+91", "--"]) assert.equal(normPhone(p), "", String(p));
  assert.equal(normPhone(12345678), "12345678"); // 8 digits is the minimum and numbers are accepted
});

test("phoneKey: the same mobile written with or without country code compares equal", () => {
  const k = phoneKey("9876543210");
  assert.equal(k, "9876543210");
  assert.equal(phoneKey("+91-98765-43210"), k);
  assert.equal(phoneKey("0091 98765 43210"), k);
});

test("phoneKey: short (8-9 digit) numbers are kept whole and empty input gives ''", () => {
  assert.equal(phoneKey("12345678"), "12345678");
  assert.equal(phoneKey(""), "");
  assert.equal(phoneKey("123"), "");
});

// ---------- regionFor ----------
test("regionFor: an Indian phone means India, a foreign phone means Overseas", () => {
  assert.equal(regionFor({ phone: "+91 98765 43210" }), "India");
  assert.equal(regionFor({ phone: "9876543210" }), "India");
  assert.equal(regionFor({ phone: "+1 415 555 0123" }), "Overseas");
  assert.equal(regionFor({ phone: "+971 50 123 4567" }), "Overseas");
});

test("regionFor: the phone wins over a contradicting country", () => {
  assert.equal(regionFor({ phone: "+1 415 555 0123", country: "India" }), "Overseas");
  assert.equal(regionFor({ phone: "+91 98765 43210", country: "USA" }), "India");
});

test("regionFor: without a usable phone, the country decides (IN/IND/India/Bharat, any case)", () => {
  for (const c of ["IN", "ind", " India ", "BHARAT"]) assert.equal(regionFor({ country: c }), "India", c);
  assert.equal(regionFor({ phone: "123", country: "Canada" }), "Overseas");
  assert.equal(regionFor({ country: "Indonesia" }), "Overseas");
});

test("regionFor: no phone and no country gives null (unknown), including no argument at all", () => {
  assert.equal(regionFor({}), null);
  assert.equal(regionFor({ phone: "", country: "" }), null);
  assert.equal(regionFor(), null);
});

// ---------- normName / nameTokens / fullNameKey ----------
test("normName: lower-cases, turns punctuation and brackets into spaces and collapses whitespace", () => {
  assert.equal(normName("  Anil   (Kumar)-Sharma!! "), "anil kumar sharma");
  assert.equal(normName(null), "");
});

test("normName: strips accents (José Müller -> jose muller)", () => {
  assert.equal(normName("José Müller"), "jose muller");
});

test("nameTokens: drops device words, titles, digits and single letters", () => {
  assert.deepEqual(nameTokens("Dr. Anil-Kumar 2 iPhone"), ["anil", "kumar"]);
  assert.deepEqual(nameTokens("Priya's Galaxy S23 Zoom User"), ["priya", "s23"]);
  assert.deepEqual(nameTokens("R K Flute Practice"), []);
});

test("fullNameKey: needs two real words and at least 6 letters in total", () => {
  assert.equal(fullNameKey("Mrs. Asha  Rao (iPad)"), "asha rao");
  assert.equal(fullNameKey("Al Bo"), "");        // 2 words but only 4 letters
  assert.equal(fullNameKey("Ravi K"), "");       // initial does not count as a word
  assert.equal(fullNameKey(""), "");
});

// ---------- buildLearnerIndex ----------
const L = [
  { id: 1, name: "Asha Rao", email: "Asha.Rao@gmail.com", phone: "+91 98765 43210" },
  { id: 2, name: "Ravi Shankar", email: "ravi.s@gmail.com", phone: "" },
  { id: 3, name: "Ravi Shankar", email: "rs2@gmail.com", phone: "" },
  { id: 4, name: "Duplicate Email", email: "asha.rao@gmail.com", phone: "9876543210" },
  { id: 5, name: "Meera Iyer", email: "", phone: "+1 415 555 0123" }
];
const idx = buildLearnerIndex(L);
const noLinks = new Map();

test("buildLearnerIndex: email and phone lookups are normalised and the first learner wins on duplicates", () => {
  assert.equal(idx.byEmail.get("asha.rao@gmail.com").id, 1);
  assert.equal(idx.byPhone.get("9876543210").id, 1);
  assert.equal(idx.byPhone.get("4155550123").id, 5);
  assert.equal(idx.byId.get(4).name, "Duplicate Email");
  assert.equal(idx.all, L);
});

test("buildLearnerIndex: a full name shared by two learners is stored as null; the same learner listed twice is not", () => {
  assert.equal(idx.byName.get("ravi shankar"), null);
  assert.equal(idx.byName.get("asha rao").id, 1);
  const twice = buildLearnerIndex([{ id: 9, name: "Kiran Bedi" }, { id: 9, name: "Kiran Bedi" }]);
  assert.equal(twice.byName.get("kiran bedi").id, 9);
});

test("buildLearnerIndex: learners missing email/phone/name are indexed by id only", () => {
  const i = buildLearnerIndex([{ id: 7 }]);
  assert.equal(i.byId.get(7).id, 7);
  assert.equal(i.byEmail.size + i.byPhone.size + i.byName.size, 0);
});

// ---------- resolveIdentity ----------
test("resolveIdentity: identity key is the email when valid, else the normalised name, else 'unknown'", () => {
  assert.equal(resolveIdentity({ name: "X", email: " Z@Y.com " }, idx, noLinks).identityKey, "email:z@y.com");
  assert.equal(resolveIdentity({ name: "Gopal (iPhone)", email: "bad" }, idx, noLinks).identityKey, "name:gopal iphone");
  const r = resolveIdentity({}, idx, noLinks);
  assert.deepEqual(r, { personKey: "name:unknown", learnerId: null, via: "none", excluded: false, identityKey: "name:unknown" });
});

test("resolveIdentity: a 'not a learner' decision beats even an exact email match", () => {
  const links = new Map([["email:asha.rao@gmail.com", { decision: "not_learner" }]]);
  const r = resolveIdentity({ name: "Asha Rao", email: "asha.rao@gmail.com" }, idx, links);
  assert.equal(r.excluded, true);
  assert.equal(r.via, "excluded");
  assert.equal(r.learnerId, null);
  assert.equal(r.personKey, "email:asha.rao@gmail.com");
});

test("resolveIdentity: a manual link takes precedence over email and phone", () => {
  const links = new Map([["email:asha.rao@gmail.com", { decision: "match", learnerId: 5 }]]);
  const r = resolveIdentity({ name: "Asha Rao", email: "asha.rao@gmail.com", phone: "9876543210" }, idx, links);
  assert.deepEqual([r.learnerId, r.via, r.personKey], [5, "manual", "learner:5"]);
});

test("resolveIdentity: a manual link to a no-longer-existing learner falls back to normal matching", () => {
  const links = new Map([["email:asha.rao@gmail.com", { decision: "match", learnerId: 999 }]]);
  const r = resolveIdentity({ email: "asha.rao@gmail.com" }, idx, links);
  assert.deepEqual([r.learnerId, r.via], [1, "email"]);
});

test("resolveIdentity: manual links also work for name-only (no email) identities", () => {
  const links = new Map([["name:gopal", { decision: "match", learnerId: 2 }]]);
  assert.equal(resolveIdentity({ name: "Gopal" }, idx, links).learnerId, 2);
});

test("resolveIdentity: the registrant's phone matches when the email is unknown, in any format", () => {
  const r = resolveIdentity({ name: "Someone", email: "unknown@x.com", phone: "0091-98765-43210" }, idx, noLinks);
  assert.deepEqual([r.learnerId, r.via, r.identityKey], [1, "phone", "email:unknown@x.com"]);
});

test("resolveIdentity: email beats phone when they point to different learners", () => {
  const r = resolveIdentity({ email: "ravi.s@gmail.com", phone: "+14155550123" }, idx, noLinks);
  assert.deepEqual([r.learnerId, r.via], [2, "email"]);
});

test("resolveIdentity: a typo'd email still matches via the fixed email but keeps the typed identity key", () => {
  const r = resolveIdentity({ email: "Ravi.S@gmial.con" }, idx, noLinks);
  assert.deepEqual([r.learnerId, r.via, r.identityKey], [2, "email", "email:ravi.s@gmial.con"]);
});

// ---------- suggestLearners ----------
const S = [
  { id: 1, name: "Ravi Shankar", email: "ravi.s@gmail.com", phone: "111" },
  { id: 2, name: "Ravi Shankar", email: "rs2@gmail.com" },
  { id: 3, name: "Anita Desai", email: "anitadesai@yahoo.com" },
  { id: 4, name: "Ravindra Jadeja", email: "rj@gmail.com" },
  { id: 5, name: "Ravi Teja", email: "teja@gmail.com" },
  { id: 6, name: "Zoom User", email: "zu@gmail.com" } // no real name tokens, never suggested
];

test("suggestLearners: no usable name and no usable email gives no suggestions", () => {
  assert.deepEqual(suggestLearners({ name: "", email: "" }, S), []);
  assert.deepEqual(suggestLearners({ name: "iPhone", email: "ab@x.com" }, S), []); // "ab" is too short to be evidence
});

test("suggestLearners: guest/device names like 'Zoom User' or 'Galaxy S' suggest nobody", () => {
  assert.deepEqual(suggestLearners({ name: "Zoom User" }, S), []);
  assert.deepEqual(suggestLearners({ name: "Samsung Galaxy S" }, S), []);
});

test("suggestLearners: a name alone is capped at 70 even when it matches exactly", () => {
  const out = suggestLearners({ name: "Anita Desai" }, S);
  assert.equal(out[0].learnerId, 3);
  assert.equal(out[0].confidence, 70);
  assert.equal(out[0].reason, "full name matches");
  assert.equal(out[0].email, "anitadesai@yahoo.com");
  assert.equal(out[0].phone, "");
  assert.ok(!("nameKey" in out[0]), "internal nameKey must not leak");
});

test("suggestLearners: learners sharing the same name and score are flagged sameName with a warning", () => {
  const out = suggestLearners({ name: "Ravi Shankar" }, S);
  assert.deepEqual(out.slice(0, 2).map(o => o.learnerId).sort(), [1, 2]);
  for (const o of out.slice(0, 2)) {
    assert.equal(o.sameName, 2);
    assert.equal(o.reason, "full name matches · 2 learners have this name, check the email or phone");
  }
});

test("suggestLearners: email evidence breaks a same-name tie and lifts the right learner above 70", () => {
  const out = suggestLearners({ name: "Ravi Shankar", email: "ravi.s@outlook.com" }, S);
  assert.equal(out[0].learnerId, 1);
  assert.equal(out[0].confidence, 99); // 70 + 29, capped at 99
  assert.equal(out[0].reason, "full name matches · email looks similar");
  assert.equal(out[0].sameName, undefined);
  assert.equal(out[1].learnerId, 2);
  assert.equal(out[1].sameName, undefined);
});

test("suggestLearners: results are sorted best first and cut to the limit", () => {
  const out = suggestLearners({ name: "Ravi" }, S, { limit: 10, minConfidence: 0 });
  for (let i = 1; i < out.length; i++) assert.ok(out[i - 1].confidence >= out[i].confidence);
  assert.equal(suggestLearners({ name: "Ravi" }, S, { limit: 1, minConfidence: 0 }).length, 1);
  assert.equal(suggestLearners({ name: "Ravi" }, S).length <= 3, true);
});

test("suggestLearners: first-name-only match explains itself and partial shares name the shared word", () => {
  const first = suggestLearners({ name: "Ravi" }, S, { minConfidence: 0 });
  assert.equal(first.find(o => o.learnerId === 5).reason, "first name matches");
  const shared = suggestLearners({ name: "Kumar Shankar" }, S, { minConfidence: 0 });
  assert.match(shared.find(o => o.learnerId === 1).reason, /^shares "shankar"/);
});

test("suggestLearners: a name that only starts the same ('Ravin' ~ 'Ravindra') scores 30", () => {
  const out = suggestLearners({ name: "Ravin" }, S);
  const r = out.find(o => o.learnerId === 4);
  assert.equal(r.confidence, 30);
  assert.equal(r.reason, "name starts the same");
});

test("suggestLearners: minConfidence filters weak matches out", () => {
  assert.ok(suggestLearners({ name: "Ravin" }, S, { minConfidence: 31 }).every(o => o.learnerId !== 4));
});

test("suggestLearners: email-only evidence scores 29 and is surfaced when the threshold allows it", () => {
  const out = suggestLearners({ name: "", email: "anitadesai99@gmail.com" }, S, { minConfidence: 1 });
  assert.equal(out.length, 1);
  assert.deepEqual([out[0].learnerId, out[0].confidence, out[0].reason], [3, 29, "email looks similar"]);
});

// Email-only evidence tops out at 29; the default floor (25) lets it show
test("suggestLearners: email-only evidence surfaces a suggestion with default options", () => {
  const out = suggestLearners({ name: "", email: "anitadesai99@gmail.com" }, S);
  assert.equal(out[0]?.learnerId, 3);
});

// Names in Hindi or other scripts keep their letters, so they don't all collapse into "name:unknown"
test("resolveIdentity: two different non-Latin names without email do not share one identity", () => {
  const a = resolveIdentity({ name: "सुरेश शर्मा" }, idx, noLinks);
  const b = resolveIdentity({ name: "प्रिया पटेल" }, idx, noLinks);
  assert.notEqual(a.identityKey, b.identityKey);
});

test("membership labels in a Zoom name are ignored, so 'LIFETIME DIAMOND Kavin Karthi' matches Kavin Karthi", () => {
  const idx = buildLearnerIndex([{ id: 77, name: "Kavin Karthi", email: "kk@example.com", phone: "" }]);
  assert.equal(fullNameKey("LIFETIME DIAMOND Kavin Karthi"), fullNameKey("Kavin Karthi"));
  const r = resolveIdentity({ name: "LIFETIME DIAMOND Kavin Karthi", email: "" }, idx, new Map());
  assert.equal(r.learnerId, 77);
});
