import assert from "node:assert/strict";
import test from "node:test";
import { saveAccount } from "../lib/accounts.mjs";
import { createProvider } from "../lib/provider.mjs";
import { setImmediate } from "node:timers/promises";

const start = Date.parse("2026-11-26T04:00:00Z");
const pat = `nap_${"SyntheticCache".padEnd(43, "x")}`;
const base = { mode: "access-token", site: "top", siteURL: "https://anyrouter.top", userId: "123", key: "sk-synthetic-cache", browserAccessToken: pat, loginGeneration: "synthetic-cache-login" };
const profile = (quota = 500000, headers = {}) => Response.json({ success: true, data: { id: 123, quota, used_quota: 250000 } }, { headers });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function harness(fetch, { saveError = false, extra = {} } = {}) {
  let time = start, auth = saveAccount({ ...base, ...extra }, {}, start), daily = false;
  const requests = [];
  const hooks = await createProvider({ magpie: { option: (_id, key) => key === "site-pat-today-spend" ? daily : undefined }, client: { auth: { set: async ({ body }) => { if (saveError) throw new Error("synthetic storage failure"); auth = body; } } } }, {}, { now: () => time, fetchImpl: async (url, init) => { requests.push({ path: new URL(url).pathname, init }); return fetch(url, init, requests.length); } });
  return { hooks, requests, getAuth: async () => auth, replace: value => { auth = value; }, auth: () => auth, time: value => { time = value; }, daily: value => { daily = value; } };
}

test("concurrent usage readers share one request and one independently owned result", async () => {
  const entered = deferred(), release = deferred();
  const h = await harness(async () => { entered.resolve(); await release.promise; return profile(); });
  const a = h.hooks.auth.usage(h.getAuth), b = h.hooks.auth.usage(h.getAuth);
  await entered.promise; release.resolve();
  const [first, second] = await Promise.all([a, b]);
  assert.equal(h.requests.length, 1); assert.equal(first.balance, "$1.00");
  first.windows[0].display = "synthetic mutation";
  assert.notEqual(second.windows[0].display, first.windows[0].display);
});

test("one cancelled merged reader does not cancel the surviving reader", async () => {
  const entered = deferred(), release = deferred();
  const h = await harness(async () => { entered.resolve(); await release.promise; return profile(); });
  const controller = new AbortController();
  const a = h.hooks.auth.usage(h.getAuth, {}, { signal: controller.signal });
  const b = h.hooks.auth.usage(h.getAuth);
  const rejected = assert.rejects(a, /synthetic first stopped/);
  await entered.promise; controller.abort(new Error("synthetic first stopped")); await rejected;
  try { assert.equal(h.requests[0].init.signal.aborted, false); }
  finally { release.resolve(); await b; }
  assert.equal((await b).balance, "$1.00"); assert.equal(h.requests.length, 1);
});

test("last merged cancellation aborts its owned request and cannot seed the cache", async () => {
  const entered = deferred(), release = deferred();
  const h = await harness(async (_url, _init, n) => { if (n === 1) { entered.resolve(); await release.promise; } return profile(n * 500000); });
  const controller = new AbortController();
  const pending = h.hooks.auth.usage(h.getAuth, {}, { signal: controller.signal });
  const rejected = assert.rejects(pending, { name: "AbortError" });
  await entered.promise; controller.abort(); await rejected;
  try { assert.equal(h.requests[0].init.signal.aborted, true); }
  finally { release.resolve(); }
  assert.equal((await h.hooks.auth.usage(h.getAuth)).balance, "$2.00"); assert.equal(h.requests.length, 2);
});

test("fresh cache retains the actual sampling time and expires exactly at 15 seconds", async () => {
  const h = await harness(async (_url, _init, n) => profile(n * 500000));
  assert.equal((await h.hooks.auth.usage(h.getAuth)).balance, "$1.00");
  h.time(start + 14999);
  const cached = await h.hooks.auth.usage(h.getAuth);
  assert.equal(h.requests.length, 1); assert.equal(cached.windows.find(w => w.name === "余额").balance, 1);
  assert.match(cached.windows.find(w => w.name === "余额").display, /缓存.*12:00:00/);
  h.time(start + 15000);
  assert.equal((await h.hooks.auth.usage(h.getAuth)).balance, "$2.00"); assert.equal(h.requests.length, 2);
});

test("daily option changes and Beijing midnight invalidate even a fresh 15-second PAT sample", async () => {
  const h = await harness(async url => new URL(url).pathname === "/api/log/self"
    ? Response.json({ success: true, data: { items: [], total: 0, page: 1, page_size: 100 } }) : profile());
  await h.hooks.auth.usage(h.getAuth);
  h.daily(true);
  const daily = await h.hooks.auth.usage(h.getAuth);
  assert.equal(daily.windows.length, 3);
  assert.equal(h.requests.length, 3);
  assert.match(daily.windows[2].display, /^\$0\.00/);
  const midnight = Date.parse("2026-11-26T16:00:00Z");
  h.time(midnight - 1000);
  await h.hooks.auth.usage(h.getAuth);
  assert.equal(h.requests.length, 5);
  h.time(midnight + 1000);
  const nextDay = await h.hooks.auth.usage(h.getAuth);
  assert.match(nextDay.windows[2].display, /2026-11-27/);
  assert.equal(h.requests.length, 7);
});

