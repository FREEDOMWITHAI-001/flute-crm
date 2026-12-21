// Postgres access. DATABASE_URL set → real Postgres (Supabase, Neon, self-hosted).
// Not set → embedded PGlite in ./data/pg so the app runs locally with zero setup.
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let driver = null;

// readOnly: don't run migrations (for read-only checks against the live database)
export async function initDb({ url = process.env.DATABASE_URL, dataDir = process.env.PGLITE_DIR, readOnly = false } = {}) {
  if (url) {
    if (!/^postgres(ql)?:\/\//.test(url)) {
      throw new Error("DATABASE_URL must be a postgresql:// connection string (Supabase: Connect → Session pooler), not the project https:// URL");
    }
    const { default: pg } = await import("pg");
    pg.types.setTypeParser(1082, v => v); // DATE stays "YYYY-MM-DD"
    pg.types.setTypeParser(20, v => Number(v)); // BIGINT counts as numbers
    const pool = new pg.Pool({ connectionString: url, max: 5, ssl: /localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false } });
    driver = {
      kind: "postgres",
      query: (text, params) => pool.query(text, params),
      async tx(fn) {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const out = await fn({ query: (t, p) => client.query(t, p) });
          await client.query("COMMIT");
          return out;
        } catch (e) {
          await client.query("ROLLBACK");
          throw e;
        } finally {
          client.release();
        }
      },
      close: () => pool.end()
    };
  } else {
    const { PGlite } = await import("@electric-sql/pglite");
    const dir = dataDir === ":memory:" ? undefined : (dataDir || path.join(ROOT, "data", "pg"));
    const opts = { parsers: { 1082: v => v, 20: v => Number(v) } };
    // new PGlite(undefined, opts) silently ignores opts, so pass them alone for in-memory.
    const db = dir ? new PGlite(dir, opts) : new PGlite(opts);
    await db.waitReady;
    driver = {
      kind: "pglite",
      query: (text, params) => db.query(text, params),
      tx: fn => db.transaction(t => fn({ query: (q, p) => t.query(q, p) })),
      close: () => db.close()
    };
  }
  if (!readOnly) await migrate();
  return driver;
}

export function db() {
  if (!driver) throw new Error("Database not initialised");
  return driver;
}

