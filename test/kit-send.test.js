// Send email from the CRM through Kit (Sai 21 Dec "send emails from our CRM, anywhere"): who gets it, the order of Kit
// writes (add missing people, one tag for the send, tag each person once, the email for that tag), and failures.
// A fake Kit only - no real sends.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { initDb, q } from "../server/db.js";
import { bodyHtml, resolveRecipients, startSend, getSend, _test } from "../server/kitSend.js";

before(async () => {
  await initDb({ dataDir: ":memory:" }); // a throwaway database, never a real one
  await q(`DELETE FROM kit_people WHERE id IN (1, 2)`);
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

test("a send: adds the missing person, makes a tag, tags each person once, creates the email for that tag", async () => {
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
  assert.equal(s.status, "sent"); assert.equal(Number(s.broadcast_id), 777); assert.equal(Number(s.tagged), 2, "the unsubscribed person is not tagged");
  assert.equal(calls.filter(c => c[1] === "/v4/subscribers").length, 1, "only the person not in Kit is added");
  const b = calls.find(c => c[1] === "/v4/broadcasts")[2];
  assert.deepEqual(b.subscriber_filter, [{ all: [{ type: "tag", ids: [555] }] }]);
  assert.ok(b.send_at && b.public === false);
});

test("Kit fails halfway: the send is 'failed' with the error and no email is made", async () => {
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

test("RULE routes: callers send only by learner ids; a list send needs KIT_SEND_LIVE=1, a test goes only to the sender", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../server/index.js", import.meta.url), "utf8");
  assert.ok(src.includes('const SENDERS = requireRole("Admin", "Team member");'));
  assert.ok(src.includes('if (req.user.role !== "Admin" && ((b.people || []).length || b.kitFilter)) throw bad("Callers can send to their call lists only", 403);'));
  assert.ok(src.includes("const recipients = test ? await kitSend.resolveRecipients({ people: [{ email: req.user.email, name: req.user.name }] })"));
  assert.ok(src.includes('if (!test && !kitSend.sendLive()) throw bad("Live sending is off (test mode). Send a test to yourself, or ask to switch it on.", 409);'));
});
