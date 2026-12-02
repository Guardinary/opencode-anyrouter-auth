import assert from "node:assert/strict";
import test from "node:test";
import { createProvider } from "../lib/provider.mjs";
import { readAccount } from "../lib/accounts.mjs";

const start = Date.parse("2026-12-02T00:00:00Z");
const sid = "11111111-2222-4333-8444-555555555555";
const rt = suffix => `${sid}.${suffix.repeat(64)}`;
const user = { id: 41, quota: 500000, used_quota: 0 };
const json = (data, headers) => Response.json({ success: true, data }, { headers });
const jwt = exp => `${Buffer.from('{"alg":"HS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp, sid, sub: "41" })).toString("base64url")}.synthetic`;
const bundle = exp => ({ access_token: jwt(exp), access_expires_at: exp, token_type: "Bearer", user, session: { sid, expires_at: start / 1000 + 86400 } });
const cookie = value => `new_api_refresh=${value}; Path=/api/user/auth; HttpOnly; SameSite=Strict; Max-Age=86400`;
const loginExpiry = start / 1000 + 900;

async function fixture({ renew, beforeSave, loginCookie = cookie(rt("a")), connectInputs = {}, magpie, warmFailure = false, expireDuringWarm = false, loginMustFail = false, loginSelfDelayMs = 0 } = {}) {
  let time = start, auth, rotations = 0, bootstrapReads = 0;
  const paths = [], writes = [];
  let latestToken = jwt(loginExpiry);
  const hooks = await createProvider({ magpie, client: { auth: { set: async ({ body }) => {
    beforeSave?.(body, writes.length, ms => { time += ms; }); auth = body; writes.push(body);
  } } } }, {}, {
    now: () => time,
    async fetchImpl(url, init) {
      const u = new URL(url);
      assert.equal(u.origin, "https://anyrouter.top");
      paths.push(`${init.method} ${u.pathname}`);
      if (u.pathname === "/api/status") {
        bootstrapReads++;
        if (warmFailure && bootstrapReads === 2) throw Error("synthetic transient bootstrap failure");
        if (expireDuringWarm && bootstrapReads === 2) time = start + 86400001;
        return json({ turnstile_check: false, password_login_enabled: true, password_login_encryption_enabled: false });
      }
      if (u.pathname === "/api/user/login") return json(bundle(loginExpiry), { "set-cookie": loginCookie });
      if (u.pathname === "/api/user/auth/refresh") {
        const generation = rotations++;
        assert.equal(init.method, "POST"); assert.equal(init.redirect, "manual");
        assert.equal(init.headers.get("cookie"), `new_api_refresh=${rt(generation ? "b" : "a")}`);
        assert.equal(init.headers.get("authorization"), null);
        assert.equal(init.headers.get("x-auth-session"), sid);
        assert.equal(init.headers.get("origin"), u.origin);
        assert.equal(readAccount(auth).loginRefresh, undefined, "retire the stored token before dispatch");
        latestToken = jwt(time / 1000 + 900);
        return renew ? renew(bundle(time / 1000 + 900), init) : json(bundle(time / 1000 + 900), { "set-cookie": cookie(rt(generation ? "c" : "b")) });
      }
      assert.equal(init.headers.get("cookie"), null);
      assert.ok([`Bearer ${latestToken}`, connectInputs.usagePat && `Bearer ${connectInputs.usagePat}`].filter(Boolean).includes(init.headers.get("authorization")));
      if (u.pathname === "/api/user/checkin") return json({ enabled: true, stats: { checked_in_today: true } });
      assert.equal(u.pathname, "/api/user/self");
      if (!auth) time += loginSelfDelayMs;
      return json(user);
    },
  });
  const flow = await hooks.auth.methods[0].authorize({ username: "synthetic-user", password: "synthetic-site-password", modelKey: "sk-synthetic-key", ...connectInputs });
  const conn = await flow.callback();
  if (loginMustFail) return { loginError: conn, paths, writes, rotations: () => rotations };
  assert.equal(conn.type, "success", conn.error);
  auth = { ...conn, type: "oauth" };
  const getAuth = async () => auth;
  return { getAuth, paths, writes, replace: value => { auth = value; }, advance: (ms = 900000) => { time += ms; },
    usage: options => hooks.auth.usage(getAuth, {}, options), checkin: () => hooks.auth.checkin(getAuth),
    calls: () => hooks.auth.calls(getAuth), rotations: () => rotations };
}

