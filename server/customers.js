// Customers (GET /api/customers; moved out of index.js on 21 Dec so the assistant reads the same list): every paid
// (or refunded) TagMango learner, searchable, filterable and paged. With `batchId`, each row says which flute they are
// in for that batch (Straight = Phase 1, Side = Phase 2), or none. Read-only.
import { q, q1 } from "./db.js";
import * as store from "./store.js";

const idOf = v => (/^\d{1,15}$/.test(String(v ?? "").trim()) && Number(v) > 0 ? Number(v) : null);
const realDate = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(d + "T00:00:00Z").toISOString().slice(0, 10) === d;

// Region in SQL (alias "l" = learners), the same rule as match.js regionFor: a valid phone decides
// (+91 and 10 digits = India), otherwise the country; no phone and no country = unknown (NULL)
export const REGION_SQL_EXPR = `(SELECT CASE
      WHEN length(p3) >= 8 THEN CASE WHEN p3 LIKE '91%' AND length(p3) = 12 THEN 'India' ELSE 'Overseas' END
      WHEN coalesce(trim(l.country), '') <> '' THEN CASE WHEN l.country ~* '^\\s*(in|ind|india|bharat)\\s*$' THEN 'India' ELSE 'Overseas' END
      ELSE NULL END
    FROM (SELECT CASE WHEN length(p2) = 10 AND p2 ~ '^[6-9]' THEN '91' || p2 ELSE p2 END AS p3
      FROM (SELECT CASE WHEN length(p1) = 11 AND p1 LIKE '0%' THEN substr(p1, 2) ELSE p1 END AS p2
        FROM (SELECT CASE WHEN p0 LIKE '00%' THEN substr(p0, 3) ELSE p0 END AS p1
          FROM (SELECT regexp_replace(coalesce(l.phone, ''), '\\D', '', 'g') AS p0) a) b) c) d)`;
const REGION_SQL = REGION_SQL_EXPR;

// Kundan review 1 Jan F10: a payment or Zoom row whose name field holds a phone number ("98452 07716"), an email, or an
// address (a comma and a 6-digit pin code, "13, Konark Empress, ... Mumbai -400018") is not a name. The page shows
// "Name missing" with that text small under it, and the "Name missing" filter lists them. 6 on the laptop copy (1 Jan).
// A real name followed by an address with no comma ("Sridhar Vanaparthi Bangalore 560024") keeps its name.
export function nameMissing(name) {
  const s = String(name ?? "").trim();
  if (!s) return true;
  if (/^[+\d][\d\s().-]*$/.test(s) && s.replace(/\D/g, "").length >= 7) return true; // a phone number
  if (/@/.test(s)) return true; // an email
  return s.includes(",") && /(^|\D)\d{6}(\D|$)/.test(s); // an address: a comma and a pin code
}
// the same rule in SQL (alias "l" = learners), for the filter and its count
export const NAME_MISSING_SQL = `(coalesce(trim(l.name), '') = ''
  OR (trim(l.name) ~ '^[+0-9][0-9 ().-]*$' AND length(regexp_replace(l.name, '\\D', '', 'g')) >= 7)
  OR l.name LIKE '%@%'
  OR (l.name LIKE '%,%' AND l.name ~ '(^|[^0-9])[0-9]{6}([^0-9]|$)'))`;

