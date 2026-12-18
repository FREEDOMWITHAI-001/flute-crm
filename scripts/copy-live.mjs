// Copy the live database into a laptop-only PGlite folder (Sai, 18 Dec: build masterclass analytics on a copy).
// READ-ONLY on live: the session is set read only, only SELECTs run there. Then run the app on the copy:
//   DATABASE_URL= PGLITE_DIR=data/pg-copy node --env-file-if-exists=.env server/index.js
// Usage: node --env-file-if-exists=.env scripts/copy-live.mjs [targetDir=data/pg-copy]
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { initDb, insertMany } from "../server/db.js";

// Never copied: logins, raw webhook payloads, and waiting WhatsApp sends (a laptop must never send them)
const SKIP = new Set(["auth_sessions", "tagmango_events", "wa_webhook_events", "nudge_schedules", "schema_version"]);

const liveUrl = process.env.DATABASE_URL;
if (!liveUrl) throw new Error("DATABASE_URL (live) is not set");
const target = path.resolve(process.argv[2] || "data/pg-copy");
if (fs.existsSync(target)) throw new Error(`${target} already exists; remove it first for a fresh copy`);

pg.types.setTypeParser(1082, v => v);
pg.types.setTypeParser(20, v => Number(v));
const live = new pg.Client({ connectionString: liveUrl, ssl: { rejectUnauthorized: false } });
await live.connect();
await live.query("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY");

const local = await initDb({ url: "", dataDir: target }); // runs every migration on the new copy
await local.query("SET session_replication_role = replica"); // copy tables in any order (no FK checks)

const cols = async (conn, t) => (await conn.query(
  `SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`, [t]
)).rows;
const liveTables = (await live.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`)).rows.map(r => r.table_name);
const localTables = new Set((await local.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`)).rows.map(r => r.table_name));

for (const t of liveTables.sort()) {
  if (SKIP.has(t) || !localTables.has(t)) { console.log(`skip ${t}`); continue; }
  const localCols = new Map((await cols(local, t)).map(c => [c.column_name, c.data_type]));
  const common = (await cols(live, t)).map(c => c.column_name).filter(c => localCols.has(c));
  await local.query(`DELETE FROM ${t}`); // migrations may have seeded rows (settings)
  const json = common.map(c => /json/.test(localCols.get(c)));
  // Pages of 2,000 rows: one big read (learners with their raw JSON) made the pooler drop the connection
  const order = common.includes("id") ? "id" : common.map(c => `"${c}"`).join(",");
  let n = 0;
  for (let off = 0; ; off += 2000) {
    const { rows } = await live.query(`SELECT ${common.map(c => `"${c}"`).join(",")} FROM ${t} ORDER BY ${order} LIMIT 2000 OFFSET ${off}`);
    await insertMany(local, t, common.map(c => `"${c}"`), rows.map(r => common.map((c, i) => (json[i] && r[c] != null ? JSON.stringify(r[c]) : r[c]))));
    n += rows.length;
    if (rows.length < 2000) break;
  }
  const rows = { length: n };
  // serial ids carry on after the copied rows
  if (common.includes("id") && /int/.test(localCols.get("id"))) {
    await local.query(`SELECT setval(pg_get_serial_sequence('${t}','id'), GREATEST((SELECT COALESCE(MAX(id),0) FROM ${t}), 1))`).catch(() => {});
  }
  console.log(`${t}: ${rows.length}`);
}
await local.query("SET session_replication_role = DEFAULT");
await live.end();
await local.close();
console.log(`Copy ready in ${target}`);