test("password-created sessions rotate on demand and keep the new credential through subsequent operations", async () => {
  const h = await fixture();
  const initial = await h.getAuth();
  assert.equal(readAccount(initial).loginRefresh?.value, rt("a"));
  assert.doesNotMatch(initial.refresh, /synthetic-site-password/);
  assert.equal((await h.usage()).balance, "$1.00");
  assert.equal(h.rotations(), 0);
  h.advance();
  const [quota, checkin] = await Promise.all([h.usage(), h.checkin()]);
  assert.equal(quota.balance, "$1.00"); assert.equal(checkin.outcome, "done");
  assert.equal(h.rotations(), 1);
  assert.equal(readAccount(await h.getAuth()).loginRefresh?.value, rt("b"));
  assert.equal((await h.getAuth()).access, initial.access);
  h.advance();
  assert.equal((await h.usage()).balance, "$1.00");
  assert.equal(h.rotations(), 2);
});

test("an uncertain rotation retires that generation without retrying it", async () => {
  const h = await fixture({ renew: () => { throw Error(rt("a")); } });
  h.advance();
  assert.match((await h.usage()).error, /续期/);
  assert.equal((await h.usage()).balance, undefined);
  assert.equal(h.rotations(), 1);
  assert.equal(readAccount(await h.getAuth()).loginRefresh, undefined);
});

test("failed read-only WAF bootstrap keeps the unused RT for a later attempt", async () => {
  const h = await fixture({ warmFailure:true }); h.advance();
  assert.equal((await h.usage()).balance, undefined);
  assert.equal(h.rotations(), 0);
  assert.equal(readAccount(await h.getAuth()).loginRefresh.value, rt("a"));
  assert.equal((await h.usage()).balance, "$1.00");
  assert.equal(h.rotations(), 1);
});

test("absolute session expiry during WAF bootstrap prevents RT dispatch", async () => {
  const h = await fixture({ expireDuringWarm:true }); h.advance();
  assert.equal((await h.usage()).balance, undefined);
  assert.equal(h.rotations(), 0);
});

test("password RT expiring during self verification cannot be saved as a successful login", async () => {
  const h = await fixture({ loginCookie: cookie(rt("a")).replace("Max-Age=86400", "Max-Age=1"), loginSelfDelayMs: 1000, loginMustFail: true });
  assert.equal(h.loginError.type, "failed");
  assert.match(h.loginError.error, /续期|过期/);
  assert.equal(h.writes.length, 0);
});

test("bound PAT verification cannot turn an expired login RT into success", async () => {
  const h = await fixture({ loginCookie: cookie(rt("a")).replace("Max-Age=86400", "Max-Age=2"), loginSelfDelayMs: 1000,
    connectInputs: { usagePat: `nap_${"SyntheticFinishBinding".padEnd(43, "x")}` }, loginMustFail: true });
  assert.equal(h.loginError.type, "failed");
  assert.match(h.loginError.error, /续期|过期/);
  assert.equal(h.paths.filter(p => p === "GET /api/user/self").length, 2);
  assert.equal(h.writes.length, 0);
});

test("RT expiring during durable retirement is not dispatched", async () => {
  const h = await fixture({ beforeSave: (_body, count, advance) => { if (count === 0) advance(86400000); } });
  h.advance();
  assert.match((await h.usage()).error, /会话已过期/);
  assert.equal(h.rotations(), 0);
  assert.equal(readAccount(await h.getAuth()).loginRefresh, undefined);
});

test("without durable retirement the refresh request is not sent", async () => {
  const h = await fixture({ beforeSave: () => { throw Error("synthetic host failure"); } });
  h.advance();
  assert.match((await h.usage()).error, /保存|存储/);
  assert.equal(h.rotations(), 0);
});

test("a rotation never accepts a different owner or an unchanged refresh token", async () => {
  for (const renew of [data => json({ ...data, user: { id: 42 } }, { "set-cookie": cookie(rt("b")) }), data => json(data, { "set-cookie": cookie(rt("a")) })]) {
    const h = await fixture({ renew }); h.advance();
    assert.equal((await h.usage()).balance, undefined);
    assert.equal(h.rotations(), 1);
    assert.equal(readAccount(await h.getAuth()).loginRefresh, undefined);
  }
});

test("saving a rotated credential fails once and never replays that token", async () => {
  const h = await fixture({ beforeSave: (_body, count) => { if (count === 1) throw Error("synthetic failure after rotation"); } });
  h.advance();
  assert.match((await h.usage()).error, /保存/);
  assert.equal(h.writes.length, 1);
  assert.equal(h.rotations(), 1);
  assert.equal(readAccount(await h.getAuth()).loginRefresh, undefined);
  assert.equal((await h.usage()).balance, undefined);
  assert.equal(h.rotations(), 1);
});