/** One page of customers for the query-string filters (q, status, region, paidFrom, paidTo, staff, called, batchId, inBatch, type, sort, limit, offset). */
export async function listCustomers(qs = {}) {
  qs = qs || {};
  const limit = Math.min(Math.max(idOf(qs.limit) || 50, 1), 200);
  const offset = Math.max(Number.parseInt(qs.offset, 10) || 0, 0);
  const status = ["paid", "refunded"].includes(qs.status) ? qs.status : "all";
  const where = [], params = [];
  const add = (sql, v) => { params.push(v); where.push(sql.replace(/\?/g, `$${params.length}`)); };
  const text = String(qs.q || "").trim().slice(0, 100);
  if (text) add(`(l.name ILIKE ? OR l.email ILIKE ? OR l.phone ILIKE ?)`, `%${text.replace(/[\\%_]/g, c => "\\" + c)}%`);
  if (status !== "all") add(`l.status = ?`, status);
  if (["India", "Overseas"].includes(qs.region)) add(`${REGION_SQL} = ?`, qs.region);
  if (qs.region === "Unknown") where.push(`${REGION_SQL} IS NULL`);
  if (realDate(String(qs.paidFrom || ""))) add(`l.payment_date >= ?::date`, qs.paidFrom);
  if (realDate(String(qs.paidTo || ""))) add(`l.payment_date <= ?::date`, qs.paidTo);
  // Staff and test buyers (audit 7 Dec): hidden by default, like every other count; "only" lists them, "all" shows everyone
  const staffMode = ["only", "all"].includes(qs.staff) ? qs.staff : "hide";
  const staffIds = (await store.staffPeople()).map(x => x.id);
  if (staffMode !== "all") add(`${staffMode === "hide" ? "NOT " : ""}(l.id = ANY(?::int[]))`, staffIds);
  if (qs.called === "yes") where.push(`EXISTS (SELECT 1 FROM call_logs c WHERE c.learner_id = l.id)`);
  if (qs.called === "no") where.push(`NOT EXISTS (SELECT 1 FROM call_logs c WHERE c.learner_id = l.id)`);
  // In / not in the chosen batch (from its roster). Filtering needs the batch built; just showing the
  // column uses it only if it's ready, so the list itself never waits for the heavy batch model.
  const bid = idOf(qs.batchId);
  const inBatch = ["yes", "no", "Phase 1", "Phase 2"].includes(qs.inBatch) ? qs.inBatch : "any";
  // New or repeat (in the chosen batch's Straight Flute): Repeat = came to an earlier batch's Straight before
  const type = ["New", "Repeat"].includes(qs.type) ? qs.type : "all";
  const model = !bid ? null : inBatch !== "any" || type !== "all" ? await store.getBatchModel(bid) : store.readyBatchModel(bid);
  const phaseOf = new Map((model ? model.learners : []).map(l => [l.id, l.phase]));
  const typeOf = new Map((model ? model.learners.filter(l => l.phase === "Phase 1") : []).map(l => [l.id, l.type]));
  if (inBatch !== "any" && model) {
    const ids = [...phaseOf].filter(([, ph]) => inBatch === "yes" || inBatch === "no" || ph === inBatch).map(([id]) => id);
    add(`${inBatch === "no" ? "NOT " : ""}(l.id = ANY(?::int[]))`, ids);
  }
  if (type !== "all" && model) add(`l.id = ANY(?::int[])`, [...typeOf].filter(([, t]) => t === type).map(([id]) => id));
  const wNoName = where.length ? `WHERE ${where.join(" AND ")}` : "";
  if (qs.name === "missing") where.push(NAME_MISSING_SQL);
  const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const order = { oldest: "l.payment_date ASC NULLS LAST, l.id ASC", name: "lower(l.name) ASC NULLS LAST, l.id ASC" }[qs.sort] || "l.payment_date DESC NULLS LAST, l.id DESC";
  const total = (await q1(`SELECT count(*)::int AS n FROM learners l ${w}`, params)).n;
  const rows = await q(
    `SELECT l.id, l.name, l.email, l.phone, l.country, to_char(l.payment_date, 'YYYY-MM-DD') AS "paymentDate", l.status, l.platform,
            ${REGION_SQL} AS region,
            (SELECT count(*)::int FROM call_logs c WHERE c.learner_id = l.id) AS "callCount"
       FROM learners l ${w} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`, params);
  const staffSet = new Set(staffIds);
  // F10: how many of these filters' customers have no real name (the count opens them); F23: are any calls logged at all
  const nameMissingCount = (await q1(`SELECT count(*)::int AS n FROM learners l ${wNoName ? wNoName + " AND " : "WHERE "}${NAME_MISSING_SQL}`, params)).n;
  const callsLogged = (await q1(`SELECT count(*)::int AS n FROM call_logs`)).n;
  return { total, limit, offset, batchInfo: !!model, staffCount: staffIds.length, nameMissingCount, callsLogged,
    rows: rows.map(r => ({ ...r, staff: staffSet.has(r.id), nameMissing: nameMissing(r.name), batchPhase: phaseOf.get(r.id) || null, batchType: typeOf.get(r.id) || null })) };
}
