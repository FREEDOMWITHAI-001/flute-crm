# Send email from the CRM through Kit — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Admins and callers can send an email to one person, a ticked bunch, or a whole filtered list from any CRM people list; Kit delivers it.

**Architecture:** A new `server/kitSend.js` does all Kit writes (add missing subscribers, make a per-send tag, tag the people, create the broadcast for that tag) as a background job logged in `crm_email_sends`. Express routes in `server/index.js` resolve recipients (learner ids for callers, emails for admins), enforce test mode, and expose progress/history. One front-end panel (`openEmailSend`) is opened from every list, the person page and a new Kit "Send" tab.

**Tech Stack:** Node/Express, PGlite/Postgres (`server/db.js` MIGRATIONS), Kit API v4 (`https://api.kit.com/v4`, header `X-Kit-Api-Key`), single-page `public/index.html`, `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-21-crm-email-send-design.md`

## Global Constraints

- Laptop only; never push or deploy (Sai: "build it in local").
- Test mode by default: a real send to a list needs `KIT_SEND_LIVE=1` in the server env; without it only "Send a test to me" works.
- Roles: `Admin` everywhere; `Team member` (callers) only by learner ids (the call list); `Viewer` never.
- Unsubscribed / bounced Kit people are never re-added or re-subscribed (`POST /v4/subscribers` only for emails not in `kit_people`).
- Kit allows 120 requests a minute: every write goes through `kitFetch` (550 ms gap).
- Plain words on screen; `{name}` → Kit `{{ subscriber.first_name | default: "there" }}`.

## Review Focus

- Empty recipients (all ticks cleared, or every person has no email) → the Send button is disabled and the server answers 400 "No one with an email".
- The same email twice in a list (two learners, one email) → tagged once, counted once.
- A list with unsubscribed people → they are counted as "Kit won't send to them", never re-subscribed.
- Kit fails halfway (HTTP 500 after 300 taggings) → the send is marked `failed` with the error and how many were tagged; no broadcast is created.
- A caller posts `people` (emails) instead of `learnerIds` → 403.

---

### Task 1: Table + Kit write core (`server/kitSend.js`) with a fake Kit

**Files:**
- Modify: `server/db.js` (append a MIGRATIONS entry)
- Modify: `server/kit.js` (export `kitFetch` for writes)
- Create: `server/kitSend.js`
- Test: `test/kit-send.test.js`

**Interfaces:**
- Produces: `sendLive(): boolean` · `bodyHtml(text: string): string` · `resolveRecipients({ learnerIds?: number[], people?: {email,name}[] }): Promise<{ list: {email,name,kitId,state}[], inKit, notInKit, cantSend }>` · `startSend({ by, label, subject, html, recipients, test }): Promise<{ id }>` (runs in background) · `getSend(id)` · `listSends(limit)`.

- [ ] **Step 1: Migration** — append to `MIGRATIONS` in `server/db.js`:

```js
  // Sai 21 Dec: emails sent from the CRM through Kit - who, when, which list, how far it got, Kit's ids
  `CREATE TABLE IF NOT EXISTS crm_email_sends (
     id SERIAL PRIMARY KEY,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     by_email TEXT, by_name TEXT, label TEXT, subject TEXT, html TEXT,
     test BOOLEAN NOT NULL DEFAULT true,
     total INTEGER NOT NULL DEFAULT 0, added INTEGER NOT NULL DEFAULT 0, tagged INTEGER NOT NULL DEFAULT 0,
     tag_id BIGINT, broadcast_id BIGINT, status TEXT NOT NULL DEFAULT 'queued', error TEXT, done_at TIMESTAMPTZ
   );
   ALTER TABLE crm_email_sends ENABLE ROW LEVEL SECURITY`
```

- [ ] **Step 2: Export `kitFetch`** — in `server/kit.js` change `async function kitFetch(` to `export async function kitFetch(`.

- [ ] **Step 3: Failing tests** — `test/kit-send.test.js`:

