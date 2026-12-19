// READ-ONLY source check (Sai 19 Dec: "after all done match with sheets as well and zoom as well"). Asks Zoom and Google
// again, now, and compares with what the CRM saved (and its numbers are built from):
//  Zoom  - each masterclass run of the last 30 days: approved registrants and attendance-report rows = the saved rows
//  Sheets - each sign-up / sales tab: every saved row is still in the sheet (nothing invented), every sheet row dated
//           before the last read is saved (nothing missed); rows added since the last read are counted, not failed
// Only GET requests (Zoom reports, Google Sheets values).   node --env-file=.env scripts/source-check.mjs
import { initDb, q } from "../server/db.js";
import { ZoomClient, loadZoomAccounts } from "../server/zoom.js";
import { SheetsClient, googleLogin } from "../server/sheets.js";
import { SHEET_TABS, leadRow, sheetDate, classifyWebinar } from "../server/masterclass.js";
import { fixEmailTypos, phoneKey } from "../server/match.js";

await initDb({ readOnly: true });
let pass = 0, fail = 0; const fails = [];
const check = (name, ok, detail = "") => { if (ok) pass++; else { fail++; fails.push(`${name}  ${detail}`); } console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`); };
const since = new Date(Date.now() - 30 * 864e5).toISOString();

// ---------- Zoom
console.log("-- Zoom");
const accounts = new Map(loadZoomAccounts().filter(a => a.connected).map(a => [a.key, new ZoomClient(a)]));
const runs = (await q(`SELECT uuid, webinar_id, zoom_account, topic, start_time FROM mc_webinars WHERE start_time >= $1 ORDER BY start_time`, [since])).filter(w => classifyWebinar(w.topic));
const regDone = new Set();
for (const w of runs) {
  const z = accounts.get(w.zoom_account), label = `${new Date(w.start_time).toISOString().slice(0, 16)} ${w.topic.slice(-22)}`;
  if (!z) { check(`${label}: Zoom account ${w.zoom_account} connected`, false); continue; }
  const parts = await z.listWebinarReportParticipants(w.uuid);
  const saved = Number((await q(`SELECT count(*) n FROM mc_participants WHERE uuid = $1`, [w.uuid]))[0].n);
  check(`${label}: attendance rows = Zoom's report`, parts.length === saved, `Zoom ${parts.length} · saved ${saved}`);
  if (!regDone.has(w.webinar_id)) {
    regDone.add(w.webinar_id);
    const regs = await z.paginate(`/webinars/${encodeURIComponent(w.webinar_id)}/registrants`, { status: "approved" }, "registrants");
    const savedR = Number((await q(`SELECT count(*) n FROM mc_registrants WHERE webinar_id = $1`, [w.webinar_id]))[0].n);
    check(`${label}: registrants = Zoom's approved list`, regs.length === savedR, `Zoom ${regs.length} · saved ${savedR}`);
  }
}

// ---------- Sheets
console.log("\n-- Sheets");
const sa = googleLogin();
if (!sa) check("Google sign-in configured", false);
else {
  const client = new SheetsClient(sa);
  const keyOf = h => String(h || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
  const states = new Map((await q(`SELECT key, synced_at FROM mc_sheet_state`)).map(r => [r.key, r.synced_at]));
  for (const spec of SHEET_TABS) {
    const at = states.get(spec.key);
    if (!at) { console.log(`INFO  ${spec.label}: never read into the CRM`); continue; }
    const lastDay = new Date(+new Date(at) + 330 * 60000).toISOString().slice(0, 10); // the day of the last read (India)
    let rows;
    try { rows = await client.tabRows(spec.sheetId, spec.tab); } catch (e) { check(`${spec.label}: readable`, false, e.message); continue; }
    const head = rows[0].map(keyOf);
    const idOf = (email, phone) => fixEmailTypos(email) ? `e:${fixEmailTypos(email)}` : phoneKey(phone) ? `p:${phoneKey(phone)}` : "";
    const sheet = new Map(); // id -> earliest day in the sheet
    let unparsed = 0;
    rows.slice(1).forEach((r, i) => {
      const o = Object.fromEntries(head.map((h, j) => [h, r[j]]));
      let id, day;
      if (spec.kind === "sales") {
        const col = re => head.find(h => re.test(h));
        id = idOf(o[col(/email/)], o[col(/phone|mobile|whatsapp/)]); day = sheetDate(o[col(/date/)] || "");
      } else { const l = leadRow(spec, o, i); if (!l) return; id = idOf(l.email, l.phone); day = l.signed_up_day || l.webinar_day; }
      if (!id) { unparsed++; return; }
      if (!sheet.has(id) || (day && day < sheet.get(id))) sheet.set(id, day || "");
    });
    const table = spec.kind === "sales" ? "mc_sales" : "mc_leads";
    const savedRows = await q(`SELECT email, phone FROM ${table} WHERE sheet = $1`, [spec.label]);
    const saved = new Set(savedRows.map(r => idOf(r.email, r.phone)).filter(Boolean));
    const invented = [...saved].filter(id => !sheet.has(id));
    const missed = [...sheet].filter(([id, d]) => !saved.has(id) && d && d < lastDay);
    const newer = [...sheet].filter(([id, d]) => !saved.has(id) && (!d || d >= lastDay));
    check(`${spec.label}: every saved person is in the sheet now`, !invented.length, `${saved.size} saved · ${invented.length} not in the sheet ${invented.slice(0, 3).join(", ")}`);
    check(`${spec.label}: every sheet row before ${lastDay} (last read) is saved`, !missed.length, `${sheet.size} people in the sheet · ${missed.length} missing ${missed.slice(0, 3).map(x => x.join(" ")).join(", ")}`);
    if (newer.length) console.log(`INFO  ${spec.label}: ${newer.length} added since the last read (${at.toISOString ? at.toISOString() : at}) - the next sync brings them`);
  }
}
console.log(`\n${pass} passed, ${fail} failed`);
if (fails.length) console.log("FAILED:\n" + fails.join("\n"));
process.exit(0);
