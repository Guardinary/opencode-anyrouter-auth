import assert from "node:assert/strict";
import test from "node:test";
import { createProvider } from "../lib/provider.mjs";
import { readAccount } from "../lib/accounts.mjs";

const pat = `nap_${"SyntheticFixture".padEnd(43, "x")}`;
const modelKey = "sk-synthetic-independent-model";
const origin = "https://anyrouter.top";
const now = Date.parse("2026-11-29T18:00:00+08:00");
const reply = (data, status = 200) => Response.json(data, { status });
const profile = () => reply({ success: true, data: { id: 41, username: "synthetic-user", quota: 500000, used_quota: 0 } });

async function fixture(send, { daily, nonPatDaily = false } = {}) {
  const requests = [];
  const hooks = await createProvider({ magpie: { option: (_id, key) => key === "site-pat-today-spend" ? daily : key === "site-today-spend" && nonPatDaily } }, {}, {
    now: () => now,
    async fetchImpl(url, init) {
      const path = new URL(url).pathname;
      requests.push(path);
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "manual");
      assert.equal(init.headers.get("authorization"), `Bearer ${pat}`);
      assert.equal(init.headers.get("new-api-user"), null);
      assert.equal(init.headers.get("cookie"), null);
      return send(path);
    },
  });
  return { hooks, requests, async login(inputs) {
    const flow = await hooks.auth.methods[4].authorize(inputs);
    return typeof flow.callback === "function" ? flow.callback() : flow;
  } };
}

test("a modern PAT needs no UID or model key and reads daily spend by default", async () => {
  const f = await fixture(path => path === "/api/user/self" ? profile() : reply({ success: true, data: { page: 1, page_size: 100, total: 1, items: [{ id: 7, user_id: 41, type: 2, quota: 125000, created_at: now / 1000 }] } }));
  const result = await f.login({ accessToken: pat });
  assert.equal(result.type, "success", result.error);
  assert.deepEqual(f.requests, ["/api/user/self"]);
  assert.equal(result.uid, "anyrouter:41");
  assert.equal(result.access, "anyrouter");
  const getAuth = async () => ({ ...result, type: "oauth" });
  const saved = readAccount(await getAuth(), {}, now);
  assert.equal(saved.mode, "access-token");
  assert.equal(saved.session, "");
  assert.equal(saved.sessionState, undefined);
  const quota = await f.hooks.auth.usage(getAuth);
  assert.equal(quota.balance, "$1.00");
  assert.match(quota.windows.find(w => w.name === "今日消耗")?.display ?? "", /^\$0\.25/);
  assert.equal((await f.hooks.auth.checkin(getAuth)).outcome, "ineligible");
  assert.deepEqual(await f.hooks.auth.calls(getAuth), { calls: [] });
  assert.deepEqual(f.requests, ["/api/user/self", "/api/user/self", "/api/log/self"]);
});

test("the PAT daily toggle explicitly disables log requests without affecting balance", async () => {
  const f = await fixture(profile, { daily: false, nonPatDaily: true });
  const record = await f.login({ accessToken: pat });
  assert.equal(record.type, "success", record.error);
  const quota = await f.hooks.auth.usage(async () => ({ ...record, type: "oauth" }));
  assert.equal(quota.balance, "$1.00");
  assert.deepEqual(quota.windows.map(w => w.name), ["累计消耗", "余额"]);
  assert.deepEqual(f.requests, ["/api/user/self", "/api/user/self"]);
});

test("PAT daily spend still honors shared HTTP429 cooldown without retrying logs", async () => {
  const f = await fixture(path => path === "/api/user/self" ? profile() : new Response(null, { status: 429, headers: { "retry-after": "180" } }));
  const record = await f.login({ accessToken: pat });
  const getAuth = async () => ({ ...record, type: "oauth" });
  const quota = await f.hooks.auth.usage(getAuth);
  assert.equal(quota.balance, "$1.00");
  assert.match(quota.windows.find(w => w.name === "今日消耗")?.display ?? "", /限流.*180/);
  assert.match((await f.hooks.auth.usage(getAuth)).error ?? "", /限流.*180/);
  assert.deepEqual(f.requests, ["/api/user/self", "/api/user/self", "/api/log/self"]);
});

test("a modern PAT enforces an optional expected UID and preserves a separate model credential", async () => {
  const f = await fixture(profile);
  assert.equal((await f.login({ accessToken: pat, userId: "42", modelKey })).type, "failed");
  const accepted = await f.login({ accessToken: pat, userId: "41", modelKey });
  assert.equal(accepted.type, "success", accepted.error);
  assert.equal(accepted.access, modelKey);
  assert.deepEqual(f.requests, ["/api/user/self", "/api/user/self"]);
});

test("scope denial distinguishes profile from usage without echoing the token", async () => {
  const denied = () => reply({ success: false, code: "ACCESS_TOKEN_SCOPE_DENIED", message: pat }, 403);
  const profileDenied = await fixture(denied);
  const error = await profileDenied.login({ accessToken: pat });
  assert.equal(error.type, "failed"); assert.match(error.error, /profile:read/); assert.equal(error.error.includes(pat), false);
  const logDenied = await fixture(path => path === "/api/user/self" ? profile() : denied());
  const auth = await logDenied.login({ accessToken: pat });
  assert.equal(auth.type, "success", auth.error);
  const usage = await logDenied.hooks.auth.usage(async () => ({ ...auth, type: "oauth" }));
  assert.equal(usage.balance, "$1.00");
  assert.match(usage.windows.find(w => w.name === "今日消耗")?.display ?? "", /usage:read/);
  assert.equal(JSON.stringify(usage).includes(pat), false);
});

test("malformed modern PAT, absent legacy UID and PAT used as a model key fail without a request", async () => {
  const f = await fixture(() => assert.fail("unexpected network"));
  for (const input of [{ accessToken: "nap_masked", userId: "41" }, { accessToken: "synthetic-legacy" }, { accessToken: pat, modelKey: pat }]) {
    const result = await f.login(input);
    assert.equal(result.type, "failed");
  }
  const getAuth = async () => ({ type: "api", key: pat });
  const result = await f.hooks.auth.usage(getAuth);
  assert.equal(result.windows.length, 0);
  const loader = await f.hooks.auth.loader(getAuth);
  assert.equal((await loader.fetch(origin + "/v1/responses", { method: "POST", body: "{}" })).status, 400);
  assert.deepEqual(f.requests, []);
});

test("the official retired legacy token error directs the user to a modern PAT", async () => {
  let requests = 0;
  const hooks = await createProvider({}, {}, { fetchImpl: async (_url, init) => {
    requests++;
    assert.equal(init.headers.get("authorization"), "synthetic-legacy");
    assert.equal(init.headers.get("new-api-user"), "41");
    return reply({ success: false, code: "ACCESS_TOKEN_LEGACY_RETIRED", message: "synthetic-legacy" }, 401);
  } });
  const result = await (await hooks.auth.methods[4].authorize({ accessToken: "synthetic-legacy", userId: "41" })).callback();
  assert.equal(result.type, "failed"); assert.match(result.error, /PAT/);
  assert.equal(result.error.includes("synthetic-legacy"), false);
  assert.equal(requests, 1);
});
