// WhatsApp inbox (Sai, 15 Dec; Sales Arena handover §10): rules without network, then the API end to end with AiSensy
// mocked. Nothing here reaches AiSensy or a real phone; every number is a fake 91 00000 range number, every name invented.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { initDb, q, q1, db } from "../server/db.js";
import { ensureFirstAdmin, hashPassword } from "../server/auth.js";
import { createApp } from "../server/index.js";
import { waPhone, isStopText, windowOpen, verifySignature, API_BASE, clearTemplateCache } from "../server/whatsapp.js";

const SECRET = "test-webhook-secret";
const realFetch = globalThis.fetch;
let server, base, admin = "", team = "", viewer = "";
let sent = [];          // bodies AiSensy would have received
let failNext = 0;       // make the next provider call answer this status
let seq = 0;            // provider message ids, unique across tests

// Only AiSensy is mocked; calls to our own test server go through
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (!u.startsWith(API_BASE)) return realFetch(url, init);
  const path = u.slice(API_BASE.length).replace(/^[^/]+/, "");
  if (failNext) { const s = failNext; failNext = 0; return new Response(JSON.stringify({ message: "Template param mismatch" }), { status: s }); }
  if (path.startsWith("/wa_template/")) {
    return Response.json({ template: [
      { id: "t1", name: "class_reminder", text: "Hi {{1}}, your class is on {{2}}.", total_parameters: 2, language: "english", category: "UTILITY", status: "APPROVED", updated_at: 2 },
      { id: "t2", name: "draft_offer", text: "Hi {{1}}", total_parameters: 1, language: "english", category: "MARKETING", status: "PENDING", updated_at: 1 },
      { id: "t3", name: "Sample template", text: "x", total_parameters: 0, language: "english", status: "APPROVED", updated_at: 3 }
    ] });
  }
  if (path === "/messages") {
    const body = JSON.parse(init.body);
    sent.push(body);
    return Response.json({ messages: [{ id: `wamid.SENT${++seq}` }] });
  }
  return new Response("{}", { status: 404 });
};

async function call(method, path, body, cookie = admin, headers = {}) {
  const res = await realFetch(base + path, {
    method,
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body)
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}
const sign = raw => crypto.createHmac("sha256", SECRET).update(raw).digest("hex");
function hook(payload, { signature, headers = {} } = {}) {
  const raw = JSON.stringify(payload);
  return call("POST", "/api/webhooks/aisensy", raw, "", { "x-aisensy-signature": signature ?? sign(raw), ...headers });
}
const inbound = (id, phone, text, extra = {}) => ({
  topic: "message.sender.user",
  data: { message: { messageId: id, phone_number: phone, sender: "USER", message_type: "TEXT", message_content: { text }, sent_at: Date.now(), ...extra } }
});
async function loginAs(email, password) {
  const res = await realFetch(base + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) });
  assert.equal(res.status, 200);
  return res.headers.get("set-cookie").split(";")[0];
}

