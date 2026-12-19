// Masterclass numbers are saved once and read per click (18 Dec: a clicked number on Vercel never opened).
// A clicked number must open exactly that many people; "missed" people who already signed up again are marked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { initDb, q, insertMany } from "../server/db.js";
import * as mc from "../server/masterclass.js";

await initDb({ url: "", dataDir: ":memory:" });
const W = "Flute Masterclass with Harsh Dave - Sunday 13th Dec, 11 am";
await q(`INSERT INTO mc_webinars (uuid, webinar_id, zoom_account, topic, kind, start_time) VALUES ('u13', 'w13', 'zoom1', $1, 'india', '2026-12-13T05:15:00Z')`, [W]);
await insertMany({ query: (t, p) => q(t, p) }, "mc_registrants", ["webinar_id", "registrant_id", "name", "email", "phone"], [
  ["w13", "1", "Stayed Buyer", "buy@x.in", null], ["w13", "2", "Left Early", "left@x.in", null],
  ["w13", "3", "Missed Again", "again@x.in", null], ["w13", "4", "Missed Gone", "gone@x.in", null]
]);
await insertMany({ query: (t, p) => q(t, p) }, "mc_participants", ["uuid", "name", "email", "join_time", "leave_time"], [
  ["u13", "Stayed Buyer", "buy@x.in", "2026-12-13T05:20:00Z", "2026-12-13T07:20:00Z"],
  ["u13", "Left Early", "left@x.in", "2026-12-13T05:20:00Z", "2026-12-13T05:50:00Z"]
]);
await q(`INSERT INTO learners (source_key, name, email, payment_date, status) VALUES ('t1', 'Stayed Buyer', 'buy@x.in', '2026-12-14', 'paid')`);
// "Missed Again" has already registered for the next Sunday (an upcoming masterclass on Zoom)
await q(`INSERT INTO mc_upcoming (webinar_id, kind, topic, start_time, registrants) VALUES ('w20', 'india', 'Flute Masterclass with Harsh Dave - Sunday 20th Dec, 11 am', now() + interval '2 days', 1)`);
await q(`INSERT INTO mc_registrants (webinar_id, registrant_id, name, email) VALUES ('w20', '9', 'Missed Again', 'again@x.in')`);

test("RULE a clicked number opens exactly that many people, read from the saved numbers (Sai 18 Dec)", async () => {
  await mc.rebuildReport();
  const sum = await mc.reportSummary();
  const row = sum.rows.find(r => r.key === "india:2026-12-13");
  assert.ok(row, "the masterclass is in the saved summary");
  const [day] = await mc.reportPeople([row.key]);
  const n = f => day.people.filter(f).length;
  assert.equal(n(p => p.paid === "paid"), row.paid);
  assert.equal(n(p => p.registered), row.registered);
  assert.equal(n(p => p.joined), row.joined);
  assert.equal(n(p => p.segment === "left_unpaid"), row.segments.left_unpaid);
  assert.equal(n(p => p.segment === "left_paid"), row.segments.left_paid);
  assert.deepEqual([row.registered, row.joined, row.paid, row.segments.missed], [4, 2, 1, 2]);
  assert.equal(sum.upcoming.length, 1, "the next masterclass is listed with its registrations so far");
});

test("RULE 'missed' people who already signed up for a later masterclass are marked, never just 'not joined' (Sai 18 Dec)", async () => {
  const [day] = await mc.reportPeople(["india:2026-12-13"]);
  const again = day.people.find(p => p.email === "again@x.in"), gone = day.people.find(p => p.email === "gone@x.in");
  assert.equal(again.segment, "missed");
  assert.equal(again.nextReg.kind, "india");
  assert.ok(again.nextReg.day > "2026-12-13");
  assert.equal(gone.nextReg, null);
  assert.equal(day.row.missedNextReg, 1);
  // The same day's 8 pm Retarget counts as "next" for the 11 am; an earlier sign-up never does
  const s = new Map([["e:a@x.in", [{ day: "2026-12-13", kind: "repeat" }, { day: "2026-12-06", kind: "india" }]]]);
  assert.deepEqual(mc.nextSignup(s, ["e:a@x.in"], "2026-12-13", "india"), { day: "2026-12-13", kind: "repeat" });
  assert.equal(mc.nextSignup(s, ["e:a@x.in"], "2026-12-13", "repeat"), null);
});

// Harsh's names (17 Dec); Kundan 19 Dec split "Attended < 45 min" into did not pay / paid
test("RULE the groups carry Harsh's names from the meeting (17 Dec), with < 45 min split by paid (Kundan 19 Dec)", () => {
  assert.deepEqual(mc.SEGMENTS.map(s => s[1]), ["Missed", "Missed 11 am, came at 8 pm", "Attended < 45 min, did not pay", "Attended < 45 min, paid", "Attended 45+ min, did not pay", "Attended 45+ min, paid", "Joined late (after 45 min), did not pay", "Joined late (after 45 min), paid"]);
});

test("RULE the Source filter: each masterclass's numbers split by channel add back up to the whole (Sai 18 Dec)", async () => {
  const sum = await mc.reportSummary();
  for (const r of sum.rows) {
    for (const k of ["registered", "joined", "missed", "left", "stayed", "late", "paid", "already"]) {
      assert.equal(mc.SRC_CHANNELS.reduce((a, ch) => a + r.bySrc[ch][k], 0), r[k], `${r.key} ${k}`);
    }
    for (const g of Object.keys(r.segments)) assert.equal(mc.SRC_CHANNELS.reduce((a, ch) => a + r.bySrc[ch].segments[g], 0), r.segments[g]);
  }
  assert.equal(mc.channelOf("Organic"), "organic");
  assert.equal(mc.channelOf(mc.ZOOM_ONLY), "zoom");
});

test("RULE the big numbers and the groups count the same people: Missed big number = Missed group (Sai 18 Dec 'why 2 numbers?')", async () => {
  const sum = await mc.reportSummary();
  for (const r of sum.rows) {
    const [day] = await mc.reportPeople([r.key]);
    const n = f => day.people.filter(f).length;
    assert.equal(r.ncRegistered, n(p => p.registered && p.paid !== "already"));
    assert.equal(r.ncJoined, r.segments.left_unpaid + r.segments.left_paid + r.segments.stayed_unpaid + r.segments.stayed_paid + r.segments.late_unpaid + r.segments.late_paid, "Came = the six 'came' groups");
    assert.equal(r.ncRegistered, r.segments.missed + n(p => p.registered && p.joined && p.paid !== "already"), "Registered = Missed + registered who came");
    for (const ch of mc.SRC_CHANNELS) assert.ok(r.bySrc[ch].ncRegistered != null);
  }
});
