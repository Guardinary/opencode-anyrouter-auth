import assert from "node:assert/strict";
import test from "node:test";
import { readAccount, saveAccount, patchAccountAuth } from "../lib/accounts.mjs";
import { createProvider } from "../lib/provider.mjs";

const origin = "https://anyrouter.top";
const time = Date.parse("2026-11-24T04:00:00Z");
const pat = `nap_${"SyntheticLifecycle".padEnd(43, "x")}`;
// This branch authenticates site requests with PAT only.
const account = (extra = {}) => ({
  mode: "access-token", site: "top", siteURL: origin, apiBase: `${origin}/v1`,
  userId: "123", username: "alice", key: "sk-synthetic-model", browserAccessToken: pat,
  loginGeneration: "synthetic-login-one", ...extra,
});
const profile = () => Response.json({ success: true, data: { id: 123, quota: 500000, used_quota: 0 } });
const status = (checked = false) => Response.json({ success: true, data: { enabled: true, stats: { checked_in_today: checked } } });
const awarded = (quota = 250000) => Response.json({ success: true, data: { quota_awarded: quota, checkin_date: "2026-11-24" } });
const logEmpty = () => Response.json({ success: true, data: { items: [], total: 0, page: 1, page_size: 100 } });
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
async function harness(steps, { extra = {}, saveError = false } = {}) {
  let auth = saveAccount(account(extra), {}, time);
  const calls = [], writes = [];
  const hooks = await createProvider({ magpie: { option: (_provider, key) => key === "site-pat-today-spend" ? true : undefined }, client: { auth: { set: async ({ body }) => {
    writes.push(body);
    if (saveError) throw new Error("synthetic storage failure");
    auth = body;
  } } } }, {}, { now: () => time, fetchImpl: async (url, init) => {
    calls.push({ url: String(url), init });
    const step = steps.shift();
    assert.ok(step, `unexpected request: ${new URL(String(url)).pathname}`);
    return typeof step === "function" ? step(url, init) : step;
  } });
  return { hooks, calls, writes, getAuth: async () => auth, auth: () => auth, replace: value => { auth = value; } };
}

test("serialized usage/check-in operations share one confirmed result without concurrent writes", async () => {
  const entered = deferred(), release = deferred();
  const h = await harness([
    async () => { entered.resolve(); await release.promise; return profile(); },
    logEmpty(),
    profile(), status(), awarded(),
  ]);
  const usage = h.hooks.auth.usage(h.getAuth);
  await entered.promise;
  const checkin = h.hooks.auth.checkin(h.getAuth);
  release.resolve();
  assert.equal((await usage).balance, "$1.00");
  assert.equal((await checkin).outcome, "claimed");
  assert.deepEqual(h.calls.map(c => new URL(c.url).pathname), ["/api/user/self", "/api/log/self", "/api/user/self", "/api/user/checkin", "/api/user/checkin"]);
  assert.equal(h.calls.filter(c => c.init.method === "POST").length, 1);
  assert.equal(readAccount(h.auth()).loginGeneration, "synthetic-login-one");
});

test("confirmed check-in with a failed save makes one write attempt and never resubmits", async () => {
  const h = await harness([profile(), status(), awarded()], { saveError: true });
  const result = await h.hooks.auth.checkin(h.getAuth);
  assert.equal(result.outcome, "claimed");
  assert.match(result.message, /保存失败/);
  assert.equal(h.writes.length, 1, "a failed auth.set must not trigger a second attempt");
  assert.equal((await h.hooks.auth.checkin(h.getAuth)).outcome, "done");
  assert.equal(h.calls.length, 3);
  assert.equal(h.writes.length, 1);
});

test("pre-aborted account hooks perform no network calls", async () => {
  const h = await harness([]);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(h.hooks.auth.checkin(h.getAuth, {}, { signal: controller.signal }), { name: "AbortError" });
  await assert.rejects(h.hooks.auth.usage(h.getAuth, {}, { signal: controller.signal }), { name: "AbortError" });
  assert.equal(h.calls.length, 0);
});

test("pre-aborted check-in rejects before reading credentials, even when no account is connected", async () => {
  const h = await harness([]), controller = new AbortController();
  const reason = new Error("synthetic cancelled before credential read");
  controller.abort(reason);
  let reads = 0;
  await assert.rejects(h.hooks.auth.checkin(async () => { reads++; return null; }, {}, { signal: controller.signal }), error => error === reason);
  assert.equal(reads, 0);
  assert.equal(h.calls.length, 0);
  assert.equal(h.writes.length, 0);
});

test("check-in rechecks cancellation after reading a missing or inference-only account", async () => {
  for (const auth of [null, { type: "api", key: "sk-synthetic-cancel-checkin" }]) {
    const h = await harness([]), controller = new AbortController();
    const reason = new Error("synthetic cancelled while reading credentials");
    let reads = 0;
    await assert.rejects(h.hooks.auth.checkin(async () => {
      reads++; controller.abort(reason); return auth;
    }, {}, { signal: controller.signal }), error => error === reason);
    assert.equal(reads, 1);
    assert.equal(h.calls.length, 0);
    assert.equal(h.writes.length, 0);
  }
});

test("patching session state preserves the latest host fields and unknown refresh fields", () => {
  const original = { ...saveAccount(account({ futureConsoleSetting: { keep: true } }), {}, time), metadata: { owner: "host", extra: { preserve: true } }, hostExtension: "latest", accountId: "custom-display" };
  const updated = patchAccountAuth(original, { lastCheckinDay: "2026-11-24" }, time);
  assert.deepEqual(updated.metadata, { owner: "host", extra: { preserve: true } });
  assert.equal(updated.hostExtension, "latest");
  assert.equal(updated.accountId, "custom-display");
  assert.deepEqual(JSON.parse(updated.refresh).futureConsoleSetting, { keep: true });
  assert.equal(readAccount(updated).lastCheckinDay, "2026-11-24");
  assert.equal(readAccount(updated).browserAccessToken, pat);
});