```js
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { initDb, q } from "../server/db.js";
import { bodyHtml, resolveRecipients, startSend, getSend, _test } from "../server/kitSend.js";

before(async () => {
  await initDb();
  await q(`DELETE FROM kit_people`);
  await q(`INSERT INTO kit_people (id, email, first_name, state) VALUES (1, 'a@x.com', 'A', 'active'), (2, 'u@x.com', 'U', 'cancelled')`);
});

test("text becomes paragraphs; {name} becomes Kit's first-name field; HTML is escaped", () => {
  assert.equal(bodyHtml("Hi {name},\n\nSee <you>"), '<p>Hi {{ subscriber.first_name | default: "there" }},</p><p>See &lt;you&gt;</p>');
});

test("recipients: one row per email, in Kit / not in Kit / unsubscribed counted", async () => {
  const r = await resolveRecipients({ people: [{ email: "A@x.com", name: "A" }, { email: "a@x.com", name: "A" }, { email: "n@x.com", name: "N" }, { email: "u@x.com", name: "U" }, { email: "", name: "No" }] });
  assert.equal(r.list.length, 3, "a@x.com once, no-email row dropped");
  assert.deepEqual([r.inKit, r.notInKit, r.cantSend], [1, 1, 1]);
});

test("a send: adds the missing person, makes a tag, tags each person once, creates the broadcast for that tag", async () => {
  const calls = [];
  _test.setFetch(async (path, opts = {}) => {
    calls.push([opts.method || "GET", path, opts.body]);
    if (path === "/v4/subscribers") return { subscriber: { id: 99 } };
    if (path === "/v4/tags") return { tag: { id: 555 } };
    if (path.startsWith("/v4/tags/555/subscribers")) return { subscriber: {} };
    if (path === "/v4/broadcasts") return { broadcast: { id: 777 } };
    throw new Error("unexpected " + path);
  });
  const rec = await resolveRecipients({ people: [{ email: "a@x.com", name: "A" }, { email: "n@x.com", name: "N" }, { email: "u@x.com", name: "U" }] });
  const { id } = await startSend({ by: { email: "sai@x.com", name: "Sai" }, label: "Missed 20 Dec", subject: "Hi", html: "<p>x</p>", recipients: rec, test: false, wait: true });
  const s = await getSend(id);
  assert.equal(s.status, "sent"); assert.equal(s.broadcast_id, 777); assert.equal(Number(s.tagged), 2, "the unsubscribed person is not tagged");
  assert.equal(calls.filter(c => c[1] === "/v4/subscribers").length, 1, "only the person not in Kit is added");
  const b = calls.find(c => c[1] === "/v4/broadcasts")[2];
  assert.deepEqual(b.subscriber_filter, [{ all: [{ type: "tag", ids: [555] }] }]);
  assert.ok(b.send_at && b.public === false);
});

test("Kit fails halfway: the send is 'failed' with the error and no broadcast is made", async () => {
  let n = 0;
  _test.setFetch(async (path) => {
    if (path === "/v4/tags") return { tag: { id: 556 } };
    if (path.startsWith("/v4/tags/556/subscribers")) { if (++n > 1) throw new Error("Kit HTTP 500"); return {}; }
    if (path === "/v4/broadcasts") throw new Error("must not be called");
    return { subscriber: { id: 1 } };
  });
  const rec = await resolveRecipients({ people: [{ email: "a@x.com" }, { email: "b@x.com" }, { email: "c@x.com" }] });
  const { id } = await startSend({ by: { email: "sai@x.com" }, label: "t", subject: "s", html: "<p>x</p>", recipients: rec, test: false, wait: true });
  const s = await getSend(id);
  assert.equal(s.status, "failed"); assert.match(s.error, /500/); assert.equal(s.broadcast_id, null);
});
```

- [ ] **Step 4: Run** `node --test test/kit-send.test.js` → FAIL ("Cannot find module ../server/kitSend.js").

- [ ] **Step 5: Implement `server/kitSend.js`:**

