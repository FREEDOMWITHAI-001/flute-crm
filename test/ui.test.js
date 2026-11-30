// Page-level checks on public/index.html (the single-file app): the script parses, and the 30 Nov review
// decisions stay in place. Small pure helpers are lifted out of the page and run on their own.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
const script = html.match(/<script>([\s\S]*)<\/script>\s*<\/body>/)[1];

/** Pull one top-level `function name(...) {...}` out of the page by brace matching. */
function lift(name) {
  const start = script.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} not found`);
  let depth = 0, i = script.indexOf("{", start);
  for (; i < script.length; i++) {
    if (script[i] === "{") depth++;
    else if (script[i] === "}" && --depth === 0) break;
  }
  return new Function(`${script.slice(start, i + 1)}; return ${name};`)();
}

test("ui: the page script parses", () => {
  assert.doesNotThrow(() => new Function(script));
});

test("ui: no light/dark toggle anywhere (light only)", () => {
  assert.doesNotMatch(script, /onclick="toggleTheme\(\)"/);
  assert.match(script, /theme: "light",/);
  assert.match(html, /color-scheme: light/);
});

test("ui: the header says Flute Gandharvas without 'Office'", () => {
  assert.doesNotMatch(script, /<span class="ab-sub">Office<\/span>/);
  assert.match(script, /<span class="ab-name">Flute Gandharvas<\/span>/);
});

test("ui: Hackathon menu has Combined, Straight Flute and Side Flute, then Customers", () => {
  for (const label of ["Combined", "Straight Flute", "Side Flute"]) assert.match(script, new RegExp(`label: "${label}"`));
  assert.match(script, /<span class="nav-label">Customers<\/span>/);
  // Learners is no longer a Hackathon tab
  assert.doesNotMatch(script, /\{ id: "learners", label: "Learners", go:/);
});

test("ui: Coming soon modules are plain, non-clickable items with a 'Coming soon' tag (no Customers among them)", () => {
  const block = script.slice(script.indexOf('<div class="nav-section-title">Coming soon</div>'), script.indexOf('<div class="rail-foot">'));
  assert.match(block, /<span class="nav-item soon-item" aria-disabled="true"/);
  assert.match(block, /<span class="soon-tag">Coming soon<\/span>/);
  assert.doesNotMatch(block, /onclick=/);
  assert.match(block, /g\.id !== "customers"/);
  assert.match(html, /\.soon-item \.nav-icon, \.soon-item \.nav-label \{ filter: blur/);
});

test("ui: Call list opens on 'All leads', and every list explains itself in bullets + 'What this tells you'", () => {
  assert.match(script, /listsTab: "all_leads",/);
  assert.match(script, /go: "openListTab\('all_leads'\)"/);
  assert.match(script, /<h4>How this list is built<\/h4>/);
  assert.match(script, /<h4>What this tells you<\/h4>/);
  const ids = ["all_leads", "missed_twice", "dropped_off", "diamond", "active_only", "late_joiners", "not_paid", "dnc"];
  for (const id of ids) {
    const at = script.indexOf(`id: "${id}", label:`);
    assert.ok(at > 0, id);
    const chunk = script.slice(at, at + 1600);
    assert.match(chunk, /how: \[/, `${id} has bullets`);
    assert.match(chunk, /why: "/, `${id} has "what this tells you"`);
  }
});

test("ui: All leads = Call list, then Dropped off, then Late joiners; each person once, first list wins", () => {
  const allLeadsOf = lift("allLeadsOf");
  const out = allLeadsOf({
    missedTwice: [{ id: 1, phase: "Phase 1" }, { id: 2, phase: "Phase 2" }],
    droppedOff: [{ id: 3, phase: "Phase 1" }, { id: 1, phase: "Phase 1" }],
    lateJoiners: [{ id: 4, phase: "Phase 1" }, { id: 3, phase: "Phase 1" }, { id: 1, phase: "Phase 2" }]
  });
  assert.deepEqual(out.map(r => [r.id, r.phase, r.leadGroup]), [
    [1, "Phase 1", "Call list"], [2, "Phase 2", "Call list"], [3, "Phase 1", "Dropped off"], [4, "Phase 1", "Late joiner"], [1, "Phase 2", "Late joiner"]
  ]);
  assert.deepEqual(allLeadsOf({}), []);
});

test("ui: the lead journey shows straight away (no 'View lead journey' step) with WhatsApp/Email locked as coming soon", () => {
  assert.doesNotMatch(script, /View lead journey<\/button>/);
  assert.match(script, /title="WhatsApp: coming soon"/);
  assert.match(script, /title="Email: coming soon"/);
  assert.match(script, /onclick="openCallDialog\(\$\{args\}\)">\$\{iconSvg\("phone", 13\)\} Log call/);
});

test("ui: the learner page drops the join/leave timelines, batch history and Zoom matching cards", () => {
  assert.doesNotMatch(script, /Session Join\/Leave Timelines/);
  assert.doesNotMatch(script, /<h3 class="card-title">Batch History<\/h3>/);
  assert.doesNotMatch(script, /<h3 class="card-title">Zoom Matching Info<\/h3>/);
  assert.match(script, /Week-by-Week Attendance Grid \(Minutes\)/);
});

test("ui: lead journey and batch journey never share a cache key (learner 1 is not batch 1)", () => {
  assert.match(script, /const key = "leadjourney:" \+ id;/);
  assert.match(script, /const k = side \? `journey:\$\{id\}:side` : "journey:" \+ id;/);
});

test("ui: Retention shows Straight weeks 1–7 and Side weeks 1–14, with week detail on hover", () => {
  assert.match(script, /const n = side \? 14 : 7;/);
  assert.match(script, /retention-detail\?flute=\$\{fl\}/);
  assert.match(script, /journey\$\{side \? "\?flute=side" : ""\}/); // Side Flute = this batch's Phase 2 people
  for (const row of ["Came", "New this week", "Came back", "Unique so far", "Came every week so far"]) assert.match(script, new RegExp(`row\\("${row}"`));
  assert.match(script, /Came to all of/);
});

test("ui: chat formatting escapes HTML and only links to app pages", () => {
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const chatFormat = new Function("esc", `${script.slice(script.indexOf("function chatFormat("), script.indexOf("function renderChat("))}; return chatFormat;`)(esc);
  const out = chatFormat("**5 people** came\n- W1: 4\n- W2: 5\n<img src=x onerror=alert(1)> see #/journey");
  assert.match(out, /<b>5 people<\/b>/);
  assert.match(out, /<ul><li>W1: 4<\/li><li>W2: 5<\/li><\/ul>/);
  assert.doesNotMatch(out, /<img/);
  assert.match(out, /<a href="#\/journey">#\/journey<\/a>/);
  assert.doesNotMatch(chatFormat("javascript:alert(1)"), /<a /);
});

test("ui: the chat is hidden on sign-in, while a dialog is open, and while the phone menu is open", () => {
  assert.match(script, /const show = !state\.authRequired && !!state\.user;/);
  assert.match(html, /body:has\(dialog\[open\]\) #chat-root, body:has\(\.sidebar\.mobile-open\) #chat-root \{ display: none; \}/);
});

test("ui: a sync refreshes the new data too (retention detail, lead journeys, customers)", () => {
  const keys = script.match(/const ALL_DATA_KEYS = \[([^\]]*)\]/)[1];
  for (const k of ["journeydet", "leadjourney", "customers"]) assert.match(keys, new RegExp(`"${k}"`));
});

test("ui: opening a learner keeps the Hackathon flute; Customers parks it and gives it back", () => {
  assert.match(script, /if \(screen === "learners" && state\.phase !== "All"\) \{ state\.parkedPhase = state\.phase; state\.phase = "All"; \}/);
  assert.match(script, /else if \(screen !== "learners" && screen !== "learner" && state\.parkedPhase\) \{ state\.phase = state\.parkedPhase; state\.parkedPhase = null; \}/);
});
