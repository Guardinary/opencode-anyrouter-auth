import assert from "node:assert/strict";
import test from "node:test";
import { accountCapabilities, readAccount, saveAccount } from "../lib/accounts.mjs";
import { createProvider } from "../lib/provider.mjs";

const now = Date.parse("2026-12-03T09:00:00+08:00");
const pat = `nap_${"SyntheticPatCheckin".padEnd(43, "x")}`;
const jwt = `${Buffer.from('{"alg":"HS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp: now / 1000 + 900, sub: "41", sid: "11111111-2222-4333-8444-555555555555" })).toString("base64url")}.synthetic`;
const user = { id: 41, quota: 500000, used_quota: 0 };
const reply = (data, status = 200) => Response.json({ success: true, data }, { status });
const denied = (scope, status = 403) => Response.json({ success: false, code: "ACCESS_TOKEN_SCOPE_DENIED", message: `scope ${scope}` }, { status });
const checked = () => reply({ enabled: true, stats: { checked_in_today: false } });
const awarded = () => reply({ quota_awarded: 250000, checkin_date: "2026-12-03" });

function account(mode, extra = {}) {
  return saveAccount({ mode, site: "top", siteURL: "https://anyrouter.top", userId: "41", key: "", ...extra }, {}, now);
}

async function harness(record, handler) {
  let auth = record;
  const requests = [], writes = [];
  const hooks = await createProvider({ client: { auth: { set: async ({ body }) => { auth = body; writes.push(body); } } } }, { quotaPerUnit: 1000000 }, {
    now: () => now,
    async fetchImpl(url, init) {
      const u = new URL(url);
      requests.push({ method: init.method, path: u.pathname, authorization: init.headers.get("authorization") });
      assert.equal(u.origin, "https://anyrouter.top");
      assert.equal(init.headers.get("cookie"), null);
      assert.equal(init.headers.get("new-api-user"), null);
      return handler(u.pathname, init);
    },
  });
  return { hooks, requests, writes, getAuth: async () => auth };
}

test("a PAT-only account can check in with wallet scopes and persists the confirmed day", async () => {
  const h = await harness(account("access-token", { browserAccessToken: pat }), (path, init) => {
    if (path === "/api/user/self") return reply(user);
    if (path === "/api/user/checkin") return init.method === "GET" ? checked() : awarded();
    return reply({});
  });
  const result = await h.hooks.auth.checkin(h.getAuth);
  assert.equal(result.outcome, "claimed");
  assert.equal(result.credit, 0.25);
  assert.deepEqual(h.requests, [
    { method: "GET", path: "/api/user/self", authorization: `Bearer ${pat}` },
    { method: "GET", path: "/api/user/checkin", authorization: `Bearer ${pat}` },
    { method: "POST", path: "/api/user/checkin", authorization: `Bearer ${pat}` },
  ]);
  assert.equal(JSON.parse(h.writes.at(-1).refresh).lastCheckinDay, "2026-12-03");
  assert.equal(readAccount(h.writes.at(-1)).browserAccessToken, pat);
});

test("PAT check-in reports missing wallet read/write scopes without a partial POST", async () => {
  for (const step of ["read", "write"]) {
    const h = await harness(account("access-token", { browserAccessToken: pat }), (path, init) => {
      if (path === "/api/user/self") return reply(user);
      if (path === "/api/user/checkin") {
        if (step === "read") return denied("wallet:read");
        return init.method === "GET" ? checked() : denied("wallet:write");
      }
      return reply({});
    });
    const result = await h.hooks.auth.checkin(h.getAuth);
    assert.equal(result.outcome, "ineligible");
    assert.match(result.message, new RegExp(`wallet:${step}`));
    assert.deepEqual(h.requests.map(r => r.method), step === "read" ? ["GET", "GET"] : ["GET", "GET", "POST"]);
    assert.equal(h.writes.length, 0);
  }
});

test("an OAuth account prefers a bound PAT for check-in", async () => {
  const h = await harness(account("github", { browserAccessToken: jwt, usagePat: pat }), (path, init) => {
    if (path === "/api/user/self") return reply(user);
    if (path === "/api/user/checkin") return init.method === "GET" ? checked() : awarded();
    return reply({});
  });
  const result = await h.hooks.auth.checkin(h.getAuth);
  assert.equal(result.outcome, "claimed");
  assert.deepEqual(h.requests.map(r => r.authorization), [`Bearer ${pat}`, `Bearer ${pat}`, `Bearer ${pat}`]);
  assert.equal(readAccount(h.writes.at(-1)).usagePat, pat);
});

test("an OAuth account falls back to its login session only on a missing wallet scope", async () => {
  const h = await harness(account("github", { browserAccessToken: jwt, usagePat: pat }), (path, init) => {
    if (path === "/api/user/self") return reply(user);
    if (path === "/api/user/checkin") {
      if (init.headers.get("authorization") === `Bearer ${pat}`) return denied("wallet:read");
      return init.method === "GET" ? checked() : awarded();
    }
    return reply({});
  });
  const result = await h.hooks.auth.checkin(h.getAuth);
  assert.equal(result.outcome, "claimed");
  assert.deepEqual(h.requests.map(r => [r.method, r.authorization]), [
    ["GET", `Bearer ${pat}`], ["GET", `Bearer ${pat}`], ["GET", `Bearer ${jwt}`],
    ["GET", `Bearer ${jwt}`], ["POST", `Bearer ${jwt}`],
  ]);
  assert.equal(readAccount(h.writes.at(-1)).browserAccessToken, jwt);
});

test("capabilities expose check-in for PAT and bound-PAT accounts but never for model-key-only", () => {
  assert.deepEqual(accountCapabilities(readAccount(account("access-token", { browserAccessToken: pat }))), { inference: false, usage: true, checkin: true });
  assert.deepEqual(accountCapabilities(readAccount(account("github", { browserAccessToken: jwt, usagePat: pat }))), { inference: false, usage: true, checkin: true });
  assert.deepEqual(accountCapabilities(readAccount(account("api-key", { key: "sk-synthetic" }))), { inference: true, usage: false, checkin: false });
});
