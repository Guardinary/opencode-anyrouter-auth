import assert from "node:assert/strict";
import test from "node:test";
import { saveAccount } from "../lib/accounts.mjs";
import { createProvider } from "../lib/provider.mjs";
import { createSiteClient } from "../lib/site-client.mjs";

const time = Date.parse("2026-11-30T09:00:00+08:00");
const siteURL = "https://anyrouter.top";
const modelKey = "sk-synthetic-checkin-model";
const pat = `nap_${"SyntheticCheckin".padEnd(43, "x")}`;
const state = (browserAccessToken = pat, mode = "access-token") => ({ mode, site: "top", siteURL, userId: "41", key: modelKey, browserAccessToken });
const reply = data => Response.json({ success: true, data });
const profile = (id = 41) => reply({ id });
const status = (checked = false) => reply({ enabled: true, stats: { checked_in_today: checked } });
const awarded = (quota_awarded = 250000, checkin_date = "2026-11-30") => reply({ quota_awarded, checkin_date });
const calls = ["GET /api/user/self", "GET /api/user/checkin", "POST /api/user/checkin"];

async function fixture(replies, account = state()) {
  let auth = saveAccount(account, {}, time);
  const requests = [], writes = [];
  const hooks = await createProvider({ client: { auth: { set: async ({ body }) => { writes.push(body); auth = body; } } } }, { quotaPerUnit: 1000000 }, {
    now: () => time,
    async fetchImpl(url, init) {
      const u = new URL(url);
      requests.push(`${init.method} ${u.pathname}`);
      assert.equal(u.origin, siteURL);
      assert.equal(u.search, "");
      assert.equal(init.redirect, "manual");
      assert.equal(init.headers.get("authorization"), `Bearer ${account.browserAccessToken}`);
      assert.equal(init.headers.get("cookie"), null);
      assert.equal(init.headers.get("new-api-user"), null);
      if (init.method === "POST") assert.deepEqual(JSON.parse(init.body), {});
      const result = replies.shift();
      assert.ok(result, "unexpected request");
      return typeof result === "function" ? result() : result;
    },
  });
  const getAuth = async () => auth;
  return { requests, writes, run: () => hooks.auth.checkin(getAuth), setAuth: newAuth => { auth = newAuth; } };
}

test("modern console check-in confirms reward and deduplicates completion on the same Beijing day", async () => {
  const h = await fixture([profile(), status(), awarded()]);
  const result = await h.run();
  assert.equal(result.outcome, "claimed");
  assert.equal(result.credit, 0.25);
  assert.deepEqual(h.requests, calls);
  assert.equal(h.writes.length, 1);
  assert.equal(JSON.parse(h.writes[0].refresh).lastCheckinDay, "2026-11-30");
  assert.equal(JSON.parse(h.writes[0].refresh).browserAccessToken, pat);
  assert.equal(h.writes[0].access, modelKey);
  assert.equal((await h.run()).outcome, "done");
  assert.deepEqual(h.requests, calls);
});

test("modern check-in trusts confirmed already-checked status without another POST", async () => {
  const h = await fixture([profile(), status(true)]);
  const result = await h.run();
  assert.equal(result.outcome, "done");
  assert.equal(result.credit, undefined);
  assert.deepEqual(h.requests, calls.slice(0, 2));
});

for (const [name, replies, outcome, count] of [
  ["wrong UID", [profile(42)], "ineligible", 1],
  ["disabled route", [profile(), Response.json({ success: false, message: "Check-in feature is not enabled" })], "inactive", 2],
  ["ambiguous status", [profile(), reply({ enabled: true })], "failed", 2],
  ["Turnstile", [profile(), status(), Response.json({ success: false, message: "Turnstile token is required" })], "captcha", 3],
  ["message-key CAPTCHA preflight", [profile(), Response.json({ success: false, message_key: "Turnstile verification failed" })], "captcha", 2],
  ["message-key CAPTCHA POST", [profile(), status(), Response.json({ success: false, message_key: "Turnstile verification failed", message: "Request failed" })], "captcha", 3],
  ["message-key disabled route", [profile(), Response.json({ success: false, message_key: "Check-in feature is not enabled" })], "inactive", 2],
  ["invalid message-key type", [profile(), status(), Response.json({ success: false, message_key: { message: "already checked" } })], "failed", 3],
  ["rate limit", [profile(), status(), new Response(null, { status: 429 })], "failed", 3],
  ["malformed reward", [profile(), status(), awarded("250000")], "failed", 3],
]) test(`modern check-in ${name} stops without recording success or switching credentials`, async () => {
  const h = await fixture(replies);
  assert.equal((await h.run()).outcome, outcome);
  assert.deepEqual(h.requests, calls.slice(0, count));
  assert.equal(h.writes.length, 0);
});

test("signing out during the modern status preflight prevents the mutation", async () => {
  const h = await fixture([profile(), () => { h.setAuth(null); return status(); }]);
  assert.equal((await h.run()).outcome, "failed");
  assert.deepEqual(h.requests, calls.slice(0, 2));
  assert.equal(h.writes.length, 0);
});

test("the check-in POST is not callable through raw Bearer requests or before self verification", async () => {
  const fetchImpl = async () => assert.fail("unverified check-in must not reach fetch");
  const op = createSiteClient({ fetchImpl, now: () => time }).openSession(state());
  try {
    await assert.rejects(op.requestRaw("/api/user/checkin", { body: {}, operation: "每日签到" }), /只支持|不支持/);
    await assert.rejects(op.signIn(), /身份/);
  } finally { op.close(); }
});