test("logout during refresh discards new credentials and sends no subsequent self request", async () => {
  const h = await fixture({ renew: data => { h.replace(null); return json(data, { "set-cookie": cookie(rt("b")) }); } });
  h.advance();
  assert.equal((await h.usage()).balance, undefined);
  assert.equal(await h.getAuth(), null);
  assert.equal(h.paths.at(-1), "POST /api/user/auth/refresh");
});

test("explicit cancellation after refresh dispatch cannot resurrect the retired RT", async () => {
  const abort = new AbortController();
  const h = await fixture({ renew: (_data, init) => { abort.abort(Error("synthetic cancel after dispatch")); return Promise.reject(init.signal.reason); } });
  h.advance();
  await assert.rejects(h.usage({ signal: abort.signal }), /synthetic cancel after dispatch/);
  assert.equal(readAccount(await h.getAuth()).loginRefresh, undefined);
  assert.equal(h.rotations(), 1);
});

test("a refresh 429 does not replay and preserves the shared cooldown", async () => {
  const h = await fixture({ renew: () => new Response(null, { status: 429, headers: { "retry-after": "180" } }) });
  h.advance();
  assert.match((await h.usage()).error, /限流/);
  assert.equal((await h.usage()).balance, undefined);
  assert.equal(h.rotations(), 1);
  assert.equal(readAccount(await h.getAuth()).loginRefresh, undefined);
});

test("expired absolute session deadline never sends refresh", async () => {
  const h = await fixture();
  h.advance(86400001);
  assert.match((await h.usage()).error, /会话已过期/);
  assert.equal(h.rotations(), 0);
});

test("refreshed usage is cached under its new credentials and real deadline", async () => {
  const h = await fixture(); h.advance();
  assert.equal((await h.usage()).balance, "$1.00");
  const count = h.paths.length;
  assert.match((await h.usage()).balance, /缓存/);
  assert.equal(h.paths.length, count);
  h.advance();
  assert.equal((await h.usage()).balance, "$1.00");
  assert.equal(h.rotations(), 2);
});

test("a recent cached sample cannot prevent renewal when its JWT expires", async () => {
  const h = await fixture();
  h.advance(899000);
  assert.equal((await h.usage()).balance, "$1.00");
  const before = h.paths.length;
  h.advance(1000);
  assert.equal((await h.usage()).balance, "$1.00");
  assert.ok(h.paths.length > before);
  assert.equal(h.rotations(), 1);
});

test("a bound PAT handles check-in and billing without consuming the login's RT", async () => {
  const usagePat = `nap_${"SyntheticRefreshBinding".padEnd(43, "x")}`;
  const h = await fixture({ connectInputs: { usagePat }, magpie: { option: () => false } });
  h.advance();
  assert.equal((await h.usage()).balance, "$1.00");
  assert.equal(h.rotations(), 0);
  assert.equal(readAccount(await h.getAuth()).loginRefresh.value, rt("a"));
  assert.equal((await h.checkin()).outcome, "done");
  assert.equal(h.rotations(), 0, "a bound PAT owns check-in; the login RT stays untouched");
  assert.equal(readAccount(await h.getAuth()).loginRefresh.value, rt("a"));
  assert.equal(readAccount(await h.getAuth()).usagePat, usagePat);
});

test("disabled external sync and today's confirmed check-in do not wake up a refresh", async () => {
  const h = await fixture();
  assert.equal((await h.checkin()).outcome, "done");
  h.advance();
  assert.deepEqual(await h.calls(), { calls: [] });
  assert.equal((await h.checkin()).outcome, "done");
  assert.equal(h.rotations(), 0);
});

test("invalid or missing refresh-cookie scope fails password login without retrying", async () => {
  for (const loginCookie of [cookie(rt("a")).replace("Path=/api/user/auth", "Path=/"), cookie(rt("a")) + "; Domain=example.com", cookie(rt("a")).replace("HttpOnly;", ""), cookie(rt("a")).replace("SameSite=Strict", "SameSite=Lax"), cookie(rt("a")).replace("Max-Age=86400", "Max-Age=0"), `${cookie(rt("a"))}, ${cookie(rt("b"))}`]) {
    const h = await fixture({ loginCookie, loginMustFail: true });
    assert.equal(h.loginError.type, "failed");
    assert.match(h.loginError.error, /续期会话/);
    assert.equal(h.rotations(), 0);
  }
});