before(async () => {
  process.env.AISENSY_PROJECT_ID = "proj-test";
  process.env.AISENSY_PROJECT_PWD = "pwd-test";
  process.env.AISENSY_WEBHOOK_SECRET = ` ${SECRET} `; // trimmed by the server
  await initDb({ dataDir: ":memory:" });
  await ensureFirstAdmin({ ADMIN_EMAIL: "owner@example.com", ADMIN_PASSWORD: "admin-pass-1", ADMIN_NAME: "Asha Owner" });
  for (const [email, role] of [["caller@example.com", "Team member"], ["viewer@example.com", "Viewer"]]) {
    await q(`INSERT INTO users (email, name, role, password_hash) VALUES ($1, $2, $3, $4)`, [email, role === "Viewer" ? "Vik Viewer" : "Ravi Caller", role, await hashPassword("pass-1234")]);
  }
  await q(`INSERT INTO learners (source_key, name, email, phone) VALUES ('t:1', 'Meera Test', 'meera@example.com', '+91 91000 00101'),
           ('t:2', 'Kabir Test', 'kabir@example.com', '9100000102')`);
  server = createApp().listen(0);
  await new Promise(r => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  admin = await loginAs("owner@example.com", "admin-pass-1");
  team = await loginAs("caller@example.com", "pass-1234");
  viewer = await loginAs("viewer@example.com", "pass-1234");
});
after(async () => { server?.close(); globalThis.fetch = realFetch; await db().close(); });
beforeEach(() => { sent = []; failNext = 0; clearTemplateCache(); });

// ---------- rules (no network) ----------
test("phone: digits with country code, 10-digit Indian numbers get 91, too short is empty", () => {
  assert.equal(waPhone("9100000101"), "919100000101");
  assert.equal(waPhone("+91 91000 00101"), "919100000101");
  assert.equal(waPhone("09100000101"), "919100000101");
  assert.equal(waPhone("+1 415 555 0100"), "14155550100");
  assert.equal(waPhone("123"), "");
});

test("isStopText: only a short message that is just a stop request", () => {
  for (const t of ["STOP", "stop.", "Unsubscribe", "band karo", "mat bhejo", "Don't message me", "opt out"]) assert.equal(isStopText(t), true, t);
  for (const t of ["please don't stop the classes", "stop " + "x".repeat(55), "", "Stopping by later"]) assert.equal(isStopText(t), false, t);
});

test("24-hour window: 23h59m open, 24h01m closed, no message from them closed", () => {
  const now = Date.now();
  assert.equal(windowOpen(new Date(now - (24 * 60 - 1) * 60e3), now), true);
  assert.equal(windowOpen(new Date(now - (24 * 60 + 1) * 60e3), now), false);
  assert.equal(windowOpen(null, now), false);
});

test("signature: right HMAC passes; wrong, missing secret, empty and different length fail without throwing", () => {
  const raw = Buffer.from('{"a":1}');
  const good = sign(raw);
  assert.equal(verifySignature(raw, good, SECRET), true);
  assert.equal(verifySignature(raw, good, ` ${SECRET}\n`), true);
  assert.equal(verifySignature(raw, good.replace(/.$/, c => (c === "a" ? "b" : "a")), SECRET), false);
  assert.equal(verifySignature(raw, good, ""), false);
  assert.equal(verifySignature(raw, "", SECRET), false);
  assert.equal(verifySignature(raw, good.slice(0, 10), SECRET), false);
});

// ---------- API (AiSensy mocked) ----------
test("access: no session 401, Viewer 403 on every /api/wa route, Team member allowed (stats Admin only)", async () => {
  const routes = [["GET", "/api/wa/threads"], ["GET", "/api/wa/unread"], ["GET", "/api/wa/threads/1"], ["POST", "/api/wa/threads/1/read"],
    ["POST", "/api/wa/threads/1/send"], ["POST", "/api/wa/threads/1/template"], ["POST", "/api/wa/start"], ["GET", "/api/wa/stats"]];
  for (const [m, p] of routes) {
    assert.equal((await call(m, p, m === "POST" ? {} : undefined, "")).status, 401, `${m} ${p} no session`);
    assert.equal((await call(m, p, m === "POST" ? {} : undefined, viewer)).status, 403, `${m} ${p} viewer`);
  }
  assert.equal((await call("GET", "/api/wa/threads", undefined, team)).status, 200);
  assert.equal((await call("GET", "/api/wa/stats", undefined, team)).status, 403);
  assert.equal((await call("GET", "/api/wa/stats")).status, 200);
});

test("webhook: no signature or a bad one is 401; no secret on the server refuses everything", async () => {
  const p = inbound("wamid.X0", "919100000101", "hello");
  assert.equal((await hook(p, { signature: "" })).status, 401);
  assert.equal((await hook(p, { signature: "00" })).status, 401);
  const keep = process.env.AISENSY_WEBHOOK_SECRET;
  process.env.AISENSY_WEBHOOK_SECRET = "";
  assert.equal((await hook(p)).status, 401);
  process.env.AISENSY_WEBHOOK_SECRET = keep;
  assert.equal((await q1(`SELECT count(*)::int AS n FROM wa_messages`)).n, 0);
});

test("webhook inbound: chat made and linked to the learner by phone, unread 1, waiting; the same payload twice is one message", async () => {
  const p = inbound("wamid.IN1", "919100000101", "Is the Sunday class on?");
  assert.equal((await hook(p)).status, 200);
  assert.equal((await hook(p)).status, 200);
  const t = await q1(`SELECT * FROM wa_threads WHERE phone = '919100000101'`);
  const meera = await q1(`SELECT id FROM learners WHERE source_key = 't:1'`);
  assert.equal(t.learner_id, meera.id);
  assert.equal(t.name, "Meera Test");
  assert.equal(t.unread, 1);
  assert.ok(t.pending_since && t.last_in_at);
  assert.equal((await q1(`SELECT count(*)::int AS n FROM wa_messages WHERE thread_id = $1`, [t.id])).n, 1);
  const list = await call("GET", "/api/wa/threads");
  const row = list.json.threads.find(x => x.id === t.id);
  assert.equal(row.waiting, true);
  assert.equal(row.isLearner, true);
  assert.equal((await call("GET", "/api/wa/unread")).json.count >= 1, true);
});

test("webhook: someone who is not a learner still gets a chat, named by their WhatsApp name", async () => {
  await hook(inbound("wamid.NL1", "919100000199", "Do you teach flute online?", { sender_name: "Tara Newcomer" }));
  const t = await q1(`SELECT * FROM wa_threads WHERE phone = '919100000199'`);
  assert.equal(t.learner_id, null);
  assert.equal(t.name, "Tara Newcomer");
});

test("send text inside the window: AiSensy gets the right body, message stored with who sent it, waiting cleared", async () => {
  const t = await q1(`SELECT id FROM wa_threads WHERE phone = '919100000101'`);
  const r = await call("POST", `/api/wa/threads/${t.id}/send`, { text: "  Yes, 7 pm IST as usual.  " }, team);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(sent, [{ to: "919100000101", type: "text", recipient_type: "individual", text: { body: "Yes, 7 pm IST as usual." } }]);
  const m = await q1(`SELECT * FROM wa_messages WHERE provider_id = 'wamid.SENT1'`);
  assert.equal(m.sent_by_name, "Ravi Caller");
  assert.equal(m.status, "sent");
  assert.equal((await q1(`SELECT pending_since FROM wa_threads WHERE id = $1`, [t.id])).pending_since, null);
  // Empty text is refused before AiSensy
  assert.equal((await call("POST", `/api/wa/threads/${t.id}/send`, { text: "   " })).status, 400);
  assert.equal(sent.length, 1);
});

test("echo of our own send within 3 minutes is ignored; message.created from USER is ignored", async () => {
  const t = await q1(`SELECT id FROM wa_threads WHERE phone = '919100000101'`);
  const before = (await q1(`SELECT count(*)::int AS n FROM wa_messages WHERE thread_id = $1`, [t.id])).n;
  await hook({ topic: "message.created", data: { message: { messageId: "wamid.ECHO1", phone_number: "919100000101", sender: "API", message_type: "TEXT", message_content: { text: "Yes, 7 pm IST as usual." } } } });
  await hook({ topic: "message.created", data: { message: { messageId: "wamid.USR1", phone_number: "919100000101", sender: "USER", message_type: "TEXT", message_content: { text: "copy of inbound" } } } });
  assert.equal((await q1(`SELECT count(*)::int AS n FROM wa_messages WHERE thread_id = $1`, [t.id])).n, before);
  // A Live Chat reply from AiSensy itself is kept, shown as AiSensy Live Chat
  await hook({ topic: "message.created", data: { message: { messageId: "wamid.LC1", phone_number: "919100000101", sender: "AGENT", message_type: "TEXT", message_content: { text: "Replying from Live Chat" } } } });
  assert.equal((await q1(`SELECT sent_by_name FROM wa_messages WHERE provider_id = 'wamid.LC1'`)).sent_by_name, "AiSensy Live Chat");
});

test("status only moves forward: read then a late delivered stays read; failed keeps the reason", async () => {
  const st = (status, extra = {}) => hook({ topic: "message.status.updated", data: { message: { messageId: "wamid.SENT1", phone_number: "919100000101", status, ...extra } } });
  await st("delivered"); await st("read"); await st("delivered");
  assert.equal((await q1(`SELECT status FROM wa_messages WHERE provider_id = 'wamid.SENT1'`)).status, "read");
  await q(`UPDATE wa_messages SET status = 'sent' WHERE provider_id = 'wamid.SENT1'`);
  await st("failed", { failureResponse: { reason: "Message undeliverable", code: 131026 } });
  const m = await q1(`SELECT status, fail_reason FROM wa_messages WHERE provider_id = 'wamid.SENT1'`);
  assert.deepEqual([m.status, m.fail_reason], ["failed", "Message undeliverable"]);
});

test("template: fills {{n}}, stores the filled text; an unapproved or hidden one is 400; AiSensy 400 is 502 with a short reason", async () => {
  const t = await q1(`SELECT id FROM wa_threads WHERE phone = '919100000101'`);
  const chat = await call("GET", `/api/wa/threads/${t.id}`);
  assert.deepEqual(chat.json.templates.map(x => x.name), ["class_reminder"]);
  const r = await call("POST", `/api/wa/threads/${t.id}/template`, { name: "class_reminder", params: ["Meera", "Sunday"] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.msg.body, "Hi Meera, your class is on Sunday.");
  assert.deepEqual(sent[0].template, { name: "class_reminder", language: { policy: "deterministic", code: "en" },
    components: [{ type: "body", parameters: [{ type: "text", text: "Meera" }, { type: "text", text: "Sunday" }] }] });
  assert.equal((await call("POST", `/api/wa/threads/${t.id}/template`, { name: "draft_offer", params: ["x"] })).json.error, "template_not_approved");
  assert.equal((await call("POST", `/api/wa/threads/${t.id}/template`, { name: "Sample template", params: [] })).status, 400);
  failNext = 400;
  const bad = await call("POST", `/api/wa/threads/${t.id}/template`, { name: "class_reminder", params: ["a", "b"] });
  assert.equal(bad.status, 502);
  assert.equal(bad.json.error, "provider_error");
  assert.equal(bad.json.detail, "Template param mismatch");
});

test("outside the 24-hour window free text is 409 and AiSensy is not called", async () => {
  const kabir = await q1(`SELECT id FROM learners WHERE source_key = 't:2'`);
  const s = await call("POST", "/api/wa/start", { learnerId: kabir.id }, team);
  assert.equal(s.status, 200);
  const r = await call("POST", `/api/wa/threads/${s.json.threadId}/send`, { text: "Hello" });
  assert.equal(r.status, 409);
  assert.equal(r.json.error, "window_closed");
  assert.equal(sent.length, 0);
  // A day-old message from them does not open it either
  await q(`UPDATE wa_threads SET last_in_at = now() - interval '24 hours 1 minute' WHERE id = $1`, [s.json.threadId]);
  assert.equal((await call("POST", `/api/wa/threads/${s.json.threadId}/send`, { text: "Hello" })).status, 409);
  assert.equal(sent.length, 0);
});

test("STOP: Do-not-contact row phone:<last 10>, a note on the learner, and the next send is 403 without calling AiSensy", async () => {
  await hook(inbound("wamid.STOP1", "919100000101", "STOP"));
  assert.ok(await q1(`SELECT 1 AS x FROM dnc WHERE key = 'phone:9100000101'`));
  const meera = await q1(`SELECT id FROM learners WHERE source_key = 't:1'`);
  assert.ok(await q1(`SELECT 1 AS x FROM activity_logs WHERE learner_id = $1 AND channel = 'whatsapp'`, [meera.id]));
  const t = await q1(`SELECT id FROM wa_threads WHERE phone = '919100000101'`);
  const r = await call("POST", `/api/wa/threads/${t.id}/send`, { text: "Sorry to see you go" });
  assert.equal(r.status, 403);
  assert.equal(r.json.error, "opted_out");
  assert.equal((await call("POST", `/api/wa/threads/${t.id}/template`, { name: "class_reminder", params: ["a", "b"] })).status, 403);
  assert.equal(sent.length, 0);
  assert.equal((await call("GET", `/api/wa/threads/${t.id}`)).json.blocked, "opted_out");
});

test("read clears unread for the team; a learner with no usable phone cannot start a chat", async () => {
  const t = await q1(`SELECT id FROM wa_threads WHERE phone = '919100000199'`);
  assert.equal((await call("POST", `/api/wa/threads/${t.id}/read`, {}, team)).status, 200);
  assert.equal((await q1(`SELECT unread FROM wa_threads WHERE id = $1`, [t.id])).unread, 0);
  await q(`INSERT INTO learners (source_key, name, phone) VALUES ('t:3', 'No Phone', '12')`);
  const np = await q1(`SELECT id FROM learners WHERE source_key = 't:3'`);
  assert.equal((await call("POST", "/api/wa/start", { learnerId: np.id })).json.error, "no_phone");
});

test("not connected: chats still read, sending is 503 and AiSensy is not called", async () => {
  const keep = process.env.AISENSY_PROJECT_PWD;
  process.env.AISENSY_PROJECT_PWD = "";
  try {
    const t = await q1(`SELECT id FROM wa_threads WHERE phone = '919100000199'`);
    const chat = await call("GET", `/api/wa/threads/${t.id}`);
    assert.equal(chat.status, 200);
    assert.equal(chat.json.configured, false);
    assert.deepEqual(chat.json.templates, []);
    assert.equal((await call("POST", `/api/wa/threads/${t.id}/send`, { text: "hi" })).status, 503);
    assert.equal(sent.length, 0);
  } finally { process.env.AISENSY_PROJECT_PWD = keep; }
});

test("stats: per person sent, templates, replies (IST days), and chats waiting now", async () => {
  const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
  const r = await call("GET", `/api/wa/stats?from=${today}&to=${today}`);
  assert.equal(r.status, 200);
  const owner = r.json.people.find(p => p.name === "Asha Owner"), caller = r.json.people.find(p => p.name === "Ravi Caller");
  assert.equal(caller.sent, 1);
  assert.equal(caller.replies, 1);
  assert.equal(owner.templates, owner.sent);
  assert.equal(typeof r.json.waitingNow, "number");
});

test("settings shows the WhatsApp webhook address and status, never the keys", async () => {
  process.env.PUBLIC_URL = "https://crm.example.com";
  const r = await call("GET", "/api/settings");
  assert.equal(r.json.whatsapp.webhookUrl, "https://crm.example.com/api/webhooks/aisensy");
  assert.equal(r.json.whatsapp.configured, true);
  assert.ok(!JSON.stringify(r.json).includes("pwd-test") && !JSON.stringify(r.json).includes(SECRET));
});
