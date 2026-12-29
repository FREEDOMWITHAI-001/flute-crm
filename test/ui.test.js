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

test("ui: Hackathon menu has Both flutes, Straight Flute and Side Flute, then Customers", () => {
  for (const label of ["Both flutes", "Straight Flute", "Side Flute"]) assert.match(script, new RegExp(`label: "${label}"`));
  assert.match(script, /<span class="nav-label">Customers<\/span>/);
  // Learners is no longer a Hackathon tab
  assert.doesNotMatch(script, /\{ id: "learners", label: "Learners", go:/);
});

test("ui: Coming soon modules are plain, non-clickable items with a 'Coming soon' tag (no Customers among them)", () => {
  // review 21 Dec (pointer 7): one folded "Coming soon" heading; the items under it are plain, with no pill each
  const block = script.slice(script.indexOf('<button class="nav-section-title soon-fold"'), script.indexOf('<div class="rail-foot">'));
  assert.match(block, /<span class="nav-item soon-item" aria-disabled="true"/);
  assert.doesNotMatch(block, /class="soon-tag"/);
  assert.doesNotMatch(block.slice(block.indexOf("</button>")), /onclick=/, "only the heading folds; the items do nothing");
  // Sai 29 Dec: one menu; office groups that a page already covers (Customers, Shop, Money, Support, Marketing) are not repeated
  assert.match(script, /OFFICE_GROUPS\.filter\(g => !\["customers", "shop", "money", "support", "marketing"\]\.includes\(g\.id\)\)/);
  assert.match(html, /\.soon-item \.nav-icon, \.soon-item \.nav-label \{ filter: blur/);
});

test("ui: Call list opens on the first list with people, and every list explains itself in bullets + 'What this tells you'", () => {
  assert.match(script, /listsTab: "just_slipped",/);
  assert.match(script, /go: "openListTab\(null\)"/);
  assert.match(script, /if \(!state\.listsTabChosen\) \{/);
  assert.match(script, /<h4>How this list is built<\/h4>/);
  assert.match(script, /<h4>What this tells you<\/h4>/);
  assert.doesNotMatch(script, /id: "all_leads"/, "the All leads pile is gone (review 1 Dec)");
  // The 7 call lists come from CALL_LIST_META, each with bullets, when to call and what to find out
  for (const key of ["just_slipped", "slipping", "dropped_class", "early_drop", "never_started", "paid_after_start", "steady"]) {
    const at = script.indexOf(`{ key: "${key}", n:`);
    assert.ok(at > 0, key);
    const chunk = script.slice(at, at + 900);
    assert.match(chunk, /how: \[/, `${key} has bullets`);
    assert.match(chunk, /when: "/, `${key} says when to call`);
    assert.match(chunk, /ask: "/, `${key} says what to find out`);
  }
  const ids = ["diamond", "active_only", "not_paid", "dnc"];
  for (const id of ids) {
    const at = script.indexOf(`id: "${id}", label:`);
    assert.ok(at > 0, id);
    const chunk = script.slice(at, at + 1600);
    assert.match(chunk, /how: \[/, `${id} has bullets`);
    assert.match(chunk, /why: "/, `${id} has "what this tells you"`);
  }
});

test("ui: Today's calls = call lists 1–5 in order (the headline, badge and tab count); lists 6–7 are not in it", () => {
  const src = `const TODAY_CALL_KEYS = ["just_slipped", "slipping", "dropped_class", "early_drop", "never_started"];
    ${script.slice(script.indexOf("function callListRows("), script.indexOf("function callListMeta("))}
    return todayCallsOf;`;
  const todayCallsOf = new Function(src)();
  const out = todayCallsOf({ callLists: {
    slipping: [{ id: 2, phase: "Phase 1" }], just_slipped: [{ id: 1, phase: "Phase 2" }],
    never_started: [{ id: 5, phase: "Phase 1" }], paid_after_start: [{ id: 6, phase: "Phase 1" }], steady: [{ id: 7, phase: "Phase 1" }]
  } });
  assert.deepEqual(out.map(r => [r.id, r.leadGroup]), [[1, "just_slipped"], [2, "slipping"], [5, "never_started"]]);
  assert.deepEqual(todayCallsOf({}), []);
  // The menu badge and the Overview headline count the same thing; the Call list tab has no count (Sai: no counts on tabs, 21 Dec)
  assert.doesNotMatch(script, /<span class="hub-n">\$\{fmtNum\(toCall\)\}/);
  assert.match(script, /const toCallMenu = lsCache \? todayCallsOf\(lsCache\)/);
  assert.match(script, /const toCallN = TODAY_CALL_KEYS\.reduce/);
});

test("ui: the lead journey shows straight away (no 'View lead journey' step); WhatsApp sends to this one person (11 Dec), Email still coming soon", () => {
  assert.doesNotMatch(script, /View lead journey<\/button>/);
  assert.match(script, /onclick="openLearnerWhatsApp\(\$\{id\}, /);
  assert.doesNotMatch(script, /title="WhatsApp: coming soon"/);
  assert.match(script, /title="Email: coming soon"/);
  assert.match(script, /onclick="openCallDialog\(\$\{args\}\)">\$\{iconSvg\("phone", 13\)\} Log call/);
});

test("ui: the learner page drops the join/leave timelines, batch history and Zoom matching cards", () => {
  assert.doesNotMatch(script, /Session Join\/Leave Timelines/);
  assert.doesNotMatch(script, /<h3 class="card-title">Batch History<\/h3>/);
  assert.doesNotMatch(script, /<h3 class="card-title">Zoom Matching Info<\/h3>/);
  assert.match(script, /Week by week \(minutes\)/);
});

test("ui: lead journey and batch journey never share a cache key (learner 1 is not batch 1)", () => {
  assert.match(script, /const key = "leadjourney:" \+ id;/);
  assert.match(script, /const k = `journey:\$\{id\}:\$\{side \? "side" : "straight"\}:\$\{state\.region\}`;/);
});

test("ui: Retention shows Straight weeks 1–7 and Side weeks 1–14, with week detail on hover", () => {
  assert.match(script, /const n = side \? 14 : 7;/);
  assert.match(script, /retention-detail\?flute=\$\{fl\}/);
  assert.match(script, /journey\?region=\$\{reg\}\$\{side \? "&flute=side" : ""\}/); // Side Flute = this batch's Phase 2 people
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

test("ui: 'Start calling' shows no number", () => {
  assert.match(script, /\$\{iconSvg\("phone", 15\)\} Start calling<\/button>/);
  assert.doesNotMatch(script, /Start calling <span class="lw-next-n">/);
});

test("ui: 'How this list works' is folded until asked for", () => {
  assert.match(script, /listHelpOpen: false,/);
  assert.match(script, /<div class="lw-explain" \$\{state\.listHelpOpen \? "" : "hidden"\}>/);
  assert.match(script, /toggleListHelp\(\) \{/);
});

test("ui: the Hackathon menu group opens and closes, and remembers it", () => {
  assert.match(script, /<button class="nav-fold" onclick="toggleHackMenu\(\)"/);
  assert.match(script, /<div class="flute-kids \$\{state\.hackMenuOpen \? "" : "closed"\}"/);
  assert.match(script, /safeSet\("fg_hack_menu"/);
});

test("ui: Retention shows a plain summary and folds the week table behind a toggle", () => {
  assert.match(script, /\$\{retSummaryHtml\(weeks, side, paidN\)\}/);
  assert.match(script, /\$\{state\.retDetailOpen\[p\.fl\] \? "Hide week details" : "Show week details"\}/);
  assert.match(script, /\$\{state\.retDetailOpen\[p\.fl\] \? `\s*<div class="table-wrap ret-wrap">/);
});

test("ui: the summary line reads plainly from the week numbers", () => {
  const fmtNum = n => Number(n).toLocaleString("en-US");
  const retSummaryHtml = new Function("fmtNum", `${script.slice(script.indexOf("function retSummaryHtml("), script.indexOf("function retentionSection("))}; return retSummaryHtml;`)(fmtNum);
  const weeks = [
    { week: 1, held: true, attended: 970, newThisWeek: 970, cumulativeUnique: 970, allSoFar: 970 },
    { week: 2, held: true, attended: 768, newThisWeek: 142, cumulativeUnique: 1112, allSoFar: 626 },
    { week: 3, held: false }
  ];
  const html = retSummaryHtml(weeks, false);
  assert.match(html, /Week 1: <b>970<\/b> came\. Latest week \(W2\): <b>768<\/b> came, 142 new this week\./);
  // Review 2 Dec: with the paid count, each line says what % of the paid learners came
  assert.match(retSummaryHtml(weeks, false, 1000), /Week 1: <b>970<\/b> came \(97% of 1,000 paid\)\. Latest week \(W2\): <b>768<\/b> came \(77% of 1,000 paid\), 142 new this week\./);
  // Audit 7 Dec: "came at least once / never missed a week" says nothing before week 3, so it is hidden until then
  assert.doesNotMatch(html, /never missed a week/);
  const w3 = [...weeks.slice(0, 2), { week: 3, held: true, attended: 700, newThisWeek: 40, cumulativeUnique: 1152, allSoFar: 560 }];
  assert.match(retSummaryHtml(w3, false), /<b>1,152<\/b> different people came at least once · <b>560<\/b> never missed a week\./);
  assert.equal(retSummaryHtml([{ week: 1, held: false }], false), "");
});

test("ui (review 2 Dec): every Retention number opens a people list with exactly that many people", async () => {
  const { weekStats, combos, STRAIGHT_IDXS, SIDE_IDXS } = await import("../server/overlap.js");
  const retPeopleOf = lift("retPeopleOf");
  // A random group: 300 people over 14 weeks, weeks 1–10 held, with Sun/Tue/Thu letters
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const learners = Array.from({ length: 300 }, (_, id) => ({
    id, status: "active",
    weeks: Array.from({ length: 14 }, (_, i) => {
      if (i >= 10) return { label: i + 1, status: "upcoming", d: "" };
      const d = (rnd() < 0.5 ? "S" : "") + (rnd() < 0.25 ? "T" : "") + (rnd() < 0.2 ? "H" : "");
      return { label: i + 1, status: d ? "attended" : rnd() < 0.3 ? "partial" : "missed", d };
    })
  }));
  for (const idxs of [STRAIGHT_IDXS, [...STRAIGHT_IDXS, ...SIDE_IDXS]]) {
    const stats = weekStats(learners, idxs);
    const weeks = stats.map(w => ({ ...w, week: w.idx + 1, combos: w.held ? combos(learners, idxs, w.idx) : {} }));
    for (const w of weeks) {
      if (!w.held) continue;
      for (const kind of ["attended", "newThisWeek", "returning", "cumulativeUnique", "allSoFar", "sun", "tue", "thu"]) {
        assert.equal(retPeopleOf({ kind, i: w.idx }, weeks, learners).length, w[kind], `W${w.week} ${kind}`);
      }
      for (const [combo, n] of Object.entries(w.combos)) {
        assert.equal(retPeopleOf({ kind: "combo", i: w.idx, combo }, weeks, learners).length, n, `W${w.week} ${combo}`);
      }
    }
  }
  // The week combiner: all = came every picked week, any = came at least one
  const weeks = weekStats(learners, STRAIGHT_IDXS).map(w => ({ ...w, week: w.idx + 1 }));
  const all = retPeopleOf({ kind: "all", i: 2, weeks: [0, 2] }, weeks, learners);
  assert.ok(all.every(l => l.weeks[0].status === "attended" && l.weeks[2].status === "attended"));
  assert.equal(all.length, learners.filter(l => l.weeks[0].status === "attended" && l.weeks[2].status === "attended").length);
  assert.equal(retPeopleOf({ kind: "any", i: 2, weeks: [0, 2] }, weeks, learners).length, learners.filter(l => l.weeks[0].status === "attended" || l.weeks[2].status === "attended").length);
});

test("ui (review 2 Dec): Retention bars are % of paid, numbers are clickable, weeks can be combined", () => {
  assert.match(script, /const paidN = f\.learners; \/\/ review 2 Dec: the paid group is 100%/);
  assert.match(script, /onclick="retPick\('\$\{fl\}','attended',\$\{i\}\)"/);
  assert.match(script, /\+\$\{fmtNum\(w\.newThisWeek\)\} new/);
  assert.match(script, /\$\{retCombineHtml\(fl, weeks, n\)\}/);
  assert.match(script, /Came this week and the week before/);
  for (const r of ['row("· on Sunday", "sun"', 'row("· on Tuesday", "tue"', 'row("· on Thursday", "thu"']) assert.ok(script.includes(r), r);
});

test("ui (2 Dec): a Retention number opens its people on their own page, and Back returns", () => {
  const src = script.slice(script.indexOf("const RET_KINDS = {"), script.indexOf("/** The number the page showed for this pick"));
  const { retPickParam, retPickFromParam } = new Function(`${src}; return { retPickParam, retPickFromParam };`)();
  for (const pick of [
    { fl: "straight", kind: "attended", i: 2, combo: "", weeks: null },
    { fl: "side", kind: "combo", i: 9, combo: "W1+W3+W10", weeks: null },
    { fl: "straight", kind: "any", i: 4, combo: "", weeks: [0, 2, 4] }
  ]) {
    const hash = "#/journey/" + encodeURIComponent(retPickParam(pick));
    assert.deepEqual(retPickFromParam(decodeURIComponent(hash.split("/")[2])), pick);
  }
  for (const bad of [null, "", "p", "p:other:attended:1::", "p:straight:nope:1::", "p:straight:attended:x::"]) assert.equal(retPickFromParam(bad), null, String(bad));
  assert.match(script, /navigate\("#\/journey\/" \+ encodeURIComponent\(retPickParam\(/);
  assert.match(script, /if \(pick\) \{ el\.innerHTML = retentionSection\(parts\[0\], boot, false, true\); return; \}/);
  assert.match(script, /← Back to Retention/);
  assert.ok(!script.includes("if (pick) html += retPeopleHtml("), "the list no longer opens under the graph");
});

test("ui (2 Dec): the week box on the Retention graph waits 1 second before closing", () => {
  assert.match(html, /\.jr-pop \{ visibility: hidden; opacity: 0; transition: opacity \.15s ease 1s, visibility 0s linear 1\.15s;/);
  assert.match(html, /\.jr-bars:has\(\.jr-barw:hover\) \.jr-barw:not\(:hover\) \.jr-pop \{ visibility: hidden;/);
});

test("ui (review 2 Dec): Overview graph is % of paid; call lists start with Priority calls", () => {
  assert.match(script, /Who came each week \(% of paid learners\)/);
  assert.match(script, /line\("Straight Flute \(% of paid, any session\)", agg\.p1, "weeklyAnyAttended"/);
  assert.match(script, /const PRIORITY_CALL_KEYS = \["just_slipped", "slipping", "never_started", "came_before", "dropped_class"\];/);
  assert.match(script, /\{ label: "Priority calls: call first", ids: PRIORITY_CALL_KEYS \}/);
});

test("ui (review 2 Dec): Review shows similar-email links with an undo", () => {
  assert.match(script, /html \+= fuzzyLinksHtml\(res\.data\.fuzzyLinks \|\| \[\]\);/);
  assert.match(script, /action: "no_fuzzy"/);
});

test("ui: the learner page shows the minutes grid first, then the lead journey", () => {
  const prof = script.slice(script.indexOf("function renderLearnerProfile("), script.indexOf("SCREEN: LISTS"));
  const grid = prof.indexOf("Week by week (minutes)");
  const journey = prof.indexOf('<h3 class="card-title">Lead journey</h3>');
  assert.ok(grid > 0 && journey > 0 && grid < journey, "grid comes before the journey");
});

test("ui: Customers has filters for status, region, in this batch, flute, new/repeat, calls, paid dates and sort (one question each)", () => {
  const block = script.slice(script.indexOf("function renderAllCustomers("), script.indexOf("function renderLearners("));
  for (const f of ['sel("status"', 'sel("region"', "setCustInBatch(this.value)", "setCustFlute(this.value)", 'sel("type"', 'sel("called"', 'aria-label="Sort"', "setCust('paidFrom'", "setCust('paidTo'"]) assert.ok(block.includes(f), f);
  assert.match(block, /toggleCustFilters\(\)/, "phones fold the filters behind one button");
  assert.match(block, /class="cust-cards"/, "phones get cards, not a wide table");
  assert.match(block, /Clear all/, "review 21 Dec: chips for what is on, Clear all");
});

test("ui: the first screen doesn't wait for the heavy numbers (alerts and unmatched load after)", () => {
  assert.match(script, /need\("bootextra", \(\) => getJSON\("\/api\/bootstrap\/extra"\)\)/);
});

test("ui: Side Flute lists people it couldn't match, says they aren't counted, and hides the list until asked", () => {
  const sideUnmatchedHtml = lift("sideUnmatchedHtml");
  Object.assign(globalThis, {
    state: { sideUnmatchedOpen: false }, isAdmin: () => true, whoHref: (x, id) => `#/learner/${id}`,
    esc: s => String(s ?? "").replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`),
    fmtNum: n => Number(n).toLocaleString("en-IN"), fmtDate: d => d
  });
  const j = { checkedAgainst: "23 Aug 2026 batch", unmatched: [
    { id: 8, name: "New Neha", paymentDate: "2026-10-10", sideMinutes: 180, straightMinutes: 0 },
    { id: 9, name: "Reg Ravi", paymentDate: "2026-05-01", sideMinutes: 0, straightMinutes: 0 }] };
  const closed = sideUnmatchedHtml(j);
  assert.match(closed, /Not matched to a batch · 2/);
  assert.match(closed, /1 came to Side Flute sessions and 1 only registered/);
  assert.match(closed, /the 23 Aug 2026 batch Straight Flute group/);
  assert.match(closed, /not counted/);
  assert.doesNotMatch(closed, /New Neha/);
  globalThis.state.sideUnmatchedOpen = true;
  assert.match(sideUnmatchedHtml(j), /New Neha[\s\S]*180/);
  assert.match(sideUnmatchedHtml({ checkedAgainst: null, unmatched: [] }), /batch before this one isn't in the CRM/);
  assert.equal(sideUnmatchedHtml({ unmatched: [] }), ""); // not checked: say nothing
  delete globalThis.state;
});

test("ui (2 Dec, Kundan's chatbot pack): mascot bubble, fold-away tab, right panel, thinking image, how-I-worked-it-out", () => {
  for (const f of ["avatar-56.png", "avatar-112.png", "idle.jpg", "thinking.jpg"]) assert.ok(fs.existsSync(path.join(ROOT, "public", "mascot", f)), f);
  assert.match(html, /\.chat-fab \{ position: fixed; right: 24px; bottom: 24px;[^}]*width: 56px; height: 56px;/);
  assert.match(html, /\.chat-card \{ position: fixed; top: 0; right: 0; bottom: 0; z-index: 70; width: 400px;/);
  assert.match(html, /@media \(prefers-reduced-motion: reduce\) \{ \.chat-msg\.typing i \{ animation: none;/);
  assert.match(script, /localStorage\.setItem\("fg_chat_min"/); // the folded tab is remembered
  assert.match(script, /<h3>Ask me anything about FG<\/h3>/);
  assert.match(script, /src="\$\{MASCOT\.think\}"/);
  assert.match(script, /<summary>How I worked this out<\/summary>/);
  // It never opens by itself: only a click on the bubble, the tab or the bottom-bar "Ask" opens it
  assert.equal((script.match(/chatToggle\(true\)/g) || []).length, 1);
});

test("ui (2 Dec): Overview 'New and returning' = the Retention page's numbers, one flute at a time, bars open the people", () => {
  assert.ok(!script.includes("New vs Returning Attendees per Week"), "old Sunday-only chart is gone");
  assert.match(script, /New and returning learners each week · /);
  assert.match(script, /need\(`journeydet:\$\{state\.batchId\}:\$\{fl\}`, \(\) => getJSON\(`\/api\/batches\/\$\{state\.batchId\}\/retention-detail\?flute=\$\{fl\}`\)\)/);
  assert.match(script, /const idxs = fl === "side" \? \[7, 8, 9, 10, 11, 12, 13\] : \[0, 1, 2, 3, 4, 5, 6\];/);
  assert.match(script, /\{ label: "Came back", kind: "returning", data: idxs\.map\(i => val\(i, "returning"\)\)/);
  assert.match(script, /\{ label: "New this week", kind: "newThisWeek", data: idxs\.map\(i => val\(i, "newThisWeek"\)\)/);
  assert.match(script, /window\.retPick\(fl, state\.charts\.newRet\.data\.datasets\[d\.datasetIndex\]\.kind, idxs\[d\.index\]\)/);
});

test("ui: WhatsApp can be checked from the Dashboard (Sai, 11 Dec): a Today tile with scheduled and sent, opening the status list", () => {
  assert.match(script, /"WhatsApp scheduled", w \? `\$\{fmtNum\(w\.sentThisSunday\)\} sent for Sunday/);
  assert.match(script, /"openWhatsAppStatus\(\)"\);/);
  assert.match(script, /async openWhatsAppStatus\(\)/);
  assert.match(html, /\.td-ts:has\(> :nth-child\(4\)\) \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); \}/, "4 tiles = 2 by 2 on a phone");
});

test("ui: one menu (Sai 29 Dec): no CEO / Ready now headings, Masterclass once with one tab row for Harsh's view and the team's", () => {
  const side = script.slice(script.indexOf('<aside class="sidebar'), script.indexOf('<div class="rail-foot">'));
  assert.doesNotMatch(side, /nav-section-title">(CEO|Ready now)</);
  assert.equal((side.match(/<span class="nav-label">Masterclass<\/span>/g) || []).length, 1);
  assert.doesNotMatch(side, /href="#\/masterclass" class="nav-item/);
  assert.match(script, /function mcAllTabs\(cur, allowed\)/);
  // Harsh's sections, in his order (29 Dec)
  const order = ["Executive", "Growth tools", "Operations", "Configuration"].map(t => side.indexOf(`nav-section-title">${t}<`));
  assert.ok(order.every((x, i) => x > 0 && (i === 0 || x > order[i - 1])), "Executive, Growth tools, Operations, Configuration");
  assert.match(script, /mcAllTabs\("t:" \+ st\.tab, allowedScreens\(\)\)/);
  assert.match(script, /mcAllTabs\("c:" \+ tab, allowedScreens\(\)\)/);
});
