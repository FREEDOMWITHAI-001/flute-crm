import { test } from "node:test";
import assert from "node:assert/strict";
import { buildLearnerIndex, resolveIdentity, nameEmailCandidates, nameEmailMatch, nameLetters, emailLetters, emailPartsKey, fixEmailTypos } from "../server/match.js";

// Kundan, 2 Dec: "if the name matches 80% with the mail, consider them". Made-up people shaped like the real review queue.
const L = [
  { id: 1, name: "SeemaVerma", email: "seemaverma5628@example.com" },
  { id: 2, name: "ReemaVerma", email: "reemaverma1965@example.com" },
  { id: 3, name: "Sema Verma", email: "vermasema311@example.com" },
  { id: 4, name: "Rohit Kumar", email: "rohitkumar040@example.com" },
  { id: 5, name: "Kiral Joshi", email: "kiraljoshi@example.com" },
  { id: 6, name: "tarun mehra", email: "tarunmehra10@example.com" },
  { id: 7, name: "Tarun Mehra", email: "tarun78_mehra@example.org" },
  { id: 8, name: "DeepakRane", email: "drdeepakrane54@example.com" }
];
const idx = () => buildLearnerIndex(L);
const links = new Map();

test("name + email: letters only (spaces in names and numbers in emails don't count)", () => {
  assert.equal(nameLetters("Seema  Verma"), nameLetters("SeemaVerma"));
  assert.equal(emailLetters("seemaverma2007.sv@example.com"), "seemavermasv");
  assert.equal(emailLetters("seemaverma5628@example.com"), "seemaverma");
});

test("name + email: Kundan's case is counted as the paid learner (name 100%, email 83%)", () => {
  const r = resolveIdentity({ name: "Seema Verma", email: "seemaverma2007.sv@example.com" }, idx(), links);
  assert.equal(r.learnerId, 1);
  assert.equal(r.via, "name_email");
  assert.equal(r.nameSimilarity, 1);
  assert.equal(r.similarity, 0.83);
  assert.equal(resolveIdentity({ name: "Deepak Rane", email: "deepakrane907@example.com" }, idx(), links).learnerId, 8);
});

test("name + email: a similar name alone is never enough (Mohit Kumar is not Rohit Kumar)", () => {
  assert.equal(resolveIdentity({ name: "Mohit Kumar", email: "iammohitk@example.com" }, idx(), links).learnerId, null);
  assert.deepEqual(nameEmailCandidates({ name: "Mohit Kumar", email: "iammohitk@example.com" }, L), []);
});

// Changed 7 Dec (Sai, asked twice): 80%+ name and email is counted automatically, not left as "Likely match"
test("name + email: 80–89% name with an 80%+ email is counted automatically (Kina Joshi = Kiral Joshi's account)", () => {
  const w = { name: "Kina Joshi", email: "kinajoshi7876@example.com" };
  assert.equal(resolveIdentity(w, idx(), links).learnerId, 5);
  const c = nameEmailCandidates(w, L);
  assert.equal(c.length, 1);
  assert.ok(c[0].nameSimilarity < 0.9);
});

// Changed 7 Dec (Sai): a tie is broken by the email provider when only one of them shares it
test("name + email: two learners fit equally = the one on the same email provider (two Tarun Mehras)", () => {
  const w = { name: "Tarun Mehra", email: "metarunmehra@example.com" };
  assert.deepEqual(nameEmailCandidates(w, L).map(x => x.learner.id).sort(), [6, 7]);
  assert.equal(nameEmailMatch(w, L).learner.id, 6);
  assert.equal(resolveIdentity(w, idx(), links).learnerId, 6);
});

test("name + email: a true tie (same provider too) stays for a person", () => {
  const L3 = [{ id: 6, name: "tarun mehra", email: "tarunmehra10@example.com" }, { id: 7, name: "Tarun Mehra", email: "tarun78_mehra@example.com" }];
  assert.equal(nameEmailMatch({ name: "Tarun Mehra", email: "metarunmehra@example.com" }, L3), null);
});

test("name + email: no Zoom email = never matched this way; 'Not this person' undoes it", () => {
  assert.notEqual(resolveIdentity({ name: "Seema Verma", email: "" }, idx(), links).via, "name_email");
  const undone = new Map([["email:seemaverma2007.sv@example.com", { decision: "no_fuzzy" }]]);
  assert.equal(resolveIdentity({ name: "Seema Verma", email: "seemaverma2007.sv@example.com" }, idx(), undone).learnerId, null);
});

// 2 Dec, from the real review queue (made-up people of the same shape)
const L2 = [
  { id: 21, name: "Kiran Patelkar", email: "patelkar.kiran@example.com" },
  { id: 22, name: "KB Ravikumar", email: "kbravikumar12@example.com" },
  { id: 23, name: "Leela Mohanty", email: "leelamohanty77@example.com" },
  { id: 24, name: "Ravi Kumar", email: "ravi.kumar@example.com" }
];
const idx2 = () => buildLearnerIndex(L2);

test("swapped email parts = the same learner (kiran.patelkar = patelkar.kiran)", () => {
  const r = resolveIdentity({ name: "KP", email: "kiran.patelkar@example.org" }, idx2(), links);
  assert.equal(r.learnerId, 21);
  assert.equal(r.via, "email_parts");
  assert.equal(emailPartsKey("kiran.patelkar@x.com"), emailPartsKey("patelkar_kiran@y.com"));
  // too short to tell people apart: kumar.ravi is not linked to ravi.kumar
  assert.equal(resolveIdentity({ name: "x", email: "kumar.ravi@example.org" }, idx2(), links).learnerId, null);
  // the same parts in the same order on another email service is not a swap: left for a person
  assert.notEqual(resolveIdentity({ name: "x", email: "patelkar-kiran@example.org" }, idx2(), links).via, "email_parts");
});

test("same name words in another order + same email letters = the same learner", () => {
  const r = resolveIdentity({ name: "Ravikumar KB", email: "ravikumarkb128@example.com" }, idx2(), links);
  assert.equal(r.learnerId, 22);
  assert.equal(r.via, "name_order");
  // same words but a different email: not linked
  assert.equal(resolveIdentity({ name: "Mohanty Leela", email: "flowers.home@example.com" }, idx2(), links).learnerId, null);
});

test("email typos gmil.com and .comis are fixed", () => {
  assert.equal(fixEmailTypos("someone1967@gmil.com"), "someone1967@gmail.com");
  assert.equal(fixEmailTypos("someone@gmail.comis"), "someone@gmail.com");
});