test("checked_in_today from an earlier server day fails retryably without caching Beijing today", async () => {
  let clock = Date.parse("2026-12-10T00:00:13+08:00");
  const replies = [
    profile(),
    reply({ enabled: true, stats: { checked_in_today: true, records: [{ checkin_date: "2026-12-09", quota_awarded: 250000 }] } }),
    profile(),
    reply({ enabled: true, stats: { checked_in_today: false, records: [{ checkin_date: "2026-12-09", quota_awarded: 250000 }] } }),
    awarded(250000, "2026-12-10"),
  ];
  let auth = saveAccount(state(), {}, clock);
  const requests = [], writes = [];
  const hooks = await createProvider({ client: { auth: { set: async ({ body }) => { writes.push(body); auth = body; } } } }, { quotaPerUnit: 1000000 }, {
    now: () => clock,
    async fetchImpl(url, init) {
      requests.push(`${init.method} ${new URL(url).pathname}`);
      return replies.shift();
    },
  });
  const first = await hooks.auth.checkin(async () => auth);
  assert.equal(first.outcome, "failed");
  assert.match(first.message, /2026-12-09/);
  assert.equal(writes.length, 0);
  assert.deepEqual(requests, ["GET /api/user/self", "GET /api/user/checkin"]);

  clock = Date.parse("2026-12-10T08:05:00+08:00");
  const second = await hooks.auth.checkin(async () => auth);
  assert.equal(second.outcome, "claimed");
  assert.equal(second.credit, 0.25);
  assert.equal(writes.length, 1);
  assert.equal(JSON.parse(writes[0].refresh).lastCheckinDay, "2026-12-10");
  assert.deepEqual(requests, ["GET /api/user/self", "GET /api/user/checkin", "GET /api/user/self", "GET /api/user/checkin", "POST /api/user/checkin"]);
});

test("a claimed POST dated before Beijing today is not cached as today", async () => {
  let clock = Date.parse("2026-12-10T00:00:13+08:00");
  const replies = [
    profile(),
    reply({ enabled: true, stats: { checked_in_today: false, records: [{ checkin_date: "2026-12-09", quota_awarded: 250000 }] } }),
    awarded(250000, "2026-12-09"),
    profile(),
    reply({ enabled: true, stats: { checked_in_today: false, records: [{ checkin_date: "2026-12-09", quota_awarded: 250000 }] } }),
    awarded(250000, "2026-12-10"),
  ];
  let auth = saveAccount(state(), {}, clock);
  const requests = [], writes = [];
  const hooks = await createProvider({ client: { auth: { set: async ({ body }) => { writes.push(body); auth = body; } } } }, { quotaPerUnit: 1000000 }, {
    now: () => clock,
    async fetchImpl(url, init) {
      requests.push(`${init.method} ${new URL(url).pathname}`);
      return replies.shift();
    },
  });
  const first = await hooks.auth.checkin(async () => auth);
  assert.equal(first.outcome, "claimed");
  assert.equal(writes.length, 0, "a server-day claim must not be cached as Beijing today");
  assert.deepEqual(requests, ["GET /api/user/self", "GET /api/user/checkin", "POST /api/user/checkin"]);

  clock = Date.parse("2026-12-10T08:05:00+08:00");
  const second = await hooks.auth.checkin(async () => auth);
  assert.equal(second.outcome, "claimed");
  assert.equal(writes.length, 1);
  assert.equal(JSON.parse(writes[0].refresh).lastCheckinDay, "2026-12-10");
  assert.equal(JSON.parse(writes[0].refresh).lastCheckin.checkinDate, "2026-12-10");
  assert.deepEqual(requests, ["GET /api/user/self", "GET /api/user/checkin", "POST /api/user/checkin", "GET /api/user/self", "GET /api/user/checkin", "POST /api/user/checkin"]);
});

test("checked_in_today with a same-day record confirms and caches done for the Beijing day", async () => {
  const h = await fixture([
    profile(),
    reply({ enabled: true, stats: { checked_in_today: true, records: [{ checkin_date: "2026-11-30", quota_awarded: 250000 }] } }),
  ]);
  const first = await h.run();
  assert.equal(first.outcome, "done");
  assert.equal(h.writes.length, 1);
  assert.equal(JSON.parse(h.writes[0].refresh).lastCheckinDay, "2026-11-30");
  assert.equal(JSON.parse(h.writes[0].refresh).lastCheckin.checkinDate, "2026-11-30");
  const second = await h.run();
  assert.equal(second.outcome, "done");
  assert.deepEqual(h.requests, calls.slice(0, 2));
});

test("checked_in_today without records or with malformed records does not lock out later retries", async () => {
  const h = await fixture([
    profile(),
    reply({ enabled: true, stats: { checked_in_today: true, records: [{ checkin_date: "2026-02-30" }, { checkin_date: "not-a-date" }] } }),
    profile(),
    status(false),
    awarded(250000, "2026-11-30"),
  ]);
  const first = await h.run();
  assert.equal(first.outcome, "done");
  assert.equal(h.writes.length, 0);
  const second = await h.run();
  assert.equal(second.outcome, "claimed");
  assert.equal(h.writes.length, 1);
  assert.deepEqual(h.requests, ["GET /api/user/self", "GET /api/user/checkin", "GET /api/user/self", "GET /api/user/checkin", "POST /api/user/checkin"]);
});

test("legacy persisted done state without checkinDate re-verifies instead of short-circuiting", async () => {
  const h = await fixture(
    [profile(), status(false), awarded(250000, "2026-11-30")],
    { ...state(), lastCheckinDay: "2026-11-30", lastCheckin: { outcome: "done", message: "今天已经签到。" } },
  );
  const result = await h.run();
  assert.equal(result.outcome, "claimed");
  assert.equal(result.credit, 0.25);
  assert.deepEqual(h.requests, calls);
  assert.equal(h.writes.length, 1);
});
