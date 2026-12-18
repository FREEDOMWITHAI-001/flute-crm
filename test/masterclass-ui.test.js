// The Lists groups drawn as three boxes (Sai 18 Dec: "better representation"): each number = its people, and the boxes add up.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public", "index.html"), "utf8");
const cut = (from, to) => { const a = html.indexOf(from), b = html.indexOf(to, a); assert.ok(a > 0 && b > a, from); return html.slice(a, b); };
const src = cut("    const MC_GROUPS = {", "    const MC_SIX = [") + cut("    const MC_SIX_COLOR", "    const mcTime") + cut("    function mcGroupBoxes(", "    // Under a list:");
const make = new Function("esc", "fmtNum", `${src}; return { MC_GROUPS, mcGroupBoxes };`);
const { MC_GROUPS, mcGroupBoxes } = make(s => String(s), n => String(n));

const P = (segment, extra = {}) => ({ segment, registered: true, joined: segment !== "missed", clock: { left: "left", stayed_unpaid: "stayed", stayed_paid: "stayed", late_unpaid: "late", late_paid: "late" }[segment] || "missed", paid: /paid$/.test(segment) && !/unpaid/.test(segment) ? "paid" : "none", ...extra });
const people = [
  P("missed"), P("missed", { nextReg: { day: "2026-12-20", kind: "india" } }), P("left"), P("stayed_unpaid"), P("stayed_unpaid"), P("stayed_paid"), P("late_unpaid"),
  { segment: "already", registered: true, joined: true, clock: "stayed", paid: "already" }
];

test("Lists boxes: Missed / Came / Bought, each number = its people, the Came box adds up Harsh's groups", () => {
  const out = mcGroupBoxes(people, { group: "paid" }, true);
  const num = label => Number((out.match(new RegExp(`<span>${label.replace(/[()+<]/g, m => "\\" + m)}</span><b class="tabular">(\\d+)</b>`)) || [])[1]);
  assert.equal(num("Missed"), 2);
  assert.equal(num("Already signed up again"), 1);
  assert.equal(num("Not signed up again"), 1);
  assert.equal(num("Came"), 5, "left + attended 45+ (both) + joined late (both); already customers are apart");
  assert.equal(num("Attended < 45 min"), 1);
  assert.equal(num("Bought Silver"), 1);
  assert.equal(num("Already customers (bought before)"), 1);
  assert.equal(num("All registered"), 8);
  assert.equal((out.match(/class="mc-b[hi][^"]*on"/g) || []).length, 1, "the clicked number is the one lit");
  assert.equal(people.filter(MC_GROUPS.came6[1]).length, 5);
});