export const q = (text, params) => db().query(text, params).then(r => r.rows);
export const q1 = (text, params) => q(text, params).then(rows => rows[0] || null);

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS settings (
     key TEXT PRIMARY KEY,
     value JSONB NOT NULL
   );
   CREATE TABLE IF NOT EXISTS users (
     id SERIAL PRIMARY KEY,
     email TEXT NOT NULL UNIQUE,
     name TEXT NOT NULL,
     role TEXT NOT NULL CHECK (role IN ('Admin','Team member','Viewer')),
     password_hash TEXT NOT NULL,
     active BOOLEAN NOT NULL DEFAULT TRUE,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now()
   );
   CREATE TABLE IF NOT EXISTS auth_sessions (
     token TEXT PRIMARY KEY,
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     expires_at TIMESTAMPTZ NOT NULL
   );
   CREATE TABLE IF NOT EXISTS batches (
     id SERIAL PRIMARY KEY,
     name TEXT,
     start_date DATE NOT NULL UNIQUE,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now()
   );
   -- One row per Zoom meeting used by a batch. A slot can hold several meetings
   -- (Harsh: links now change), and Tue + Thu share the practice meeting.
   CREATE TABLE IF NOT EXISTS batch_meetings (
     id SERIAL PRIMARY KEY,
     batch_id INTEGER NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
     slot TEXT NOT NULL CHECK (slot IN ('learning_p1','learning_p2','practice_p1','practice_p2')),
     zoom_account TEXT NOT NULL,
     meeting_id TEXT,
     registration_url TEXT,
     topic TEXT,
     start_time TEXT,
     duration_min INTEGER,
     resolve_error TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now()
   );
   CREATE TABLE IF NOT EXISTS zoom_instances (
     uuid TEXT PRIMARY KEY,
     batch_meeting_id INTEGER NOT NULL REFERENCES batch_meetings(id) ON DELETE CASCADE,
     meeting_id TEXT NOT NULL,
     zoom_account TEXT NOT NULL,
     start_time TIMESTAMPTZ NOT NULL,
     end_time TIMESTAMPTZ,
     participants_count INTEGER,
     report_synced_at TIMESTAMPTZ,
     report_error TEXT
   );
   CREATE TABLE IF NOT EXISTS zoom_participants (
     id BIGSERIAL PRIMARY KEY,
     instance_uuid TEXT NOT NULL REFERENCES zoom_instances(uuid) ON DELETE CASCADE,
     participant_id TEXT,
     name TEXT,
     email TEXT,
     registrant_id TEXT,
     join_time TIMESTAMPTZ,
     leave_time TIMESTAMPTZ,
     duration_sec INTEGER
   );
   CREATE INDEX IF NOT EXISTS zoom_participants_instance ON zoom_participants(instance_uuid);
   CREATE TABLE IF NOT EXISTS zoom_registrants (
     meeting_id TEXT NOT NULL,
     registrant_id TEXT NOT NULL,
     email TEXT,
     first_name TEXT,
     last_name TEXT,
     phone TEXT,
     status TEXT,
     create_time TIMESTAMPTZ,
     PRIMARY KEY (meeting_id, registrant_id)
   );
   CREATE TABLE IF NOT EXISTS learners (
     id SERIAL PRIMARY KEY,
     source_key TEXT NOT NULL UNIQUE,
     name TEXT,
     email TEXT,
     phone TEXT,
     country TEXT,
     payment_date DATE,
     platform TEXT,
     product TEXT,
     status TEXT NOT NULL DEFAULT 'paid' CHECK (status IN ('paid','refunded')),
     raw JSONB,
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
   );
   CREATE INDEX IF NOT EXISTS learners_email ON learners(lower(email));
   CREATE TABLE IF NOT EXISTS tagmango_events (
     id BIGSERIAL PRIMARY KEY,
     event TEXT,
     payload JSONB NOT NULL,
     received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     learner_id INTEGER,
     error TEXT
   );
   -- Decisions made in the review queue; remembered for every future sync.
   CREATE TABLE IF NOT EXISTS identity_links (
     identity_key TEXT PRIMARY KEY,
     decision TEXT NOT NULL CHECK (decision IN ('match','not_learner','skip')),
     learner_id INTEGER REFERENCES learners(id) ON DELETE CASCADE,
     decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
     decided_at TIMESTAMPTZ NOT NULL DEFAULT now()
   );
   CREATE TABLE IF NOT EXISTS dnc (
     key TEXT PRIMARY KEY,
     note TEXT,
     added_at TIMESTAMPTZ NOT NULL DEFAULT now()
   );
   CREATE TABLE IF NOT EXISTS sync_runs (
     id BIGSERIAL PRIMARY KEY,
     source TEXT NOT NULL,
     started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     finished_at TIMESTAMPTZ,
     status TEXT NOT NULL DEFAULT 'running',
     records INTEGER NOT NULL DEFAULT 0,
     note TEXT,
     error TEXT
   );`,
  // Supabase serves the public schema over its REST API with the publishable key. RLS with no
  // policies blocks that path completely; this server connects as the table owner, which bypasses RLS.
  `ALTER TABLE settings ENABLE ROW LEVEL SECURITY;
   ALTER TABLE users ENABLE ROW LEVEL SECURITY;
   ALTER TABLE auth_sessions ENABLE ROW LEVEL SECURITY;
   ALTER TABLE batches ENABLE ROW LEVEL SECURITY;
   ALTER TABLE batch_meetings ENABLE ROW LEVEL SECURITY;
   ALTER TABLE zoom_instances ENABLE ROW LEVEL SECURITY;
   ALTER TABLE zoom_participants ENABLE ROW LEVEL SECURITY;
   ALTER TABLE zoom_registrants ENABLE ROW LEVEL SECURITY;
   ALTER TABLE learners ENABLE ROW LEVEL SECURITY;
   ALTER TABLE tagmango_events ENABLE ROW LEVEL SECURITY;
   ALTER TABLE identity_links ENABLE ROW LEVEL SECURITY;
   ALTER TABLE dnc ENABLE ROW LEVEL SECURITY;
   ALTER TABLE sync_runs ENABLE ROW LEVEL SECURITY;
   ALTER TABLE schema_version ENABLE ROW LEVEL SECURITY;`,
  // Which Zoom user hosts the link (connect@ or hd@), so the UI can say where a session ran
  `ALTER TABLE batch_meetings ADD COLUMN IF NOT EXISTS host_email TEXT`,
  // A human call to a learner and what came of it. Never changes attendance.
  `CREATE TABLE IF NOT EXISTS call_logs (
     id SERIAL PRIMARY KEY,
     learner_id INTEGER NOT NULL REFERENCES learners(id) ON DELETE CASCADE,
     batch_id INTEGER REFERENCES batches(id) ON DELETE SET NULL,
     phase TEXT,
     caller_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
     caller_name TEXT,
     called_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     outcome TEXT NOT NULL,
     reason TEXT,
     follow_up DATE,
     note TEXT
   );
   CREATE INDEX IF NOT EXISTS call_logs_learner ON call_logs(learner_id, called_at DESC);
   ALTER TABLE call_logs ENABLE ROW LEVEL SECURITY`,
  // Break Sundays (JSON array of YYYY-MM-DD) skipped when counting a batch's 7 teaching weeks
  `ALTER TABLE batches ADD COLUMN IF NOT EXISTS break_weeks TEXT NOT NULL DEFAULT '[]'`,
  // Lead journey: touches the team marks by hand (WhatsApp, email, notes, meetings). Calls stay in call_logs.
  `CREATE TABLE IF NOT EXISTS activity_logs (
     id SERIAL PRIMARY KEY,
     learner_id INTEGER NOT NULL REFERENCES learners(id) ON DELETE CASCADE,
     batch_id INTEGER REFERENCES batches(id) ON DELETE SET NULL,
     channel TEXT NOT NULL CHECK (channel IN ('whatsapp','email','note','meeting')),
     action TEXT NOT NULL,
     note TEXT,
     by_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
     by_name TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now()
   );
   CREATE INDEX IF NOT EXISTS activity_logs_learner ON activity_logs(learner_id, created_at DESC);
   ALTER TABLE activity_logs ENABLE ROW LEVEL SECURITY`,
  // Review 1 Dec: what a call learned beyond the outcome, which call list it came from, and who exported what
  `ALTER TABLE call_logs ADD COLUMN IF NOT EXISTS wants_repeat TEXT;
   ALTER TABLE call_logs ADD COLUMN IF NOT EXISTS next_level TEXT;
   ALTER TABLE call_logs ADD COLUMN IF NOT EXISTS call_list TEXT;
   CREATE TABLE IF NOT EXISTS export_logs (
     id SERIAL PRIMARY KEY,
     user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
     user_name TEXT,
     kind TEXT NOT NULL,
     what TEXT,
     rows INTEGER,
     at TIMESTAMPTZ NOT NULL DEFAULT now()
   );
   ALTER TABLE export_logs ENABLE ROW LEVEL SECURITY`,
  // Review 2 Dec: "no_fuzzy" = an admin said a similar-email (80%+) link was the wrong person
  `ALTER TABLE identity_links DROP CONSTRAINT IF EXISTS identity_links_decision_check;
   ALTER TABLE identity_links ADD CONSTRAINT identity_links_decision_check CHECK (decision IN ('match','not_learner','skip','no_fuzzy'))`,
  // Chat audit (Kundan's pack): who asked what and which look-ups ran; rows older than 30 days are removed
  `CREATE TABLE IF NOT EXISTS chat_logs (
     id SERIAL PRIMARY KEY,
     user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
     user_name TEXT,
     question TEXT,
     reply TEXT,
     tools TEXT,
     checked BOOLEAN NOT NULL DEFAULT true,
     at TIMESTAMPTZ NOT NULL DEFAULT now()
   );
   CREATE INDEX IF NOT EXISTS chat_logs_at ON chat_logs(at);
   ALTER TABLE chat_logs ENABLE ROW LEVEL SECURITY`,
  // WhatsApp nudges (2 Dec): one AiSensy template message per learner per missed Sunday, sent when the team presses Send
  `CREATE TABLE IF NOT EXISTS nudges (
     id SERIAL PRIMARY KEY,
     learner_id INTEGER NOT NULL REFERENCES learners(id) ON DELETE CASCADE,
     batch_id INTEGER REFERENCES batches(id) ON DELETE SET NULL,
     phase TEXT,
     call_list TEXT,
     for_sunday DATE NOT NULL,
     phone TEXT,
     link TEXT,
     campaign TEXT,
     status TEXT NOT NULL CHECK (status IN ('sending','sent','failed')),
     error TEXT,
     provider_ref TEXT,
     by_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
     by_name TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     sent_at TIMESTAMPTZ
   );
   CREATE UNIQUE INDEX IF NOT EXISTS nudges_once ON nudges(learner_id, for_sunday) WHERE status IN ('sending','sent');
   CREATE INDEX IF NOT EXISTS nudges_learner ON nudges(learner_id, created_at DESC);
   ALTER TABLE nudges ENABLE ROW LEVEL SECURITY`,
  // Audit 7 Dec: one "came" rule everywhere = 1+ minute in the class (Harsh's rule). Moves only the old 20-minute
  // default; any other value an admin chose in Setup › Rules stays as it is.
  `UPDATE settings SET value = jsonb_set(value, '{attendedMinMinutes}', '1'::jsonb)
   WHERE key = 'rules' AND value->>'attendedMinMinutes' = '20'`,
  // GoSurila (9 Dec): one row with the summary of the last read, shared by every server, and a lock so only one
  // server reads GoSurila at a time. Only our own copy: nothing is written to GoSurila.
  `CREATE TABLE IF NOT EXISTS gosurila_cache (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     data JSONB,
     at TIMESTAMPTZ,
     refreshing_since TIMESTAMPTZ,
     error TEXT
   );
   ALTER TABLE gosurila_cache ENABLE ROW LEVEL SECURITY`,
  // WhatsApp scheduling (11 Dec, Sai): the people someone ticked on a call list, sent at the time they picked.
  // test_to = made in test mode (only that number gets it); a test server runs only test schedules and back.
  `CREATE TABLE IF NOT EXISTS nudge_schedules (
     id SERIAL PRIMARY KEY,
     batch_id INTEGER REFERENCES batches(id) ON DELETE CASCADE,
     call_list TEXT NOT NULL,
     learner_ids JSONB NOT NULL,
     send_at TIMESTAMPTZ NOT NULL,
     status TEXT NOT NULL CHECK (status IN ('waiting','sending','done','cancelled','failed')),
     test_to TEXT,
     result JSONB,
     by_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
     by_name TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     ran_at TIMESTAMPTZ
   );
   CREATE INDEX IF NOT EXISTS nudge_schedules_due ON nudge_schedules(status, send_at);
   ALTER TABLE nudge_schedules ENABLE ROW LEVEL SECURITY`,
  // One person sent from their own page (11 Dec): their flute, so the send works even if they are not on the list
  `ALTER TABLE nudge_schedules ADD COLUMN IF NOT EXISTS one_phase TEXT`,
  // A recording link changed for one send in the send dialog (11 Dec), kept for the scheduled time
  `ALTER TABLE nudge_schedules ADD COLUMN IF NOT EXISTS link TEXT`,
  // WhatsApp inbox (Sai, 15 Dec; from the Sales Arena handover): one chat per WhatsApp number, linked to a learner by phone
  // (NULL = not a learner). Opt-outs use the dnc table (phone:<last 10 digits>). Webhook payloads are kept 30 days.
  `CREATE TABLE IF NOT EXISTS wa_threads (
     id SERIAL PRIMARY KEY,
     phone TEXT NOT NULL UNIQUE,
     learner_id INTEGER REFERENCES learners(id) ON DELETE SET NULL,
     name TEXT,
     last_at TIMESTAMPTZ,
     last_in_at TIMESTAMPTZ,
     last_out_at TIMESTAMPTZ,
     pending_since TIMESTAMPTZ,
     preview TEXT,
     last_dir TEXT CHECK (last_dir IN ('in','out')),
     unread INTEGER NOT NULL DEFAULT 0,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now()
   );
   CREATE INDEX IF NOT EXISTS wa_threads_learner ON wa_threads(learner_id);
   ALTER TABLE wa_threads ENABLE ROW LEVEL SECURITY;
   CREATE TABLE IF NOT EXISTS wa_messages (
     id BIGSERIAL PRIMARY KEY,
     thread_id INTEGER NOT NULL REFERENCES wa_threads(id) ON DELETE CASCADE,
     provider_id TEXT UNIQUE,
     dir TEXT NOT NULL CHECK (dir IN ('in','out')),
     kind TEXT NOT NULL CHECK (kind IN ('text','template','media')),
     body TEXT,
     template_name TEXT,
     media_type TEXT,
     media_url TEXT,
     status TEXT,
     fail_reason TEXT,
     sent_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
     sent_by_name TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now()
   );
   CREATE INDEX IF NOT EXISTS wa_messages_thread ON wa_messages(thread_id, created_at);
   ALTER TABLE wa_messages ENABLE ROW LEVEL SECURITY;
   CREATE TABLE IF NOT EXISTS wa_webhook_events (
     id BIGSERIAL PRIMARY KEY,
     topic TEXT,
     payload JSONB NOT NULL,
     received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     error TEXT
   );
   ALTER TABLE wa_webhook_events ENABLE ROW LEVEL SECURITY`,
  // Masterclass analytics (meeting 17 Dec, built 18 Dec on Sai's ok): every masterclass held on Zoom (one row per
  // time it ran), who joined and when, who registered (with phone), and sales/leads imported from the Lead Sheet.
  `CREATE TABLE IF NOT EXISTS mc_webinars (
     uuid TEXT PRIMARY KEY,
     webinar_id TEXT NOT NULL,
     zoom_account TEXT NOT NULL,
     host_email TEXT,
     topic TEXT,
     kind TEXT NOT NULL,
     start_time TIMESTAMPTZ NOT NULL,
     end_time TIMESTAMPTZ,
     participants_count INTEGER,
     synced_at TIMESTAMPTZ,
     error TEXT
   );
   CREATE INDEX IF NOT EXISTS mc_webinars_start ON mc_webinars(start_time);
   ALTER TABLE mc_webinars ENABLE ROW LEVEL SECURITY;
   CREATE TABLE IF NOT EXISTS mc_participants (
     id BIGSERIAL PRIMARY KEY,
     uuid TEXT NOT NULL REFERENCES mc_webinars(uuid) ON DELETE CASCADE,
     name TEXT,
     email TEXT,
     join_time TIMESTAMPTZ,
     leave_time TIMESTAMPTZ
   );
   CREATE INDEX IF NOT EXISTS mc_participants_uuid ON mc_participants(uuid);
   ALTER TABLE mc_participants ENABLE ROW LEVEL SECURITY;
   CREATE TABLE IF NOT EXISTS mc_registrants (
     webinar_id TEXT NOT NULL,
     registrant_id TEXT NOT NULL,
     name TEXT,
     email TEXT,
     phone TEXT,
     country TEXT,
     create_time TIMESTAMPTZ,
     PRIMARY KEY (webinar_id, registrant_id)
   );
   ALTER TABLE mc_registrants ENABLE ROW LEVEL SECURITY;
   CREATE TABLE IF NOT EXISTS mc_sales (
     source_key TEXT PRIMARY KEY,
     sheet TEXT NOT NULL,
     order_id TEXT,
     name TEXT,
     email TEXT,
     phone TEXT,
     paid_on DATE,
     amount NUMERIC,
     currency TEXT,
     coupon TEXT,
     paid_via TEXT,
     product TEXT
   );
   ALTER TABLE mc_sales ENABLE ROW LEVEL SECURITY;
   CREATE TABLE IF NOT EXISTS mc_leads (
     source_key TEXT PRIMARY KEY,
     sheet TEXT NOT NULL,
     signed_up_at TEXT,
     name TEXT,
     email TEXT,
     phone TEXT,
     lead_source TEXT,
     platform TEXT,
     campaign_id TEXT,
     adset_id TEXT,
     ad_id TEXT,
     placement TEXT,
     webinar_tag TEXT,
     country TEXT
   );
   CREATE INDEX IF NOT EXISTS mc_leads_tag ON mc_leads(webinar_tag);
   ALTER TABLE mc_leads ENABLE ROW LEVEL SECURITY`,
  // All 3 lead sheets (audit 18 Dec): each sign-up's masterclass date and sign-up date, landing page; which tabs were read when
  `ALTER TABLE mc_leads ADD COLUMN IF NOT EXISTS webinar_day DATE;
   ALTER TABLE mc_leads ADD COLUMN IF NOT EXISTS signed_up_day DATE;
   ALTER TABLE mc_leads ADD COLUMN IF NOT EXISTS landing_page TEXT;
   CREATE INDEX IF NOT EXISTS mc_leads_email ON mc_leads(lower(email));
   CREATE TABLE IF NOT EXISTS mc_sheet_state (
     key TEXT PRIMARY KEY,
     label TEXT,
     rows INTEGER,
     synced_at TIMESTAMPTZ,
     error TEXT
   );
   ALTER TABLE mc_sheet_state ENABLE ROW LEVEL SECURITY;
   DELETE FROM mc_leads WHERE sheet = 'Indian Leads'`,
  // Masterclass numbers saved once per build (18 Dec: a clicked number on Vercel never opened, each click rebuilt everything)
  `CREATE TABLE IF NOT EXISTS mc_report (
     key TEXT PRIMARY KEY,
     row JSONB,
     people JSONB,
     curve JSONB,
     built_at TIMESTAMPTZ
   );
   ALTER TABLE mc_report ENABLE ROW LEVEL SECURITY;
   CREATE TABLE IF NOT EXISTS mc_upcoming (
     webinar_id TEXT PRIMARY KEY,
     kind TEXT NOT NULL,
     topic TEXT,
     start_time TIMESTAMPTZ NOT NULL,
     registrants INTEGER,
     synced_at TIMESTAMPTZ
   );
   ALTER TABLE mc_upcoming ENABLE ROW LEVEL SECURITY`,
  // Kit (email), read-only copy (Sai 19 Dec): people, tags with dates, one-off emails, who opened / clicked each
  `CREATE TABLE IF NOT EXISTS kit_people (
     id BIGINT PRIMARY KEY,
     email TEXT,
     first_name TEXT,
     state TEXT,
     created_at TIMESTAMPTZ,
     phone TEXT
   );
   CREATE INDEX IF NOT EXISTS kit_people_email ON kit_people(email);
   ALTER TABLE kit_people ENABLE ROW LEVEL SECURITY;
   CREATE TABLE IF NOT EXISTS kit_tags (
     id BIGINT NOT NULL,
     kind TEXT NOT NULL,
     name TEXT,
     created_at TIMESTAMPTZ,
     PRIMARY KEY (kind, id)
   );
   ALTER TABLE kit_tags ENABLE ROW LEVEL SECURITY;
   CREATE TABLE IF NOT EXISTS kit_people_tags (
     person_id BIGINT NOT NULL,
     tag_id BIGINT NOT NULL,
     tagged_at TIMESTAMPTZ,
     PRIMARY KEY (person_id, tag_id)
   );
   ALTER TABLE kit_people_tags ENABLE ROW LEVEL SECURITY;
   CREATE TABLE IF NOT EXISTS kit_emails (
     id BIGINT PRIMARY KEY,
     subject TEXT,
     send_at TIMESTAMPTZ,
     status TEXT,
     audience JSONB,
     recipients INTEGER,
     opened INTEGER,
     clicks INTEGER,
     unsubscribes INTEGER,
     open_rate NUMERIC,
     click_rate NUMERIC,
     from_email TEXT,
     people_at TIMESTAMPTZ
   );
   ALTER TABLE kit_emails ENABLE ROW LEVEL SECURITY;
   CREATE TABLE IF NOT EXISTS kit_opens (
     email_id BIGINT NOT NULL,
     person_id BIGINT NOT NULL,
     clicked BOOLEAN NOT NULL DEFAULT false,
     PRIMARY KEY (email_id, person_id)
   );
   CREATE INDEX IF NOT EXISTS kit_opens_person ON kit_opens(person_id);
   ALTER TABLE kit_opens ENABLE ROW LEVEL SECURITY;
   CREATE TABLE IF NOT EXISTS kit_state (
     key TEXT PRIMARY KEY,
     done_at TIMESTAMPTZ,
     error TEXT,
     info JSONB
   );
   ALTER TABLE kit_state ENABLE ROW LEVEL SECURITY`,
  // Sai 21 Dec "match everything correctly and audit": who each one-off email was SENT to, as Kit says (not a guess
  // from today's tags - those drift: 5 Dec matched 55% of Kit's count). Read once per email (a sent list doesn't change).
  `CREATE TABLE IF NOT EXISTS kit_sent (
     email_id BIGINT NOT NULL,
     person_id BIGINT NOT NULL,
     PRIMARY KEY (email_id, person_id)
   );
   CREATE INDEX IF NOT EXISTS kit_sent_person ON kit_sent(person_id);
   ALTER TABLE kit_sent ENABLE ROW LEVEL SECURITY;
   ALTER TABLE kit_emails ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ`,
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
];

async function migrate() {
  await driver.query(`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)`);
  const rows = (await driver.query(`SELECT version FROM schema_version`)).rows;
  let version = rows.length ? rows[0].version : 0;
  if (!rows.length) await driver.query(`INSERT INTO schema_version (version) VALUES (0)`);
  for (; version < MIGRATIONS.length; version++) {
    for (const stmt of MIGRATIONS[version].split(/;\s*\n/).map(s => s.trim()).filter(Boolean)) {
      await driver.query(stmt);
    }
    await driver.query(`UPDATE schema_version SET version = $1`, [version + 1]);
  }
}

/** Insert many rows in chunks: insertMany("t", ["a","b"], [[1,2],[3,4]]). */
export async function insertMany(conn, table, columns, rows, chunk = 400) {
  for (let i = 0; i < rows.length; i += chunk) {
    const part = rows.slice(i, i + chunk);
    const params = [];
    const values = part.map(r => `(${r.map(v => { params.push(v); return `$${params.length}`; }).join(",")})`);
    await conn.query(`INSERT INTO ${table} (${columns.join(",")}) VALUES ${values.join(",")}`, params);
  }
}
