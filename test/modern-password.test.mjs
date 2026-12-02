import assert from "node:assert/strict";
import test from "node:test";
import { createProvider } from "../lib/provider.mjs";
import { readAccount, saveAccount } from "../lib/accounts.mjs";

const origin = "https://anyrouter.top";
const now = Date.parse("2026-11-29T12:00:00Z"), expiry = now / 1000 + 900;
const sid = "11111111-2222-4333-8444-555555555555";
const refreshToken = `${sid}.${"a".repeat(64)}`;
const token = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ exp: expiry, sid, sub: "41" })).toString("base64url")}.synthetic-signature`;
const user = { id: 41, username: "synthetic-user", quota: 500000, used_quota: 0 };
const inputs = { username: "synthetic-user", password: "synthetic-password", savePassword: "yes" };
const flags = { turnstile_check: false, password_login_enabled: true, password_login_encryption_enabled: false };
const bundle = { access_token: token, token_type: "Bearer", access_expires_at: expiry, user, session: { sid, expires_at: now / 1000 + 86400 } };
const json = (data, headers) => Response.json({ success: true, data }, { headers });
async function harness({ status = flags, login = bundle, profile = user, legacyUnauthorized = false } = {}) {
  const requests = [];
  const hooks = await createProvider({}, {}, { now: () => now, fetchImpl: async (url, init) => {
    const path = new URL(url).pathname; requests.push([path, init.method]);
    assert.equal(init.redirect, "manual");
    if (path === "/api/status") return json(status);
    if (path === "/api/user/login") {
      assert.deepEqual(JSON.parse(init.body), { username: inputs.username, password: inputs.password });
      return json(login, { "set-cookie": `new_api_refresh=${refreshToken}; Path=/api/user/auth; HttpOnly; SameSite=Strict; Max-Age=86400` });
    }
    assert.equal(path, "/api/user/self");
    if (legacyUnauthorized) return Response.json({ success: false, message: "未登录" }, { status: 401 });
    assert.equal(init.headers.get("authorization"), `Bearer ${token}`);
    assert.equal(init.headers.get("cookie"), null);
    assert.equal(init.headers.get("new-api-user"), null);
    return json(profile);
  } });
  return { hooks, requests, async connect() { return (await hooks.auth.methods[0].authorize(inputs)).callback(); } };
}

test("explicit modern password login verifies AuthBundle identity without another POST, cookie, or stored password", async () => {
  const h = await harness();
  const result = await h.connect();
  assert.equal(result.type, "success", result.error);
  assert.equal(result.uid, "anyrouter:41");
  const auth = { ...result, type: "oauth" };
  const account = readAccount(auth, {}, now);
  assert.equal(account.browserAccessToken, token);
  assert.equal(account.sessionState, undefined);
  assert.doesNotMatch(result.refresh, /synthetic-password|never-persist/);
  // Login only connects the account. A separate host check-in invocation
  // exercises authentication and check-in in modern-checkin.test.mjs.
  assert.deepEqual(h.requests, [["/api/status", "GET"], ["/api/user/login", "POST"], ["/api/user/self", "GET"]]);
});

for (const [name, status] of [["disabled", { ...flags, password_login_enabled: false }], ["encrypted", { ...flags, password_login_encryption_enabled: true }]]) {
  test(`${name} modern password login sends no password and directs the user to a browser`, async () => {
    const h = await harness({ status });
    const result = await h.connect();
    assert.equal(result.type, "failed"); assert.match(result.error, /浏览器/);
    assert.deepEqual(h.requests, [["/api/status", "GET"]]);
  });
}

test("MFA transfer and malformed modern bundles never fall back to old login or session", async () => {
  for (const login of [{ flow_token: "synthetic-flow", methods: ["2fa"] }, { ...bundle, access_expires_at: expiry - 1 }]) {
    const h = await harness({ login });
    const result = await h.connect();
    assert.equal(result.type, "failed"); assert.doesNotMatch(result.error, /synthetic-(flow|password|signature)/);
    assert.deepEqual(h.requests, [["/api/status", "GET"], ["/api/user/login", "POST"]]);
  }
});

test("AuthBundle UID must match verified self before storage", async () => {
  const h = await harness({ profile: { ...user, id: 42 } });
  const result = await h.connect(); assert.equal(result.type, "failed"); assert.match(result.error, /用户 ID 不一致/);
  assert.equal(h.requests.length, 3);
});

test("a background legacy check-in never replays saved password against a detected modern deployment", async () => {
  const h = await harness({ legacyUnauthorized: true });
  const auth = saveAccount({ mode: "password", site: "top", siteURL: origin, userId: "41", username: inputs.username, password: inputs.password, checkinEnabled: true, session: "session=synthetic-legacy" }, {}, now);
  const result = await h.hooks.auth.checkin(async () => auth);
  assert.equal(result.outcome, "ineligible"); assert.match(result.message, /新版|浏览器|rc\.52/);
  assert.deepEqual(h.requests, [], "old Cookie/password check-in must not touch the network");
});
