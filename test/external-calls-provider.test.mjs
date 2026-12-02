import assert from "node:assert/strict";
import test from "node:test";
import { readAccount, saveAccount } from "../lib/accounts.mjs";
import { createProvider } from "../lib/provider.mjs";

const now = 1800000000123, time = Math.floor(now / 1000) - 1;
const pat = `nap_${"SyntheticExternal".padEnd(43, "x")}`;
const state = (extra = {}) => ({ mode: "access-token", site: "top", siteURL: "https://anyrouter.top", apiBase: "https://anyrouter.top/v1", browserAccessToken: pat,
  userId: "123", key: "sk-synthetic-magpie", keyId: "7", session: "session=synthetic-original", loginGeneration: "synthetic-stable", ...extra });
const json = (data, headers) => Response.json({ success: true, data }, { headers });
const profile = headers => json({ id: 123, username: "alice" }, headers);
const metadata = () => json({ id: 8, user_id: 123, key: "synthetic-external" });
const item = id => ({ id, user_id: 123, type: 2, token_id: 8, created_at: time, model_name: "gpt-future", quota: 1,
  prompt_tokens: 100, completion_tokens: 20, other: '{"cache_tokens":30}', content: "private synthetic prompt" });
const page = (items, total = items.length, page = 1) => json({ items, total, page, page_size: 100 });
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
async function harness(steps, { config = {}, failSave = false, options = {}, auto = false, account = state() } = {}) {
  let auth = saveAccount(account, {}, now);
  const requests = [], writes = [];
  const hooks = await createProvider({ magpie: { option: (_id, name) => auto && name === "site-external-usage" }, client: { auth: { set: async ({ body }) => {
    writes.push(body); if (failSave) throw new Error("synthetic storage failure"); auth = body;
  } } } }, options, { now: () => now, fetchImpl: async (url, init) => {
    const target = new URL(url);
    requests.push({ path: target.pathname, query: target.searchParams, init });
    assert.equal(init.method, "GET"); assert.equal(init.body, undefined);
    assert.equal(new URL(url).origin, "https://anyrouter.top"); assert.equal(init.redirect, "manual");
    const next = steps.shift(); assert.ok(next, "unexpected extra request"); return typeof next === "function" ? next() : next;
  } });
  await hooks.config({ provider: { anyrouter: config } });
  return { hooks, requests, writes, getAuth: async () => auth, replace: a => { auth = a; }, auth: () => auth };
}

test("unconfigured external usage is a no-network empty hook even without credentials", async () => {
  const h = await harness([], { config: {} });
  assert.deepEqual(await h.hooks.auth.calls(async () => null, {}, { since: 0 }), { calls: [] });
  assert.equal(h.requests.length, 0); assert.equal(h.writes.length, 0);
});

test("pre-aborted external calls reject without reading the account or network", async () => {
  const h = await harness([]);
  const controller = new AbortController(); controller.abort(new Error("synthetic stopped"));
  await assert.rejects(h.hooks.auth.calls(() => assert.fail("no auth read"), {}, { since: 0, signal: controller.signal }), /synthetic stopped/);
  assert.equal(h.requests.length, 0);
});

const modernAccount = state({ key: "", keyId: "", browserAccessToken: pat });
const modernRow = (id, request_id, extra = {}) => ({ ...item(id), request_id, ...extra });
const modernOptions = { config: {}, auto: true, account: modernAccount };

