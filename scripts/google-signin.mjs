// One-time Google sign-in so the server can read the lead sheets AS YOU (read-only), Sai 18 Dec.
// Usage: node scripts/google-signin.mjs path/to/client_secret_....json
// Opens nothing itself: it prints a link; open it, pick your freedomwithai.com account and click Allow.
// Google sends you back to this laptop (127.0.0.1), the script swaps the code for a long-lasting read permission
// and writes GOOGLE_OAUTH_CLIENT_ID / _SECRET / _REFRESH_TOKEN / _EMAIL into .env. Nothing is printed.
import fs from "node:fs";
import http from "node:http";
import crypto from "node:crypto";

const file = process.argv[2];
if (!file) { console.error("usage: node scripts/google-signin.mjs client_secret_....json"); process.exit(1); }
const c = Object.values(JSON.parse(fs.readFileSync(file, "utf8")))[0];
const PORT = 3098, REDIRECT = `http://127.0.0.1:${PORT}/`;
const SCOPE = "openid email https://www.googleapis.com/auth/spreadsheets.readonly";
const b64url = b => b.toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
const verifier = b64url(crypto.randomBytes(32)), state = b64url(crypto.randomBytes(12));
const url = "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({
  client_id: c.client_id, redirect_uri: REDIRECT, response_type: "code", scope: SCOPE, access_type: "offline", prompt: "consent",
  state, code_challenge: b64url(crypto.createHash("sha256").update(verifier).digest()), code_challenge_method: "S256",
});

function saveEnv(vals) {
  const path = ".env";
  let s = fs.existsSync(path) ? fs.readFileSync(path, "utf8") : "";
  for (const [k, v] of Object.entries(vals)) {
    const line = `${k}=${v}`;
    s = new RegExp(`^${k}=.*$`, "m").test(s) ? s.replace(new RegExp(`^${k}=.*$`, "m"), line) : s.replace(/\n*$/, "\n") + line + "\n";
  }
  fs.writeFileSync(path, s);
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, REDIRECT);
  if (!u.searchParams.get("code") && !u.searchParams.get("error")) { res.writeHead(404).end(); return; }
  const done = (msg, ok) => { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<p style="font:16px sans-serif">${msg}</p>`); console.log(msg); server.close(); process.exitCode = ok ? 0 : 1; };
  if (u.searchParams.get("state") !== state) return done("Sign-in did not match (state). Run the script again.", false);
  if (u.searchParams.get("error")) return done("Google said: " + u.searchParams.get("error"), false);
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: u.searchParams.get("code"), redirect_uri: REDIRECT, client_id: c.client_id, client_secret: c.client_secret, code_verifier: verifier }) });
  const j = await r.json().catch(() => ({}));
  if (!j.refresh_token) return done("No long-lasting permission came back (" + (j.error_description || j.error || r.status) + "). Run the script again.", false);
  let email = "";
  try { email = JSON.parse(Buffer.from(String(j.id_token).split(".")[1], "base64").toString("utf8")).email || ""; } catch {}
  saveEnv({ GOOGLE_OAUTH_CLIENT_ID: c.client_id, GOOGLE_OAUTH_CLIENT_SECRET: c.client_secret, GOOGLE_OAUTH_REFRESH_TOKEN: j.refresh_token, GOOGLE_OAUTH_EMAIL: email });
  done(`Done: the CRM can now read the sheets as ${email || "you"} (read-only). You can close this tab.`, true);
});
server.listen(PORT, "127.0.0.1", () => { console.log("Open this link and click Allow:\n" + url); });
