import { test } from "node:test";
import assert from "node:assert/strict";
import { buildLearnerIndex, resolveIdentity, fuzzyEmailMatch, emailSimilarity, emailCore, FUZZY_EMAIL_MIN } from "../server/match.js";

// Review 2 Dec (Kundan): link a Zoom email to a paid learner when it is 80%+ the same, character by character.
const L = [
  { id: 1, name: "Kiran Patelkar", email: "patelkarkiran@example.com" },
  { id: 2, name: "Q Z Tr", email: "qztr.web@example.com" },
  { id: 3, name: "Meena Verma", email: "meenaverma2007.mv@example.com" },
  { id: 4, name: "Priya Sharma", email: "priya.sharma1@example.com" },
  { id: 5, name: "Raguraman K", email: "raguraman.k@example.com" },
  { id: 6, name: "Raguraman S", email: "raguraman.s@example.com" },
  { id: 7, name: "Ravi", email: "ravi1@example.com" }
];
const idx = () => buildLearnerIndex(L);
const links = new Map();

test("emailCore: part before @, lower case, no dots / dashes / underscores / +tag", () => {
  assert.equal(emailCore("Patelkar.Kiran@Example.com"), "patelkarkiran");
  assert.equal(emailCore("a_b-c.d+zoom@x.com"), "abcd");
  assert.equal(emailCore("not an email"), "");
});

test("emailSimilarity: 1 − edits / longer length", () => {
  assert.equal(emailSimilarity("patelkar.kiran@example.com", "patelkarkiran@example.org"), 1);
  assert.equal(emailSimilarity("abcdefghij@x.com", "abcdefghiz@x.com"), 0.9);
  assert.equal(emailSimilarity("abcdefghij@x.com", "abcdefghyz@x.com"), 0.8);
  assert.ok(emailSimilarity("abcdefghij@x.com", "abcdefgxyz@x.com") < FUZZY_EMAIL_MIN);
});

test("fuzzy: the meeting's examples are linked (dots, Gmail vs Yahoo, a typo)", () => {
  const i = idx();
  assert.equal(resolveIdentity({ name: "Kiran", email: "patelkar.kiran@example.com" }, i, links).learnerId, 1);
  const y = resolveIdentity({ name: "qztr", email: "qztr.web@example.org" }, i, links);
  assert.equal(y.learnerId, 2);
  assert.equal(y.via, "email_fuzzy");
  assert.equal(y.similarity, 1);
  const t = resolveIdentity({ name: "Meena", email: "meenaverma2007mv@example.com" }, i, links);
  assert.equal(t.learnerId, 3);
  const typo = resolveIdentity({ name: "x", email: "meenaverma207.mv@example.com" }, i, links); // one letter missing
  assert.equal(typo.learnerId, 3);
  assert.ok(typo.similarity >= 0.8 && typo.similarity < 1);
});

test("fuzzy: an exact email still wins and is reported as 'email'", () => {
  assert.equal(resolveIdentity({ name: "x", email: "qztr.web@example.com" }, idx(), links).via, "email");
});

test("fuzzy: below 80% is not linked", () => {
  const r = resolveIdentity({ name: "Someone Else", email: "markxyz.sur@example.com" }, idx(), links);
  assert.equal(r.learnerId, null);
  assert.equal(r.via, "none");
});

test("fuzzy: two learners both 80%+ the same = not linked (can't tell which), stays for review", () => {
  // raguraman.k / raguraman.s: "ragurraman" is close to both
  assert.equal(fuzzyEmailMatch("raguraman@example.com", idx()), null);
  assert.equal(resolveIdentity({ name: "Raguraman", email: "raguraman@example.com" }, idx(), links).learnerId, null);
});

test("fuzzy: emails that differ only in their numbers are not linked (priya.sharma1 vs priya.sharma2)", () => {
  assert.equal(fuzzyEmailMatch("priya.sharma2@example.com", idx()), null);
});

test("fuzzy: short emails (under 5 letters before the @) are never fuzzy-matched", () => {
  assert.equal(fuzzyEmailMatch("ravi@example.com", idx()), null);
  assert.equal(fuzzyEmailMatch("rav1@example.com", idx()), null);
});

test("fuzzy: a manual 'not a learner' decision still wins", () => {
  const l = new Map([["email:qztr.web@example.org", { decision: "not_learner" }]]);
  assert.equal(resolveIdentity({ name: "x", email: "qztr.web@example.org" }, idx(), l).excluded, true);
});

test("fuzzy: names and phones alone are never fuzzy-matched", () => {
  const r = resolveIdentity({ name: "Kiran Patelka", phone: "9999999999" }, idx(), links);
  assert.equal(r.learnerId, null);
});

test("fuzzy: the prefilter never misses a match the slow way finds", () => {
  const big = Array.from({ length: 400 }, (_, k) => ({ id: 100 + k, name: "P " + k, email: `learner.${(k * 7919).toString(36)}x${k}@example.com` }));
  const i = buildLearnerIndex(big);
  for (const l of big.slice(0, 80)) {
    const core = emailCore(l.email);
    const typo = core.slice(0, 3) + core.slice(4) + "@example.org"; // drop one character
    const slow = big.filter(b => emailSimilarity(typo, b.email) >= FUZZY_EMAIL_MIN);
    const fast = fuzzyEmailMatch(typo, i);
    if (slow.length === 1 && emailCore(slow[0].email).replace(/\d/g, "") !== emailCore(typo).replace(/\d/g, "")) assert.equal(fast?.learner.id, slow[0].id, typo);
    if (slow.length !== 1) assert.equal(fast, null, typo);
  }
});
