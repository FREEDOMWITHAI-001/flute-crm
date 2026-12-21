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

/** Plain text from the CRM box -> the email's HTML: paragraphs, escaped, {name} -> Kit's first name. */
export function bodyHtml(text) {
  return String(text || "").split(/\n\s*\n/).map(p => p.trim()).filter(Boolean)
    .map(p => `<p>${esc(p).replace(/\n/g, "<br>").replace(/\{name\}/g, NAME)}</p>`).join("");
}

/** Who gets it: one row per email; in Kit (active), not in Kit (will be added), unsubscribed / bounced (Kit won't send). */
export async function resolveRecipients({ learnerIds = [], people = [] } = {}) {
  const fromLearners = learnerIds.length ? await q(`SELECT name, email FROM learners WHERE id = ANY($1::int[])`, [learnerIds.map(Number)]) : [];
  const seen = new Map();
  for (const p of [...fromLearners, ...people]) {
    const e = normEmail(p && p.email);
    if (e && !seen.has(e)) seen.set(e, { email: e, name: String((p && p.name) || "").trim() });
  }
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
    // never re-add or re-subscribe someone who unsubscribed or bounced
    const go = recipients.list.filter(x => !x.state || x.state === "active");
    let added = 0;
    for (const p of go.filter(x => !x.kitId)) {
      const r = await fetchKit("/v4/subscribers", { method: "POST", body: { email_address: p.email, first_name: firstName(p.name) } });
      p.kitId = (r && r.subscriber && r.subscriber.id) || null;
      await set("added = $2", [++added]);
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
    await set("status = 'failed', error = $2, done_at = now()", [String((e && e.message) || e).slice(0, 500)]);
  }
}

/** Log the send and run it in the background (wait: true in tests). */
export async function startSend({ by, label, subject, html, recipients, test, wait = false }) {
  const row = await q1(`INSERT INTO crm_email_sends (by_email, by_name, label, subject, html, test, total) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [by.email, by.name || null, label, subject, html, !!test, recipients.list.length]);
  const p = run(row.id, { label, subject, html, recipients, by });
  if (wait) await p; else p.catch(() => {});
  return { id: row.id };
}
export const getSend = id => q1(`SELECT * FROM crm_email_sends WHERE id = $1`, [Number(id)]);
export const listSends = (limit = 50) => q(`SELECT id, created_at, by_name, by_email, label, subject, test, total, added, tagged, status, error, broadcast_id
  FROM crm_email_sends ORDER BY id DESC LIMIT $1`, [limit]);
export const _test = { setFetch: f => { fetchKit = f; } };
