// Kundan review 1 Jan (GoSurila, pages not connected yet, menu, freshness, loading, filters): F11 F13 F15 F16 F17 F18 F25 F27 F33 F34
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8").replace(/\r\n/g, "\n"); // Windows checkouts have CRLF
const fnSrc = (start, end) => { const i = html.indexOf(start); assert.ok(i >= 0, start); return html.slice(i, html.indexOf(end, i)); };

test("RULE F16 GoSurila upload file names become readable exercise names; real titles are kept", async () => {
  const { exerciseTitle } = await import("../server/gosurila.js");
  assert.equal(exerciseTitle("upload_9_sargam_foundation_level_1_7527af"), "Sargam (untitled, Foundation Level 1)");
  assert.equal(exerciseTitle("upload_4e_2_skip_alankar_foundation_2_589584"), "2 skip alankar (untitled, Foundation Level 2)");
  assert.equal(exerciseTitle("upload_7_srgmpdns_foundation_level_1_71cadd"), "SRGMPDNS (untitled, Foundation Level 1)");
  assert.equal(exerciseTitle("upload_2_pdns_with_taal_foundation_l1_0d20b6"), "PDNS with taal (untitled, Foundation Level 1)");
  assert.equal(exerciseTitle("upload_l1_10_bhupali_alap_and_taana_with_track_l1_level_1_eed696"), "Bhupali alap and taana with track (untitled, L1 Level 1)");
  assert.equal(exerciseTitle("upload_sgrs_1321_exercise_with_taal_foundation_level_3_test_830f55"), "SGRS 1321 exercise with taal (untitled, Foundation Level 3)");
  assert.equal(exerciseTitle("upload_3_gmp_foundation_level_1_3ff184", { withLevel: false }), "GMP (untitled)");
  assert.equal(exerciseTitle("5 Swar Alankar"), "5 Swar Alankar");
  assert.equal(exerciseTitle("Hansadhwani Composition 140 BPM"), "Hansadhwani Composition 140 BPM");
});

test("RULE F16 the hardest / most practised exercises never show an upload file name", async () => {
  const src = fs.readFileSync(new URL("../server/gosurila.js", import.meta.url), "utf8"), idx = fs.readFileSync(new URL("../server/index.js", import.meta.url), "utf8");
  assert.match(src, /const exName = i => exerciseTitle\(catalog\.exercises\[i\]\?\.name\)/, "Evaluations graphs (most practised, hardest)");
  assert.match(src, /name: exerciseTitle\(raw, \{ withLevel: false \}\)/, "Analytics > Takes to reach 5 stars");
  assert.match(idx, /exercises: \(g\.data\.catalog\?\.exercises \|\| \[\]\)\.map\(x => \(\{ name: exerciseTitle\(x\.name\) \}\)\)/, "the names the page's lists use");
});

test("RULE F34 'Where students are': one-off courses are not levels, parts add up, total once", () => {
  const { gsLevelGroups } = new Function(`${fnSrc("    function gsLevelGroups(levels)", "    /**\n     * Analytics, laid out")}; return { gsLevelGroups };`)();
  const r = gsLevelGroups([{ level: "Foundation", students: 1507 }, { level: "Foundation Level 1", students: 948 }, { level: "L0 Level 1", students: 56 }, { level: "Christmas special", students: 65 }, { level: "Raga bageshri", students: 3 }]);
  assert.deepEqual(r.groups.map(g => [g.g, g.n]), [["Foundation", 2455], ["L0", 56]]);
  assert.deepEqual(r.events.map(g => [g.g, g.n]), [["Christmas special", 65], ["Raga bageshri", 3]]);
  assert.deepEqual(r.placed, { levels: 2511, events: 68, all: 2579 });
  assert.match(html, /"No level number"/);
  assert.match(html, /Special courses and events \(not levels\)/);
  assert.match(html, /<p class="gsa-total">/, "the total is not behind the notes eye");
});