```js
// Send email from the CRM through Kit (Sai 21 Dec: "send emails from our CRM, anywhere"). The CRM writes to Kit only
// here: it adds people who are not in Kit, makes a tag for this send, tags exactly these people and creates the email in
// Kit for that tag; Kit delivers it. Test mode (default): only a test to the sender, until KIT_SEND_LIVE=1.
import { q, q1 } from "./db.js";
import { kitFetch } from "./kit.js";
import { normEmail } from "./match.js";

export const sendLive = () => process.env.KIT_SEND_LIVE === "1";
let fetchKit = (path, opts) => kitFetch(path, opts);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const NAME = '{{ subscriber.first_name | default: "there" }}';

/** Plain text from the CRM box → the email's HTML: paragraphs, escaped, {name} → Kit's first name. */
export function bodyHtml(text) {
  return String(text || "").split(/\n\s*\n/).map(p => p.trim()).filter(Boolean)
    .map(p => `<p>${esc(p).replace(/\n/g, "<br>").replace(/\{name\}/g, NAME)}</p>`).join("");
}

/** Who gets it: one row per email; in Kit (active), not in Kit (will be added), unsubscribed / bounced (Kit won't send). */
export async function resolveRecipients({ learnerIds = [], people = [] } = {}) {
  const fromLearners = learnerIds.length ? await q(`SELECT name, email FROM learners WHERE id = ANY($1::int[])`, [learnerIds.map(Number)]) : [];
  const seen = new Map();
  for (const p of [...fromLearners, ...people]) { const e = normEmail(p.email); if (e && !seen.has(e)) seen.set(e, { email: e, name: String(p.name || "").trim() }); }
  const emails = [...seen.keys()];
  const kit = emails.length ? await q(`SELECT id, email, state FROM kit_people WHERE email = ANY($1::text[])`, [emails]) : [];
  const byEmail = new Map(kit.map(k => [k.email, k]));
  const list = emails.map(e => ({ ...seen.get(e), kitId: byEmail.get(e) ? Number(byEmail.get(e).id) : null, state: byEmail.get(e)?.state || null }));
  return { list, inKit: list.filter(x => x.state === "active").length, notInKit: list.filter(x => !x.state).length, cantSend: list.filter(x => x.state && x.state !== "active").length };
}

const firstName = n => String(n || "").trim().split(/\s+/)[0] || "";
async function run(id, { label, subject, html, recipients, by }) {
  const set = (cols, vals) => q(`UPDATE crm_email_sends SET ${cols} WHERE id = $1`, [id, ...vals]);
  try {
    await set("status = 'sending'", []);
    const go = recipients.list.filter(x => x.state !== "cancelled" && x.state !== "bounced" && x.state !== "complained");
    let added = 0;
    for (const p of go.filter(x => !x.kitId)) {
      const r = await fetchKit("/v4/subscribers", { method: "POST", body: { email_address: p.email, first_name: firstName(p.name) } });
      p.kitId = r?.subscriber?.id || null; added++;
      await set("added = $2", [added]);
    }
    const stamp = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });
    const tag = (await fetchKit("/v4/tags", { method: "POST", body: { name: `CRM · ${label} · ${stamp} · ${by.name || by.email}`.slice(0, 250) } })).tag;
    await set("tag_id = $2", [tag.id]);
    let tagged = 0;
    for (const p of go) {
      await fetchKit(`/v4/tags/${tag.id}/subscribers`, { method: "POST", body: { email_address: p.email } });
      tagged++;
      if (tagged % 25 === 0 || tagged === go.length) await set("tagged = $2", [tagged]);
    }
    const b = (await fetchKit("/v4/broadcasts", { method: "POST", body: {
      subject, content: html, description: `Sent from the CRM by ${by.name || by.email}: ${label}`, public: false,
      send_at: new Date().toISOString(), subscriber_filter: [{ all: [{ type: "tag", ids: [tag.id] }] }]
    } })).broadcast;
    await set("broadcast_id = $2, status = 'sent', done_at = now()", [b.id]);
  } catch (e) {
    await set("status = 'failed', error = $2, done_at = now()", [String(e.message || e).slice(0, 500)]);
  }
}

/** Log the send and run it in the background (wait: true in tests). */
export async function startSend({ by, label, subject, html, recipients, test, wait = false }) {
  const row = await q1(`INSERT INTO crm_email_sends (by_email, by_name, label, subject, html, test, total) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [by.email, by.name || null, label, subject, html, !!test, recipients.list.length]);
  const p = run(row.id, { label, subject, html, recipients, by });
  if (wait) await p; else p.catch(() => {});
  return { id: row.id };
}
export const getSend = id => q1(`SELECT * FROM crm_email_sends WHERE id = $1`, [Number(id)]);
export const listSends = (limit = 50) => q(`SELECT id, created_at, by_name, by_email, label, subject, test, total, added, tagged, status, error, broadcast_id FROM crm_email_sends ORDER BY id DESC LIMIT $1`, [limit]);
export const _test = { setFetch: f => { fetchKit = f; } };
```

- [ ] **Step 6: Run** `node --test test/kit-send.test.js` → PASS (4 tests). Then `npm test` → all pass.

- [ ] **Step 7: Commit** — `git add server/db.js server/kit.js server/kitSend.js test/kit-send.test.js && git commit -m "Send email through Kit: core (table, recipients, tag + broadcast job) with a fake Kit"`

### Task 2: Routes (roles, test mode, templates, history)

**Files:** Modify `server/index.js` (next to the `/api/kit/...` routes) · Test `test/kit-send.test.js`

**Interfaces:**
- Consumes: Task 1 exports; `kit.kitEmails`, `kitFetch`.
- Produces: `POST /api/email/recipients` `{learnerIds?|people?}` → `{inKit, notInKit, cantSend, total}`; `POST /api/email/send` `{learnerIds?|people?, label, subject, text?|html?, test}` → `{id, test}`; `GET /api/email/sends` → `{sends, live}`; `GET /api/email/sends/:id`; `GET /api/email/templates` → `{emails:[{id,subject,sendAt}]}`; `GET /api/email/templates/:id` → `{subject, html}` (Kit's raw content, Liquid kept).

- [ ] **Step 1: Failing route-rule test** (source check, like other rule tests) appended to `test/kit-send.test.js`:

```js
test("RULE routes: callers send only by learner ids; a list send needs KIT_SEND_LIVE=1, a test goes only to the sender", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../server/index.js", import.meta.url), "utf8");
  assert.ok(src.includes('const SENDERS = requireRole("Admin", "Team member");'));
  assert.ok(src.includes('if (req.user.role !== "Admin" && (b.people || []).length) throw bad("Callers can send to their call lists only", 403);'));
  assert.ok(src.includes('const recipients = test ? await kitSend.resolveRecipients({ people: [{ email: req.user.email, name: req.user.name }] })'));
  assert.ok(src.includes('if (!test && !kitSend.sendLive()) throw bad("Live sending is off (test mode). Send a test to yourself, or ask to switch it on.", 409);'));
});
```

- [ ] **Step 2: Run** → FAIL.

- [ ] **Step 3: Implement** in `server/index.js` (add `import * as kitSend from "./kitSend.js";` with the other imports):

```js
  // Send email from the CRM through Kit (Sai 21 Dec). Admins: any list; callers ("Team member"): call-list learners only.
  const SENDERS = requireRole("Admin", "Team member");
  const sendBody = (req) => {
    const b = req.body || {};
    if (req.user.role !== "Admin" && (b.people || []).length) throw bad("Callers can send to their call lists only", 403);
    return { learnerIds: (b.learnerIds || []).map(Number).filter(Number.isFinite).slice(0, 50000), people: (b.people || []).slice(0, 100000) };
  };
  app.post("/api/email/recipients", SENDERS, h(async (req, res) => {
    const r = await kitSend.resolveRecipients(sendBody(req));
    res.json({ total: r.list.length, inKit: r.inKit, notInKit: r.notInKit, cantSend: r.cantSend, live: kitSend.sendLive() });
  }));
  app.post("/api/email/send", SENDERS, h(async (req, res) => {
    if (!kit.kitConfigured()) throw bad("Kit is not connected", 400);
    const b = req.body || {}, test = b.test !== false;
    const subject = String(b.subject || "").trim().slice(0, 200), html = b.html ? String(b.html) : kitSend.bodyHtml(b.text);
    if (!subject || !html) throw bad("Add a subject and the email text", 400);
    if (!test && !kitSend.sendLive()) throw bad("Live sending is off (test mode). Send a test to yourself, or ask to switch it on.", 409);
    const recipients = test ? await kitSend.resolveRecipients({ people: [{ email: req.user.email, name: req.user.name }] }) : await kitSend.resolveRecipients(sendBody(req));
    if (!recipients.list.length) throw bad("No one with an email", 400);
    const label = (test ? "Test · " : "") + String(b.label || "List").slice(0, 80);
    res.json({ ...(await kitSend.startSend({ by: { email: req.user.email, name: req.user.name }, label, subject, html, recipients, test })), test });
  }));
  app.get("/api/email/sends", SENDERS, h(async (req, res) => { res.json({ sends: await kitSend.listSends(100), live: kitSend.sendLive() }); }));
  app.get("/api/email/sends/:id", SENDERS, h(async (req, res) => { const s = await kitSend.getSend(req.params.id); if (!s) throw bad("Not found", 404); res.json({ send: s }); }));
  app.get("/api/email/templates", ADMIN, h(async (req, res) => {
    res.json({ emails: (await kit.kitEmails({ all: false })).filter(e => e.status === "completed").slice(0, 200).map(e => ({ id: e.id, subject: e.subject, sendAt: e.sendAt })) });
  }));
  app.get("/api/email/templates/:id", ADMIN, h(async (req, res) => {
    const b = (await kit.kitFetch(`/v4/broadcasts/${Number(req.params.id)}`, { gap: 0 })).broadcast;
    if (!b) throw bad("Email not found in Kit", 404);
    res.json({ subject: b.subject || "", html: b.content || "" });
  }));
