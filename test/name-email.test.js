import { test } from "node:test";
import assert from "node:assert/strict";
import { buildLearnerIndex, resolveIdentity, nameEmailCandidates, nameEmailMatch, nameLetters, emailLetters } from "../server/match.js";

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

test("name + email: 80–89% name = Likely match for a person, not counted (Kina Joshi vs Kiral Joshi)", () => {
  const w = { name: "Kina Joshi", email: "kinajoshi7876@example.com" };
  assert.equal(resolveIdentity(w, idx(), links).learnerId, null);
  const c = nameEmailCandidates(w, L);
  assert.equal(c.length, 1);
  assert.equal(c[0].learner.id, 5);
  assert.ok(c[0].nameSimilarity < 0.9);
});

test("name + email: two learners fit = not counted, both offered (two Tarun Mehras)", () => {
  const w = { name: "Tarun Mehra", email: "metarunmehra@example.com" };
  assert.equal(nameEmailMatch(w, L), null);
  assert.equal(resolveIdentity(w, idx(), links).learnerId, null);
  assert.deepEqual(nameEmailCandidates(w, L).map(x => x.learner.id).sort(), [6, 7]);
});

test("name + email: no Zoom email = never matched this way; 'Not this person' undoes it", () => {
  assert.equal(resolveIdentity({ name: "Seema Verma", email: "" }, idx(), links).learnerId, null);
  const undone = new Map([["email:seemaverma2007.sv@example.com", { decision: "no_fuzzy" }]]);
  assert.equal(resolveIdentity({ name: "Seema Verma", email: "seemaverma2007.sv@example.com" }, idx(), undone).learnerId, null);
});