test("RULE F25 one freshness pattern: 'Updated 12:05 IST · 46 min ago', red after a day", () => {
  const src = fnSrc("    const FRESH_STALE_MS", "    function freshHtml(");
  const { freshText, freshStale } = new Function("relTime", `${src}; return { freshText, freshStale };`)(() => "46 min ago");
  const now = Date.parse("2027-01-01T07:21:00Z"); // 12:51 IST
  assert.equal(freshText("2027-01-01T06:35:00Z", now), "Updated 12:05 IST · 46 min ago");
  assert.equal(freshText("2026-12-29T07:25:00Z", now), "Updated 29 Dec 12:55 IST · 46 min ago");
  assert.equal(freshText(null, now), "Not updated yet");
  assert.equal(freshStale("2026-12-31T06:00:00Z", now), true);
  assert.equal(freshStale("2027-01-01T06:35:00Z", now), false);
  // header, GoSurila, Masterclass sheets, Dispatch, Kit all use it
  for (const s of ["Data as of ${relTime", "GoSurila data from <b>", "read ${esc(relTime(d.syncedAt))} · ${cN(d.total)} orders", "Sheets read: ${fmtNum", "Read from Kit <b>"]) assert.ok(!html.includes(s), s);
  assert.ok((html.match(/freshHtml\(/g) || []).length >= 5);
  assert.match(html, /const syncLabel = lastIso \? freshText\(lastIso\)/);
});

test("RULE F11 + F15 one 'not connected yet' panel (missing, will show, needed, owner, date) on Kit, Finance, Support, Creative, Diamond, WhatsApp", () => {
  assert.match(html, /const TBA = "To be agreed";/);
  assert.match(html, /<dt>Owner<\/dt><dd>\$\{esc\(owner \|\| TBA\)\}<\/dd><\/div><div><dt>Date<\/dt><dd>\$\{esc\(when \|\| TBA\)\}/);
  assert.match(html, /title = "Email \(Kit\) is not connected yet"\) => needPanel\(/);
  assert.match(html, /err \? "Email \(Kit\) could not be read" : "Email \(Kit\) has not been read yet"/);
  for (const t of ["Diamond payments are not connected yet", "Creative engine is not connected yet", "No WhatsApp chats yet", "\\$\\{title\\} is not connected yet"]) assert.match(html, new RegExp(`title: [\`"]${t}[\`"]`));
  assert.doesNotMatch(html, /<h3>Ad Studio link not set<\/h3>/);
  assert.match(html, /r\.error && r\.error\.status === 404\) \{ el\.innerHTML = kitPanel\(/, "a server without Kit says so instead of a blank page");
});

test("RULE F17 GoSurila Activity shows its two lists in place (name, phone, last active, batch)", () => {
  assert.match(html, /const GS_ACT_LISTS = \[\["inactive7", "Signed in, then stopped \(7\+ days\)"\], \["not_activated", "Never signed in"\]\];/);
  assert.match(html, /<th>Name<\/th><th>Phone<\/th><th>Last active<\/th><th>Batch<\/th>/);
  assert.match(html, /\$\{gsActListHtml\(d, f\)\}/);
});

test("RULE F18 a flute with no rows is left out of GoSurila graphs, and the page says why once", () => {
  assert.match(html, /\.filter\(\(s, i, all\) => s\.data\.some\(v => v\) \|\| \(i === 0 && !all\.some\(x => x\.data\.some\(v => v\)\)\)\)/);
  const { gsFluteEmpty } = new Function(`${fnSrc("    const gsFluteEmpty", "    function gsNoDataNote")}; return { gsFluteEmpty };`)();
  assert.equal(gsFluteEmpty({ counts: { paid: 0 } }), "nobody");
  assert.equal(gsFluteEmpty({ counts: { paid: 5, activated: 0 }, analytics: { videos: { views: 0 }, evaluations: { recordings: 0 } } }), "nodata");
  assert.equal(gsFluteEmpty({ counts: { paid: 5, activated: 2 } }), "");
});

test("RULE F27 a list that loads shows grey rows, 'Taking longer than usual · Retry' after 10 s, Retry on failure", () => {
  assert.match(html, /const LOAD_SLOW_MS = 10000/);
  assert.match(html, /Taking longer than usual to load/);
  assert.match(html, /loadRowsHtml\(`masterclass:\$\{keys\.join\(","\)\}`, r, "the people"\)/);
  assert.ok(!html.includes(': "Loading the people…"}'));
  assert.match(html, /store\.started\.set\(key, Date\.now\(\)\);/);
});

test("RULE F13 Batch and Region kept after a reload; no redraw from loading data while that dropdown is open", () => {
  assert.match(html, /batchId: Number\(safeGet\("fg_batch"\)\) \|\| null,/);
  assert.match(html, /region: \["India", "Overseas"\]\.includes\(safeGet\("fg_region"\)\)/);
  assert.match(html, /changeRegion\(r\) \{ state\.region = r; safeSet\("fg_region", r\);/);
  assert.match(html, /const heldSelect = \(\) => \{ const a = document\.activeElement; return a && a\.tagName === "SELECT" && a\.closest\("\.page-controls"\)/);
});

test("RULE F33 no empty 'Coming soon' heading; Customers, Email (Kit), WhatsApp, Settings marked new", () => {
  assert.doesNotMatch(html, /<button class="nav-section-title soon-fold"/);
  for (const l of ["Customers", "Email \\(Kit\\)", "WhatsApp", "Settings"]) assert.match(html, new RegExp(`<span class="nav-label">${l}</span>\\$\\{NAV_NEW\\}`));
});