```

- [ ] **Step 4: Run** `npm test` → all pass. **Step 5: Commit** "Send email: routes (roles, test mode, history, templates)".

### Task 3: The send panel + Kit "Send" tab

**Files:** Modify `public/index.html` (component near `kitChatHtml`; `KIT_TABS`; CSS before `.k-of {`) · Test `test/business-rules.test.js`

**Interfaces:**
- Consumes: Task 2 routes.
- Produces: `window.openEmailSend({ label: string, learnerIds?: number[], people?: {email,name}[] })` — opens the panel; every list calls this.

- [ ] **Step 1: Failing rule test** in `test/business-rules.test.js`:

```js
test("RULE send email: one panel everywhere - write new or start from a Kit email, a test to me, then the list (Sai 21 Dec)", () => {
  assert.ok(html.includes("window.openEmailSend = (o) =>"));
  assert.ok(html.includes('["write", "Write new"], ["kit", "Start from a Kit email"]'));
  assert.ok(html.includes("Send a test to me") && html.includes("emSendList()"));
  assert.ok(html.includes('["send", "Send"]'), "Kit has a Send tab");
});
```

- [ ] **Step 2: Run** → FAIL.

- [ ] **Step 3: Implement** the panel: state `state.em = { open, label, learnerIds, people, mode: "write"|"kit", subject, text, html, tplId, counts, busy, sendId, msg }`; `openEmailSend` fetches `/api/email/recipients`; the panel renders as a right-side dialog (`.em-wrap` reusing the drawer look) with: To line (`N people · M not in Kit yet, they'll be added · K unsubscribed, Kit won't send`), mode switch `[["write", "Write new"], ["kit", "Start from a Kit email"]]`, subject input, text area (write) or a template `<select>` + sandboxed preview iframe + "Edit the email code" textarea (kit), buttons **Send a test to me** (`emSendTest()`) and **Send to N people** (`emSendList()`, `confirm()`-free: a second click on "Yes, send to N" inside the panel), live/test note from `live`, and progress polling `/api/email/sends/:id` every 3 s until `sent`/`failed`. Kit tab `["send", "Send"]`: a "Write to a Kit tag" form (tag `<select>` from the Kit summary's tags → people = that tag's emails via `/api/kit/check`-style lookup is out of scope; instead "Send to everyone with this tag" posts `people` from `/api/kit/chats?f=all&q=` is too large — so the tab shows **History** (`/api/email/sends`) and a **New email** button that opens the panel for the People filter currently picked in Kit People).

- [ ] **Step 4:** `npm test` → pass; check in the browser (test mode). **Step 5: Commit** "Send email: panel + Kit Send tab".

### Task 4: Ticks and Send email buttons on every list and the person page

**Files:** Modify `public/index.html` (Masterclass Lists table, Call list, Customers, GoSurila People to help, Kit People, person page) · Test `test/business-rules.test.js`

- [ ] **Step 1: Failing rule test:**

```js
test("RULE send email from every list: tick one or many, or the whole filtered list; and from a person's page (Sai 21 Dec)", () => {
  for (const k of ["mcEmailSend()", "listEmailSend()", "custEmailSend()", "gsEmailSend()", "kitEmailSend()", "pjEmailSend()"]) assert.ok(html.includes(k), k);
  assert.ok(html.includes('class="em-tick"'), "rows have a tick box");
});
```

- [ ] **Step 2: Run** → FAIL. **Step 3: Implement:** a shared `state.emPick = new Set()` of row keys per list (cleared on list change); a tick column (`<input type="checkbox" class="em-tick">`) on each list's rows; a **Send email** button in each list's tool row → `openEmailSend({ label, learnerIds | people: ticked rows or the whole filtered list })`. Learner lists (Call list, Customers) pass `learnerIds`; Masterclass / GoSurila / Kit pass `people` (admins only). Person page: **Send email** button next to Back → `people: [{ email: d.email, name: d.name }]`. **Step 4:** `npm test`, browser check. **Step 5: Commit** "Send email: ticks + buttons on every list and the person page".

### Task 5: Live write check with Sai's OK (manual)

- [ ] With Sai's OK in chat: one `POST /v4/tags` named `CRM write check · <date>` through `kitFetch` to confirm the key can write (tags can't be deleted through the API v4 — tell Sai it stays as an empty tag).
- [ ] With Sai's OK: one **Send a test to me** from the laptop (test mode, goes only to the logged-in admin's email); confirm it arrives and shows in History.
