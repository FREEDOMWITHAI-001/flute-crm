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
await mc.rebuildReport(); // save the numbers the page reads
const d = await mc.masterclassData();
const k = Object.fromEntries(mc.MARKETS);
for (const r of d.rows) {
  const s = r.segments;
  console.log(`${r.day} ${k[r.market].padEnd(20)} reg ${r.registered} came ${r.joined} missed ${r.missed} (came 8 pm ${r.missedCameLater}) left ${r.left} stayed ${r.stayed} late ${r.late} bought ${r.paid} already ${r.already} peak ${r.peak}`);
}
process.exit(0);