test("modern balance-only sync uses stable hashed request identity when a display id moves", async () => {
  const requested = "synthetic.request.identity";
  const h = await harness([profile(), page([modernRow(1, requested)]), profile(), page([modernRow(2, requested)])], modernOptions);
  const first = (await h.hooks.auth.calls(h.getAuth, {}, { since: time * 1000 })).calls[0];
  const second = (await h.hooks.auth.calls(h.getAuth, {}, { since: time * 1000 })).calls[0];
  assert.equal(first.rid, second.rid);
  assert.match(first.rid, /^anyrouter:123:req:[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(first).includes(requested), false);
  assert.equal(JSON.stringify(first).includes("private synthetic prompt"), false);
  assert.equal(first.in, 70);
  assert.deepEqual(h.requests.map(r => r.path), ["/api/user/self", "/api/log/self", "/api/user/self", "/api/log/self"]);
  assert.equal(h.requests.every(r => r.init.headers.get("authorization") === `Bearer ${pat}` && !r.init.headers.has("cookie") && !r.init.headers.has("new-api-user")), true);
});

test("modern sync separates inclusive cache writes and keeps Anthropic input exclusive", async () => {
  const rows = [
    modernRow(1, "inclusive-request", { model_name: "claude-relayed", other: { cache_tokens: 30, cache_creation_tokens: 40, cache_write_tokens: 40 } }),
    modernRow(2, "overlapping-prefix", { other: { cache_tokens: 30, cache_creation_tokens: 90 } }),
    modernRow(3, "split-cache-write", { other: { usage_semantic: "anthropic", cache_tokens: 30, cache_creation_tokens: 40,
      cache_creation_tokens_5m: 25, cache_creation_tokens_1h: 30, cache_write_tokens: 55 } }),
  ];
  const h = await harness([profile(), page(rows)], modernOptions);
  const { calls } = await h.hooks.auth.calls(h.getAuth, {}, { since: time * 1000 });
  assert.deepEqual(calls.map(c => [c.in, c.cache_read, c.cache_write, c.cost]), [
    [30, 30, 40, 0.000002], [0, 30, 90, 0.000002], [100, 30, 55, 0.000002],
  ]);
});

test("modern sync rejects malformed, conflicting or ambiguous cache evidence before publishing any row", async () => {
  for (const other of [
    { cache_tokens: 30, cache_creation_tokens: null },
    { cache_tokens: 30, cache_creation_tokens: 40, cache_write_tokens: 41 },
    { cache_tokens: 30, claude: true, usage_semantic: "openai" },
    { cache_tokens: 30, cache_creation_tokens_5m: 1 },
    { cache_tokens: 101, cache_write_tokens: 1 },
    { cache_tokens: 30, claude: true, cache_creation_tokens_5m: Number.MAX_SAFE_INTEGER, cache_creation_tokens_1h: 1 },
  ]) {
    const h = await harness([profile(), page([modernRow(1, "valid-request"), modernRow(2, "invalid-request", { other })])], modernOptions);
    await assert.rejects(h.hooks.auth.calls(h.getAuth, {}, { since: time * 1000 }), /缓存/);
    assert.equal(h.writes.length, 0);
  }
});

test("modern sync fails closed on absent or repeated stable identity and with a model key", async () => {
  for (const rows of [[modernRow(1)], [modernRow(1, "duplicate-request"), modernRow(2, "duplicate-request")]]) {
    const h = await harness([profile(), page(rows)], modernOptions);
    await assert.rejects(h.hooks.auth.calls(h.getAuth, {}, { since: time * 1000 }), /request_id|重复/);
  }
  {
    const h = await harness([], { ...modernOptions, account: { ...modernAccount, key: "sk-synthetic-bound" } });
    await assert.rejects(h.hooks.auth.calls(h.getAuth, {}, { since: time * 1000 }), /仅支持/);
    assert.deepEqual(h.requests, []);
  }
});

test("modern initial sync remains bounded and a cursor older than seven days makes no request", async () => {
  const h = await harness([profile(), page([modernRow(1, "synthetic-recent-request")])], modernOptions);
  assert.equal((await h.hooks.auth.calls(h.getAuth, {}, { since: 0 })).calls.length, 1);
  await assert.rejects(h.hooks.auth.calls(h.getAuth, {}, { since: now - 7 * 86400000 - 1 }), /7 天/);
  assert.equal(h.requests.length, 2);
});

test("modern stale cursor catches up across disjoint seconds, including an empty window", async () => {
  const newest = Math.floor(now / 1000), boundary = newest - 86400 + 1, since = (boundary - 86402) * 1000 + 1;
  const h = await harness([
    profile(), page([modernRow(1, "boundary-inclusive", { created_at: boundary })]), page([]),
    page([modernRow(1, "after-cursor-second", { created_at: boundary - 86401 }), modernRow(2, "before-cursor-ms", { created_at: boundary - 86402 })]),
  ], modernOptions);
  const { calls } = await h.hooks.auth.calls(h.getAuth, {}, { since });
  assert.deepEqual(calls.map(c => c.t), [boundary * 1000, (boundary - 86401) * 1000]);
  assert.deepEqual(h.requests.slice(1).map(r => [r.query.get("p"), Number(r.query.get("start_timestamp")), Number(r.query.get("end_timestamp"))]), [
    ["1", boundary, newest], ["1", boundary - 86400, boundary - 1], ["1", boundary - 86402, boundary - 86401],
  ]);
});

test("modern catch-up refuses partial import on later 429 and keeps the shared cooldown", async () => {
  const h = await harness([profile(), page([modernRow(1, "newer-valid-row")]), new Response(null, { status: 429 })], modernOptions);
  const since = now - 2 * 86400000;
  await assert.rejects(h.hooks.auth.calls(h.getAuth, {}, { since }), /限流/);
  await assert.rejects(h.hooks.auth.calls(h.getAuth, {}, { since }), /限流/);
  assert.deepEqual(h.requests.map(r => r.path), ["/api/user/self", "/api/log/self", "/api/log/self"]);
});

test("modern catch-up accepts the exact seven-day limit even when all windows are empty", async () => {
  const h = await harness([profile(), ...Array.from({ length: 7 }, () => page([]))], modernOptions);
  assert.deepEqual(await h.hooks.auth.calls(h.getAuth, {}, { since: now - 7 * 86400000 }), { calls: [] });
  assert.equal(h.requests.length, 8);
});

test("modern catch-up rejects a repeated stable request ID across otherwise complete windows", async () => {
  const rows = [modernRow(1, "duplicate-across-windows"), modernRow(1, "duplicate-across-windows", { created_at: time - 86400 })];
  const h = await harness([profile(), ...rows.map(row => page([row]))], modernOptions);
  await assert.rejects(h.hooks.auth.calls(h.getAuth, {}, { since: (time - 86400) * 1000 }), /ID 重复/);
  assert.equal(h.requests.length, 3);
});

test("modern catch-up shares one twenty-page budget across windows", async () => {
  const rows = Array.from({ length: 1900 }, (_, i) => modernRow(i + 1, `synthetic-catchup-${i}`));
  const pages = Array.from({ length: 19 }, (_, i) => page(rows.slice(i * 100, (i + 1) * 100), 1900, i + 1));
  const older = Array.from({ length: 100 }, (_, i) => modernRow(i + 1, `synthetic-older-${i}`, { created_at: time - 86400 }));
  const h = await harness([profile(), ...pages, page(older, 101)], modernOptions);
  await assert.rejects(h.hooks.auth.calls(h.getAuth, {}, { since: now - 2 * 86400000 }), /20 页/);
  assert.equal(h.requests.length, 21);
});

test("modern catch-up stops after the first page when advertised totals cannot fit the budget", async () => {
  const rows = Array.from({ length: 100 }, (_, i) => modernRow(i + 1, `synthetic-dense-${i}`));
  const h = await harness([profile(), page(rows, 2000)], modernOptions);
  await assert.rejects(h.hooks.auth.calls(h.getAuth, {}, { since: now - 2 * 86400000 }), /20 页/);
  assert.equal(h.requests.length, 2);
});

test("native API-key-only login cannot import console calls or leak model credentials into site requests", async () => {
  const h = await harness([], { auto: true }); h.replace({ type: "api", key: "sk-synthetic-magpie" });
  await assert.rejects(h.hooks.auth.calls(h.getAuth, {}, { since: 0 }));
  assert.equal(h.requests.length, 0);
});
