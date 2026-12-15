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
