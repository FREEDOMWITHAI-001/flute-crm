// Google Sheets reading (read-only service account): the login JWT and paging through a big tab.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { signedJwt, SheetsClient, serviceAccount } from "../server/sheets.js";

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const sa = { email: "reader@x.iam.gserviceaccount.com", key: privateKey.export({ type: "pkcs8", format: "pem" }) };

test("service account JWT is signed with the key and asks only for read-only Sheets", () => {
  const jwt = signedJwt(sa, 1_800_000_000);
  const [h, b, s] = jwt.split(".");
  assert.ok(crypto.createVerify("RSA-SHA256").update(`${h}.${b}`).verify(publicKey, Buffer.from(s, "base64url")));
  const body = JSON.parse(Buffer.from(b, "base64url").toString());
  assert.equal(body.scope, "https://www.googleapis.com/auth/spreadsheets.readonly");
  assert.equal(body.iss, sa.email);
});

test("serviceAccount reads the key JSON as is or base64; missing = not connected", () => {
  const j = JSON.stringify({ client_email: sa.email, private_key: sa.key });
  assert.equal(serviceAccount({ GOOGLE_SERVICE_ACCOUNT_JSON: j }).email, sa.email);
  assert.equal(serviceAccount({ GOOGLE_SERVICE_ACCOUNT_JSON: Buffer.from(j).toString("base64") }).email, sa.email);
  assert.equal(serviceAccount({}), null);
});

test("a big tab is read in pages until a short page; a 403 says which account to share the sheet with", async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    if (url.includes("oauth2")) return { ok: true, json: async () => ({ access_token: "t", expires_in: 3600 }) };
    calls.push(decodeURIComponent(url));
    const page = calls.length;
    const n = page === 1 ? 50_000 : 3;
    return { ok: true, json: async () => ({ values: Array.from({ length: n }, (_, i) => [`r${page}-${i}`]) }) };
  };
  const rows = await new SheetsClient(sa, fetchImpl).tabRows("ID", "Mastersheet");
  assert.equal(rows.length, 50_003);
  assert.match(calls[1], /'Mastersheet'!A50001:AZ100000/);
  const denied = async (url) => url.includes("oauth2") ? { ok: true, json: async () => ({ access_token: "t" }) } : { ok: false, status: 403, json: async () => ({ error: { message: "The caller does not have permission" } }) };
  await assert.rejects(new SheetsClient(sa, denied).tabRows("ID", "GA"), /share the sheet with reader@x\.iam\.gserviceaccount\.com/);
});
