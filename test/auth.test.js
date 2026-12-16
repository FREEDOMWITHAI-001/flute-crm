// Login, sessions and the first-admin bootstrap, against an in-memory Postgres (PGlite).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { initDb, db, q, q1 } from "../server/db.js";
import {
  hashPassword, verifyPassword, publicUser, ensureFirstAdmin, login, logout, loadUser, requireRole, ROLE_ACCESS
} from "../server/auth.js";

const FAKE_ENV = { ADMIN_EMAIL: "  Owner@Example.com ", ADMIN_PASSWORD: "fake-admin-pass-1", ADMIN_NAME: "Test Owner" };

/** Minimal Express-like response that records what the handler did. */
function fakeRes() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }
  };
}

async function runLoadUser(cookie) {
  const req = { headers: cookie == null ? {} : { cookie } };
  let nextArg = "not called";
  await loadUser(req, fakeRes(), e => { nextArg = e; });
  return { req, nextArg };
}

async function addUser(email, role, password = "fake-pass-xyz", active = true) {
  return q1(`INSERT INTO users (email, name, role, password_hash, active) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [email, email.split("@")[0], role, await hashPassword(password), active]);
}

async function loginOk(email, password) {
  const res = fakeRes();
  await login({ body: { email, password } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const token = res.headers["set-cookie"].split(";")[0].split("=")[1];
  return { res, token };
}

before(async () => {
  await initDb({ url: "", dataDir: ":memory:" });
});

after(async () => {
  await db().close();
});

beforeEach(async () => {
  await q(`DELETE FROM users`); // cascades to auth_sessions
});

// ---------- Password hashing ----------

test("hashPassword produces a salted scrypt string and verifyPassword accepts the right password", async () => {
  const h = await hashPassword("correct horse");
  assert.match(h, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  assert.equal(await verifyPassword("correct horse", h), true);
});

test("verifyPassword rejects a wrong password, a different-case password and an empty password", async () => {
  const h = await hashPassword("correct horse");
  assert.equal(await verifyPassword("wrong horse", h), false);
  assert.equal(await verifyPassword("Correct Horse", h), false);
  assert.equal(await verifyPassword("", h), false);
});

test("hashing the same password twice gives different hashes (random salt) that both verify", async () => {
  const a = await hashPassword("same-pass");
  const b = await hashPassword("same-pass");
  assert.notEqual(a, b);
  assert.equal(await verifyPassword("same-pass", a), true);
  assert.equal(await verifyPassword("same-pass", b), true);
});

test("verifyPassword returns false (does not throw) for missing, malformed or non-scrypt stored hashes", async () => {
  for (const stored of [null, undefined, "", "plaintext", "bcrypt$aa$bb", "scrypt$$", "scrypt$abcd$", "scrypt$abcd$ef01"]) {
    assert.equal(await verifyPassword("anything", stored), false, String(stored));
  }
});

// ---------- First-admin bootstrap ----------

test("ensureFirstAdmin creates one Admin from env with a trimmed lower-case email and a hashed password", async t => {
  t.mock.method(console, "log", () => {});
  const u = await ensureFirstAdmin(FAKE_ENV);
  assert.equal(u.email, "owner@example.com");
  assert.equal(u.name, "Test Owner");
  assert.equal(u.role, "Admin");
  assert.notEqual(u.password_hash, FAKE_ENV.ADMIN_PASSWORD);
  assert.equal(await verifyPassword(FAKE_ENV.ADMIN_PASSWORD, u.password_hash), true);
  assert.equal((await q1(`SELECT count(*)::int AS n FROM users`)).n, 1);
});

test("ensureFirstAdmin names the admin 'Admin' when ADMIN_NAME is not set", async t => {
  t.mock.method(console, "log", () => {});
  const u = await ensureFirstAdmin({ ADMIN_EMAIL: "a@example.com", ADMIN_PASSWORD: "fake-pass" });
  assert.equal(u.name, "Admin");
});

test("ensureFirstAdmin does nothing on a second run (admin is only created once)", async t => {
  t.mock.method(console, "log", () => {});
  await ensureFirstAdmin(FAKE_ENV);
  const again = await ensureFirstAdmin({ ...FAKE_ENV, ADMIN_EMAIL: "second@example.com" });
  assert.equal(again, null);
  assert.deepEqual((await q(`SELECT email FROM users`)).map(r => r.email), ["owner@example.com"]);
});

test("ensureFirstAdmin does not create an admin when any user already exists, even a non-admin", async () => {
  await addUser("viewer@example.com", "Viewer");
  assert.equal(await ensureFirstAdmin(FAKE_ENV), null);
  assert.equal((await q1(`SELECT count(*)::int AS n FROM users WHERE role = 'Admin'`)).n, 0);
});

test("ensureFirstAdmin warns and creates nobody when ADMIN_EMAIL or ADMIN_PASSWORD is missing", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  assert.equal(await ensureFirstAdmin({}), null);
  assert.equal(await ensureFirstAdmin({ ADMIN_EMAIL: "x@example.com" }), null);
  assert.equal(await ensureFirstAdmin({ ADMIN_PASSWORD: "fake-pass" }), null);
  assert.equal(warn.mock.callCount(), 3);
  assert.match(warn.mock.calls[0].arguments[0], /ADMIN_EMAIL and ADMIN_PASSWORD/);
  assert.equal((await q1(`SELECT count(*)::int AS n FROM users`)).n, 0);
});

// ---------- Login / sessions ----------

test("login with the right password sets an HttpOnly 14-day session cookie and stores the session", async () => {
  const u = await addUser("team@example.com", "Team member", "fake-team-pass");
  const { res, token } = await loginOk("team@example.com", "fake-team-pass");
  assert.match(token, /^[0-9a-f]{64}$/);
  const cookie = res.headers["set-cookie"];
  assert.match(cookie, /^fg_session=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=1209600$/);
  assert.deepEqual(res.body.user, { id: u.id, name: "team", email: "team@example.com", role: "Team member", initials: "T" });
  const s = await q1(`SELECT user_id, extract(epoch FROM expires_at - now())::int AS secs FROM auth_sessions WHERE token = $1`, [token]);
  assert.equal(s.user_id, u.id);
  assert.ok(Math.abs(s.secs - 14 * 86400) < 60, `expires in ${s.secs}s`);
});

test("login matches the email case-insensitively and ignores surrounding spaces", async () => {
  await addUser("team@example.com", "Team member", "fake-team-pass");
  const { res } = await loginOk("  TEAM@Example.COM ", "fake-team-pass");
  assert.equal(res.body.user.email, "team@example.com");
});

test("login returns 401 for a wrong password, unknown email, empty body or a deactivated user, and sets no cookie", async () => {
  await addUser("team@example.com", "Team member", "fake-team-pass");
  await addUser("gone@example.com", "Admin", "fake-gone-pass", false);
  for (const body of [
    { email: "team@example.com", password: "wrong" },
    { email: "team@example.com", password: "" },
    { email: "nobody@example.com", password: "fake-team-pass" },
    { email: "gone@example.com", password: "fake-gone-pass" },
    {},
    undefined
  ]) {
    const res = fakeRes();
    await login({ body }, res);
    assert.equal(res.statusCode, 401, JSON.stringify(body));
    assert.deepEqual(res.body, { error: "Wrong email or password" });
    assert.equal(res.headers["set-cookie"], undefined);
  }
  assert.equal((await q1(`SELECT count(*)::int AS n FROM auth_sessions`)).n, 0);
});

test("the session cookie gets the Secure flag only when COOKIE_SECURE=true", async () => {
  await addUser("team@example.com", "Team member", "fake-team-pass");
  const prev = process.env.COOKIE_SECURE;
  try {
    process.env.COOKIE_SECURE = "true";
    assert.match((await loginOk("team@example.com", "fake-team-pass")).res.headers["set-cookie"], /; Secure$/);
    process.env.COOKIE_SECURE = "false";
    assert.doesNotMatch((await loginOk("team@example.com", "fake-team-pass")).res.headers["set-cookie"], /Secure/);
  } finally {
    if (prev === undefined) delete process.env.COOKIE_SECURE; else process.env.COOKIE_SECURE = prev;
  }
});

test("loadUser attaches the signed-in user for a valid session cookie, among other cookies", async () => {
  const u = await addUser("team@example.com", "Team member", "fake-team-pass");
  const { token } = await loginOk("team@example.com", "fake-team-pass");
  const { req, nextArg } = await runLoadUser(`theme=dark; fg_session=${token}; other=1`);
  assert.equal(nextArg, undefined);
  assert.equal(req.user.id, u.id);
  assert.equal(req.user.role, "Team member");
});

test("loadUser leaves req.user unset (but still continues) for no cookie or an unknown token", async () => {
  for (const cookie of [null, "", "theme=dark", "fg_session=deadbeef"]) {
    const { req, nextArg } = await runLoadUser(cookie);
    assert.equal(nextArg, undefined, String(cookie));
    assert.equal(req.user, undefined, String(cookie));
  }
});

test("an expired session no longer signs the user in", async () => {
  await addUser("team@example.com", "Team member", "fake-team-pass");
  const { token } = await loginOk("team@example.com", "fake-team-pass");
  await q(`UPDATE auth_sessions SET expires_at = now() - interval '1 minute' WHERE token = $1`, [token]);
  const { req } = await runLoadUser(`fg_session=${token}`);
  assert.equal(req.user, undefined);
});

test("deactivating a user ends their existing sessions", async () => {
  const u = await addUser("team@example.com", "Team member", "fake-team-pass");
  const { token } = await loginOk("team@example.com", "fake-team-pass");
  await q(`UPDATE users SET active = false WHERE id = $1`, [u.id]);
  const { req } = await runLoadUser(`fg_session=${token}`);
  assert.equal(req.user, undefined);
});

test("logout deletes the session row and clears the cookie with Max-Age=0", async () => {
  await addUser("team@example.com", "Team member", "fake-team-pass");
  const { token } = await loginOk("team@example.com", "fake-team-pass");
  const res = fakeRes();
  await logout({ headers: { cookie: `fg_session=${token}` } }, res);
  assert.deepEqual(res.body, { ok: true });
  assert.match(res.headers["set-cookie"], /^fg_session=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0/);
  assert.equal(await q1(`SELECT 1 FROM auth_sessions WHERE token = $1`, [token]), null);
  assert.equal((await runLoadUser(`fg_session=${token}`)).req.user, undefined);
});

test("logout without a cookie still answers ok and clears the cookie", async () => {
  const res = fakeRes();
  await logout({ headers: {} }, res);
  assert.deepEqual(res.body, { ok: true });
  assert.match(res.headers["set-cookie"], /Max-Age=0/);
});

// One malformed cookie value (even a cookie that is not ours) must not make every /api request fail
test("a malformed unrelated cookie is ignored and doesn't break loadUser", async () => {
  const { nextArg } = await runLoadUser("other=%E0%A4%A; theme=dark");
  assert.equal(nextArg, undefined);
});

// ---------- Roles ----------

test("requireRole answers 401 when nobody is signed in", () => {
  const res = fakeRes();
  let called = false;
  requireRole("Admin")({}, res, () => { called = true; });
  assert.equal(called, false);
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.body, { error: "Please sign in" });
});

test("requireRole answers 403 for a role not in the list and lets listed roles through", () => {
  const gate = requireRole("Admin", "Viewer");
  const denied = fakeRes();
  let calls = 0;
  gate({ user: { role: "Team member" } }, denied, () => { calls++; });
  assert.equal(denied.statusCode, 403);
  assert.equal(calls, 0);
  gate({ user: { role: "Viewer" } }, fakeRes(), () => { calls++; });
  gate({ user: { role: "Admin" } }, fakeRes(), () => { calls++; });
  assert.equal(calls, 2);
});

test("requireRole() with no roles lets any signed-in user through", () => {
  let calls = 0;
  for (const role of ["Admin", "Team member", "Viewer"]) requireRole()({ user: { role } }, fakeRes(), () => { calls++; });
  assert.equal(calls, 3);
});

test("ROLE_ACCESS: only Admin reaches settings and sync; Team member gets learners+lists+WhatsApp; Viewer only overview", () => {
  assert.ok(ROLE_ACCESS.Admin.includes("settings") && ROLE_ACCESS.Admin.includes("sync"));
  assert.deepEqual(ROLE_ACCESS["Team member"], ["learners", "lists", "whatsapp"]);
  assert.deepEqual(ROLE_ACCESS.Viewer, ["overview"]);
  assert.deepEqual(Object.keys(ROLE_ACCESS).sort(), ["Admin", "Team member", "Viewer"]);
});

test("the users table refuses a role that is not Admin, Team member or Viewer", async () => {
  await assert.rejects(addUser("boss@example.com", "Superuser"));
});

test("publicUser never exposes the password hash and builds initials from the name, else the email", () => {
  const u = publicUser({ id: 7, name: "asha  rao kumar", email: "a@example.com", role: "Viewer", password_hash: "scrypt$x$y", active: true });
  assert.deepEqual(u, { id: 7, name: "asha  rao kumar", email: "a@example.com", role: "Viewer", initials: "AR" });
  assert.equal(publicUser({ id: 8, name: "", email: "zed@example.com", role: "Admin" }).initials, "Z");
});
