import { test } from "node:test";
import assert from "node:assert/strict";
import {
  IST_OFFSET_MIN, DAY_CODES, istDate, istTime, istInstant, weekday, addDays, daysBetween, todayIst, fmtShortDate
} from "../server/time.js";

// ---------- constants ----------
test("time: IST offset is a fixed +5:30 (330 minutes) and day codes start on Sunday", () => {
  assert.equal(IST_OFFSET_MIN, 330);
  assert.deepEqual(DAY_CODES, ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]);
});

// ---------- istDate / istTime ----------
test("istDate: 18:29Z is still the same IST day, 18:30Z is already the next IST day", () => {
  assert.equal(istDate("2026-03-14T18:29:59Z"), "2026-03-14");
  assert.equal(istDate("2026-03-14T18:30:00Z"), "2026-03-15");
});

test("istDate: rolls over month and year end at IST midnight", () => {
  assert.equal(istDate("2026-01-31T18:30:00Z"), "2026-02-01");
  assert.equal(istDate("2026-12-31T18:29:00Z"), "2026-12-31");
  assert.equal(istDate("2026-12-31T18:30:00Z"), "2027-01-01");
});

test("istDate: handles leap day (Feb 28 -> Feb 29 in 2028, Feb 28 -> Mar 1 in 2027)", () => {
  assert.equal(istDate("2028-02-28T18:30:00Z"), "2028-02-29");
  assert.equal(istDate("2027-02-28T18:30:00Z"), "2027-03-01");
});

test("istDate / istTime: accept a Date, an ISO string or epoch milliseconds alike", () => {
  const iso = "2026-06-07T04:00:00Z"; // 09:30 IST
  for (const input of [iso, new Date(iso), Date.parse(iso)]) {
    assert.equal(istDate(input), "2026-06-07");
    assert.equal(istTime(input), "09:30");
  }
});

test("istDate: an input already carrying +05:30 maps back to its own wall-clock date", () => {
  assert.equal(istDate("2026-06-07T00:05:00+05:30"), "2026-06-07");
  assert.equal(istTime("2026-06-07T00:05:00+05:30"), "00:05");
});

test("istTime: 18:29Z is 23:59 IST and 18:30Z is 00:00 IST", () => {
  assert.equal(istTime("2026-03-14T18:29:00Z"), "23:59");
  assert.equal(istTime("2026-03-14T18:30:00Z"), "00:00");
});

test("istDate / istTime: no daylight-saving shift in March or October (offset always +5:30)", () => {
  // Dates where Europe/US switch clocks; IST must not move.
  for (const day of ["2026-03-08", "2026-03-29", "2026-10-25", "2026-11-01"]) {
    assert.equal(istTime(`${day}T06:00:00Z`), "11:30", day);
  }
});

test("istDate: an unparseable input throws instead of returning a bogus date", () => {
  assert.throws(() => istDate("not a date"), RangeError);
  assert.throws(() => istTime(undefined), RangeError);
});

// ---------- istInstant ----------
test("istInstant: an IST date + time becomes the right UTC instant", () => {
  assert.equal(istInstant("2026-06-07", "09:30").toISOString(), "2026-06-07T04:00:00.000Z");
});

test("istInstant: defaults to IST midnight, which is 18:30Z on the previous UTC day", () => {
  assert.equal(istInstant("2026-01-01").toISOString(), "2025-12-31T18:30:00.000Z");
});

test("istInstant round-trips with istDate and istTime", () => {
  const d = istInstant("2028-02-29", "23:45");
  assert.equal(istDate(d), "2028-02-29");
  assert.equal(istTime(d), "23:45");
});

test("istInstant: a malformed time gives an Invalid Date", () => {
  assert.ok(Number.isNaN(istInstant("2026-06-07", "9:30").getTime()));
});

// ---------- weekday ----------
test("weekday: returns 0 for Sunday through 6 for Saturday, independent of server TZ", () => {
  assert.equal(weekday("2026-11-29"), 0); // Sunday
  assert.equal(weekday("2026-11-30"), 1); // Monday
  assert.equal(weekday("2026-12-05"), 6); // Saturday
  assert.equal(DAY_CODES[weekday("2028-02-29")], "Tue");
});

// ---------- addDays ----------
test("addDays: crosses month, year and leap-day boundaries", () => {
  assert.equal(addDays("2026-01-31", 1), "2026-02-01");
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addDays("2028-02-28", 1), "2028-02-29");
  assert.equal(addDays("2027-02-28", 1), "2027-03-01");
});

test("addDays: negative and zero days go backwards / stay put", () => {
  assert.equal(addDays("2027-01-01", -1), "2026-12-31");
  assert.equal(addDays("2028-03-01", -1), "2028-02-29");
  assert.equal(addDays("2026-06-07", 0), "2026-06-07");
  assert.equal(addDays("2026-06-07", -7 * 14), "2026-03-01");
});

test("addDays: adding whole weeks across a DST date keeps the same weekday", () => {
  const sunday = "2026-03-01";
  for (let w = 1; w <= 40; w++) assert.equal(weekday(addDays(sunday, 7 * w)), 0);
});

// ---------- daysBetween ----------
test("daysBetween: counts calendar days, negative when the order is reversed", () => {
  assert.equal(daysBetween("2026-06-01", "2026-06-08"), 7);
  assert.equal(daysBetween("2026-06-08", "2026-06-01"), -7);
  assert.equal(daysBetween("2026-06-01", "2026-06-01"), 0);
});

test("daysBetween: a leap year has 366 days and Feb 2028 has 29", () => {
  assert.equal(daysBetween("2028-01-01", "2029-01-01"), 366);
  assert.equal(daysBetween("2026-01-01", "2027-01-01"), 365);
  assert.equal(daysBetween("2028-02-01", "2028-03-01"), 29);
});

test("daysBetween is the inverse of addDays", () => {
  for (const n of [-400, -1, 0, 1, 59, 365, 1000]) assert.equal(daysBetween("2026-02-15", addDays("2026-02-15", n)), n);
});

// ---------- todayIst ----------
test("todayIst: uses the IST date of the given 'now', not the UTC date", () => {
  assert.equal(todayIst(new Date("2026-11-29T19:00:00Z")), "2026-11-30");
  assert.equal(todayIst(new Date("2026-11-29T18:00:00Z")), "2026-11-29");
  assert.match(todayIst(), /^\d{4}-\d{2}-\d{2}$/);
});

// ---------- fmtShortDate ----------
test("fmtShortDate: formats as 'D Mon YYYY' without a leading zero, in UTC (no off-by-one day)", () => {
  assert.equal(fmtShortDate("2026-01-01"), "1 Jan 2026");
  assert.equal(fmtShortDate("2028-02-29"), "29 Feb 2028");
  assert.equal(fmtShortDate("2026-12-31"), "31 Dec 2026");
  assert.match(fmtShortDate("2026-09-05"), /^5 Sept? 2026$/); // ICU versions differ on "Sep"/"Sept"
});