test("the 15-second PAT cache starts at self completion, not request start or log completion", async () => {
  const h = await harness(async (url, _init, n) => {
    if (new URL(url).pathname === "/api/log/self") {
      if (n === 2) h.time(start + 7000);
      return Response.json({ success: true, data: { items: [], total: 0, page: 1, page_size: 100 } });
    }
    if (n === 1) h.time(start + 5000);
    return profile(n === 1 ? 500000 : 1000000);
  });
  h.daily(true);
  await h.hooks.auth.usage(h.getAuth);
  h.time(start + 19999);
  const cached = await h.hooks.auth.usage(h.getAuth);
  assert.match(cached.balance, /^\$1\.00/);
  assert.match(cached.windows[1].display, /采样.*12:00:05/);
  assert.equal(h.requests.length, 2);
  h.time(start + 20000);
  const fresh = await h.hooks.auth.usage(h.getAuth);
  assert.equal(fresh.balance, "$2.00");
  assert.equal(h.requests.length, 4);
});

test("expired cached balance during shared cooldown is historical text, never a routing wallet", async () => {
  const h = await harness(async (_url, _init, n) => n === 1 ? profile() : Response.json({ success: false }, { status: 429, headers: { "retry-after": "120" } }));
  await h.hooks.auth.usage(h.getAuth); h.time(start + 15001);
  const failed = await h.hooks.auth.usage(h.getAuth);
  assert.equal(failed.balance, undefined); assert.match(failed.error, /限流/);
  assert.match(failed.windows.find(w => w.name === "余额").display, /历史.*12:00:00/);
  assert.ok(failed.windows.every(w => w.balance === undefined && w.aside === true));
  h.time(start + 20000);
  const repeated = await h.hooks.auth.usage(h.getAuth);
  assert.equal(h.requests.length, 2); assert.equal(repeated.balance, undefined);
  h.time(start + 300000);
  const expiredHistory = await h.hooks.auth.usage(h.getAuth);
  assert.equal(expiredHistory.balance, undefined);
  assert.deepEqual(expiredHistory.windows, [], "history is unavailable at the unchanged five-minute boundary");
});

test("a changed login during reading never populates the cache", async () => {
  const entered = deferred(), release = deferred();
  const changed = await harness(async (_url, _init, n) => { if (n === 1) { entered.resolve(); await release.promise; } return profile(); });
  const pending = changed.hooks.auth.usage(changed.getAuth); await entered.promise;
  changed.replace(saveAccount({ ...base, loginGeneration: "synthetic-new-login" }, {}, start)); release.resolve();
  assert.equal((await pending).balance, undefined);
  assert.equal((await changed.hooks.auth.usage(changed.getAuth)).balance, "$1.00"); assert.equal(changed.requests.length, 2);
});

test("host-only metadata changes preserve fresh cache but logout does not", async () => {
  const h = await harness(async () => profile()); await h.hooks.auth.usage(h.getAuth);
  h.replace({ ...h.auth(), hostExtension: "synthetic latest" });
  await h.hooks.auth.usage(h.getAuth); assert.equal(h.requests.length, 1);
  h.replace(null); const missing = await h.hooks.auth.usage(h.getAuth);
  assert.equal(missing.balance, undefined); assert.equal(missing.windows.length, 0); assert.equal(h.requests.length, 1);
});

test("cancellation during cache credential verification returns promptly", async () => {
  const h = await harness(async () => profile()); await h.hooks.auth.usage(h.getAuth);
  const entered = deferred(), release = deferred(), controller = new AbortController(); let reads = 0;
  const getAuth = async () => { if (++reads === 2) { entered.resolve(); await release.promise; } return h.auth(); };
  const pending = h.hooks.auth.usage(getAuth, {}, { signal: controller.signal });
  const rejected = assert.rejects(pending, /synthetic verification cancelled/);
  await entered.promise; controller.abort(new Error("synthetic verification cancelled"));
  try { assert.equal(await Promise.race([rejected.then(() => true), setImmediate().then(() => false)]), true); }
  finally { release.resolve(); await rejected; }
});

test("usage cache bounds its credential entries without leaking another login", async () => {
  const h = await harness(async () => profile()); const first = h.auth();
  await h.hooks.auth.usage(h.getAuth);
  for (let i = 1; i <= 64; i++) { h.replace(saveAccount({ ...base, loginGeneration: `synthetic-bounded-${i}` }, {}, start)); await h.hooks.auth.usage(h.getAuth); }
  assert.equal(h.requests.length, 65); h.replace(first);
  await h.hooks.auth.usage(h.getAuth); assert.equal(h.requests.length, 66);
});

test("a pre-aborted cache reader rejects without reading cached data", async () => {
  const h = await harness(async () => profile()); await h.hooks.auth.usage(h.getAuth);
  const controller = new AbortController(); controller.abort(new Error("synthetic cache cancelled"));
  await assert.rejects(h.hooks.auth.usage(h.getAuth, {}, { signal: controller.signal }), /synthetic cache cancelled/);
  assert.equal(h.requests.length, 1);
});
