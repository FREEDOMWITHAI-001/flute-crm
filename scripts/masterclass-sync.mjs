// Pull masterclasses from Zoom (read-only) and/or import Lead Sheet CSVs into the LAPTOP copy, then print the counts.
// Never against live: DATABASE_URL is ignored, PGLITE_DIR must be set (e.g. data/pg-copy).
//   PGLITE_DIR=data/pg-copy node --env-file-if-exists=.env scripts/masterclass-sync.mjs [--zoom] [sales|leads=<tab name>=<file.csv> ...]
import fs from "node:fs";
import { initDb } from "../server/db.js";
import * as mc from "../server/masterclass.js";

if (!process.env.PGLITE_DIR) throw new Error("Set PGLITE_DIR to the laptop copy (e.g. data/pg-copy)");
await initDb({ url: "", dataDir: process.env.PGLITE_DIR });
const args = process.argv.slice(2);
if (args.includes("--zoom")) {
  const r = await mc.syncMasterclasses({ log: s => console.log("  " + s) });
  console.log(`Zoom: ${r.webinars} masterclass runs, pulled ${r.pulled}, errors ${r.errors.length}`, r.errors.slice(0, 5));
}
for (const a of args.filter(x => /^(sales|leads)=/.test(x))) {
  const [kind, sheet, file] = a.split("=");
  const r = await mc.importSheet(kind, sheet, fs.readFileSync(file, "utf8"));
  console.log(`${sheet}: ${r.rows} rows, ${r.skipped} skipped${r.error ? " — " + r.error : ""}`);
}
const d = await mc.masterclassData();
const k = Object.fromEntries(mc.KINDS);
for (const r of d.rows) {
  const s = r.segments;
  console.log(`${r.day} ${k[r.kind].padEnd(18)} reg ${String(r.registered).padStart(5)} joined ${String(r.joined).padStart(5)} (not reg ${r.joinedNotRegistered}) avg ${r.avgMin}m | missed ${s.missed} left ${s.left} stayed ${s.stayed_unpaid}/${s.stayed_paid}p late ${s.late_unpaid}/${s.late_paid}p | paid ${r.paid} already ${r.already}${r.error ? " ERR " + r.error : ""}`);
}
process.exit(0);
