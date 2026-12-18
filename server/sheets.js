// Google Sheets, READ-ONLY (Sai 18 Dec: "connect sheets"). A Google service account that the three lead sheets are shared
// with (Viewer) lets the server read them itself, every day, instead of someone downloading CSVs.
// Env: GOOGLE_SERVICE_ACCOUNT_JSON = the key file's JSON (as is, or base64). Scope: spreadsheets.readonly — it can't change a sheet.
// Or (Sai 18 Dec: "I have view access, can we use that?"): read AS SAI with his one-time sign-in -
// GOOGLE_OAUTH_CLIENT_ID + GOOGLE_OAUTH_CLIENT_SECRET + GOOGLE_OAUTH_REFRESH_TOKEN (+ GOOGLE_OAUTH_EMAIL to show who).
// The app is "Internal" (freedomwithai.com only), so the sign-in does not run out after 7 days. Same read-only scope.
import crypto from "node:crypto";
import { SHEET_TABS, importRows, rebuildReport } from "./masterclass.js";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/spreadsheets.readonly";
const PAGE_ROWS = 50_000; // big tabs (Mastersheet, 433k rows) are read in pages

export function serviceAccount(env = process.env) {
  const raw = String(env.GOOGLE_SERVICE_ACCOUNT_JSON || "").trim();
  if (!raw) return null;
  try {
    const j = JSON.parse(raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8"));
    return j.client_email && j.private_key ? { email: j.client_email, key: j.private_key } : null;
  } catch { return null; }
}
/** Sai's own sign-in (read-only), used before the service account when both are set. */
export function userLogin(env = process.env) {
  const id = String(env.GOOGLE_OAUTH_CLIENT_ID || "").trim(), secret = String(env.GOOGLE_OAUTH_CLIENT_SECRET || "").trim(), refresh = String(env.GOOGLE_OAUTH_REFRESH_TOKEN || "").trim();
  return id && secret && refresh ? { user: true, id, secret, refresh, email: String(env.GOOGLE_OAUTH_EMAIL || "the signed-in Google account").trim() } : null;
}
export const googleLogin = (env = process.env) => userLogin(env) || serviceAccount(env);
export const sheetsConfigured = (env = process.env) => !!googleLogin(env);

const b64url = b => Buffer.from(b).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

/** A signed JWT for Google's token endpoint (RS256 with the service account's key). */
export function signedJwt(sa, now = Math.floor(Date.now() / 1000)) {
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({ iss: sa.email, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 }));
  const sig = crypto.createSign("RSA-SHA256").update(`${head}.${body}`).sign(sa.key);
  return `${head}.${body}.${b64url(sig)}`;
}

export class SheetsClient {
  constructor(sa, fetchImpl = fetch) { this.sa = sa; this.fetch = fetchImpl; this.token = null; this.until = 0; }
  async auth() {
    if (this.token && Date.now() < this.until) return this.token;
    const res = await this.fetch(TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(this.sa.user
        ? { grant_type: "refresh_token", refresh_token: this.sa.refresh, client_id: this.sa.id, client_secret: this.sa.secret }
        : { grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: signedJwt(this.sa) }) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.access_token) throw new Error(`Google login failed: ${j.error_description || j.error || res.status}${this.sa.user && j.error === "invalid_grant" ? " (sign in again: node scripts/google-signin.mjs)" : ""}`);
    this.token = j.access_token;
    this.until = Date.now() + (Number(j.expires_in || 3600) - 300) * 1000;
    return this.token;
  }
  /** Every row of one tab (formatted as shown in the sheet), first row = header. */
  async tabRows(sheetId, tab) {
    const out = [];
    for (let from = 1; ; from += PAGE_ROWS) {
      const range = encodeURIComponent(`'${tab.replace(/'/g, "''")}'!A${from}:AZ${from + PAGE_ROWS - 1}`);
      const res = await this.fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${range}?valueRenderOption=FORMATTED_VALUE&majorDimension=ROWS`,
        { headers: { Authorization: `Bearer ${await this.auth()}` } });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`Sheet "${tab}": ${j.error?.message || res.status}${res.status === 403 ? (this.sa.user ? " (" + this.sa.email + " has no access to this sheet)" : " (share the sheet with " + this.sa.email + " as Viewer)") : ""}`);
      const rows = j.values || [];
      out.push(...rows);
      if (rows.length < PAGE_ROWS) break;
    }
    return out;
  }
}

let running = null;
/** Read every masterclass tab (5 sign-up tabs + 3 sales tabs) and save them. One tab failing doesn't stop the others. */
export async function syncSheets({ env = process.env, fetchImpl = fetch, only = null } = {}) {
  if (running) return running;
  const sa = googleLogin(env);
  if (!sa) return { configured: false, results: [] };
  running = (async () => {
    const client = new SheetsClient(sa, fetchImpl);
    const results = [];
    for (const spec of SHEET_TABS.filter(t => !only || only.includes(t.key))) {
      try { results.push(await importRows(spec.key, await client.tabRows(spec.sheetId, spec.tab))); }
      catch (e) {
        results.push({ tab: spec.label, error: e.message });
        const { q } = await import("./db.js");
        await q(`INSERT INTO mc_sheet_state (key, label, error) VALUES ($1,$2,$3) ON CONFLICT (key) DO UPDATE SET error = $3`, [spec.key, spec.label, e.message]).catch(() => {});
      }
    }
    if (results.some(r => !r.error)) await rebuildReport().catch(e => results.push({ tab: "saving the numbers", error: e.message }));
    return { configured: true, readsAs: sa.email, results };
  })().finally(() => { running = null; });
  return running;
}
