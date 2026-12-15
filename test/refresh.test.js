// The hourly sync builds new numbers in the background; pages keep the old ones until then (Sai, 15 Dec)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { initDb, q, db } from "../server/db.js";
import * as store from "../server/store.js";

let batchId;

before(async () => {
  await initDb({ dataDir: ":memory:" });
  batchId = (await q(`INSERT INTO batches (name, start_date) VALUES ('Test batch', '2026-11-29') RETURNING id`))[0].id;
});

after(async () => { await db().close(); });

test("RULE after the sync, pages keep answering from the old numbers until the new ones are ready (Sai, 15 Dec)", async () => {
  const before = await store.getBatchModel(batchId);
  assert.ok(before);
  const building = store.refresh();
  assert.equal(await store.getBatchModel(batchId), before, "while building, the old copy answers (no wait)");
  await building;
  const fresh = await store.getBatchModel(batchId);
  assert.notEqual(fresh, before, "the new copy took over");
});

test("RULE a change a person makes drops the old numbers at once, even while a rebuild is running (Sai, 15 Dec)", async () => {
  const old = await store.getBatchModel(batchId);
  const building = store.refresh();
  store.invalidate();
  const now = await store.getBatchModel(batchId);
  assert.notEqual(now, old, "their change shows at once");
  await building;
  assert.equal(await store.getBatchModel(batchId), now, "the rebuild that started before the change does not replace it");
});

test("RULE the faster name suggestions give exactly the old answers: only learners sharing a name word can reach 60+ (Sai, 15 Dec)", async () => {
  const { suggestLearners } = await import("../server/match.js");
  const first = ["ravi", "kiran", "anita", "suresh", "priya", "sai", "ram", "lakshmi"], last = ["kumar", "reddy", "sharma", "rao", "singh", "patel"];
  const learners = [];
  let n = 0;
  for (const f of first) for (const l of last) for (let k = 0; k < 3; k++) {
    n++;
    learners.push({ id: n, name: `${f} ${l}`, email: `${f}${k ? "." + l : ""}${n}@gmail.com`, phone: "" });
  }
  learners.push({ id: ++n, name: "Ravikumar", email: "ravikumar@gmail.com" }, { id: ++n, name: "K Lakshmi Narayana", email: "kln@yahoo.com" });
  // The old way: every learner is scored (minConfidence 25 still reads them all, so it is the reference)
  const slow = (z, min, limit) => suggestLearners(z, learners, { limit: 999, minConfidence: 25 })
    .filter(x => x.confidence >= min);
  const zooms = [{ name: "Ravi Kumar", email: "ravi.kumar7@gmail.com" }, { name: "kiran reddy", email: "kiranreddy@gmail.com" },
    { name: "Lakshmi", email: "lakshmi.rao19@gmail.com" }, { name: "Ravikumar", email: "ravikumar@gmail.com" }, { name: "Priya S", email: "" }];
  for (const z of zooms) for (const min of [60, 70]) {
    const fast = suggestLearners(z, learners, { limit: 999, minConfidence: min });
    assert.deepEqual(fast.map(x => [x.learnerId, x.confidence]), slow(z, min).map(x => [x.learnerId, x.confidence]), `${z.name} at ${min}`);
  }
});

test("RULE dates read the same after being remembered (Sai, 15 Dec)", async () => {
  const { fmtShortDate } = await import("../server/time.js");
  assert.equal(fmtShortDate("2026-12-10"), "10 Dec 2026");
  assert.equal(fmtShortDate("2026-12-10"), "10 Dec 2026");
  assert.equal(fmtShortDate("2026-01-05"), "5 Jan 2026");
});

test("RULE a change made while a rebuild is running is in the numbers that person gets next (Sai, 15 Dec)", async () => {
  const first = store.refresh();
  const added = (await q(`INSERT INTO batches (name, start_date) VALUES ('Added meanwhile', '2026-12-06') RETURNING id`))[0].id;
  const mine = store.refresh(); // the first build may have read the batches before the insert
  assert.notEqual(mine, first, "a second build is queued, not the one that was already running");
  await mine;
  assert.ok(await store.getBatchModel(added), "the batch added during the first build is there");
});
