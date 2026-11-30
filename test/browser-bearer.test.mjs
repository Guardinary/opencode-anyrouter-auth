import assert from "node:assert/strict";
import test from "node:test";
import { createProvider } from "../lib/provider.mjs";
import { parseSessionHandoff, createSiteClient } from "../lib/site-client.mjs";
import { accountCapabilities, readAccount } from "../lib/accounts.mjs";

const origin = "https://anyrouter.top";
const token = "synthetic.browser.access-token";
const modelKey = "sk-synthetic-separate-model";
const request = `curl '${origin}/api/user/self' \\\n  -H 'authorization: Bearer ${token}' \\\n  -b 'synthetic_refresh=private-synthetic-refresh'`;
const profile = (id = 41) => Response.json({ success: true, data: { id, username: "fixture-user", quota: 500000, used_quota: 0 } });

const now = Date.parse("2026-11-29T18:00:00+08:00");
const beijingMidnight = Date.parse("2026-11-29T00:00:00+08:00") / 1000;
const row = (id, overrides = {}) => ({ id, user_id: 41, created_at: beijingMidnight, type: 2, quota: 2500, ...overrides });
const page = (p, total, items) => Response.json({ success: true, data: { page: p, page_size: 100, total, items } });

async function fixture({ self = profile, todaySpend = false, logs } = {}) {
  let auth;
  const requests = [];
  const hooks = await createProvider({ magpie: { option: (_id, option) => option === "site-today-spend" ? todaySpend : true }, client: { auth: { set: async ({ body }) => { auth = body; } } } }, {}, {
    now: () => now,
    fetchImpl: async (url, init) => {
      const parsed = new URL(url), path = parsed.pathname;
      requests.push({ path, init });
      if (path === "/api/log/self" && logs) {
        assert.equal(init.method, "GET");
        assert.equal(init.headers.get("authorization"), `Bearer ${token}`);
        assert.equal(init.headers.get("new-api-user"), null);
        assert.equal(init.headers.get("cookie"), null);
        assert.equal(init.redirect, "manual");
        assert.equal(parsed.searchParams.get("type"), "2");
        assert.equal(parsed.searchParams.get("start_timestamp"), String(beijingMidnight));
        assert.equal(parsed.searchParams.get("end_timestamp"), String(now / 1000));
        assert.equal(parsed.searchParams.get("page_size"), "100");
        return logs(Number(parsed.searchParams.get("p")), init.signal);
      }
      if (path === "/api/user/self") {
        assert.equal(init.method, "GET");
        assert.equal(init.headers.get("authorization"), `Bearer ${token}`);
        assert.equal(init.headers.get("new-api-user"), null);
        assert.equal(init.headers.get("cookie"), null);
        assert.equal(init.redirect, "manual");
        return self();
      }
      assert.equal(path, "/v1/responses");
      assert.equal(init.headers.get("authorization"), `Bearer ${modelKey}`);
      assert.equal(init.headers.get("cookie"), null);
      return Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "fixture reply" }] }] });
    },
  });
  return { requests, hooks, getAuth: async () => auth, async login(value = request, inputs = {}) {
    const flow = await hooks.auth.methods[0].authorize(inputs);
    const result = await flow.callback(value);
    if (result.type === "success") auth = { ...result, type: "oauth" };
    return result;
  } };
}

test("fresh browser Bearer handoff binds to server UID, not browser refresh Cookie", async () => {
  const f = await fixture();
  const result = await f.login(request, { modelKey });
  assert.equal(result.type, "success", result.error);
  assert.equal(result.uid, "anyrouter:41");
  assert.equal(result.access, modelKey);
  assert.doesNotMatch(result.refresh, /synthetic_refresh|private-synthetic-refresh/);
  const account = readAccount(await f.getAuth());
  assert.equal(account.browserAccessToken, token);
  assert.equal(accountCapabilities(account).checkin, false);
  assert.equal((await f.hooks.auth.checkin(f.getAuth)).outcome, "ineligible");
  await assert.rejects(f.hooks.auth.calls(f.getAuth), /仅支持|无模型 Key/);
  const usage = await f.hooks.auth.usage(f.getAuth);
  assert.equal(usage.balance, "$1.00");
  assert.equal(usage.windows.length, 2);
  const model = await f.hooks.auth.loader(f.getAuth);
  assert.equal((await model.fetch(`${origin}/v1/responses`, { method: "POST", body: "{}" })).status, 200);
  assert.deepEqual(f.requests.map(r => r.path), ["/api/user/self", "/api/user/self", "/v1/responses"]);
});

test("opt-in Bearer daily spend reads all consumption pages, skips stat and caches the result", async () => {
  const f = await fixture({ todaySpend: true, logs: p => page(p, 101, p === 1 ? Array.from({ length: 100 }, (_, i) => row(i + 1)) : [row(101, { quota: 250000 })]) });
  assert.equal((await f.login()).type, "success");
  const usage = await f.hooks.auth.usage(f.getAuth);
  assert.equal(usage.balance, "$1.00");
  assert.match(usage.windows.find(w => w.name === "今日消耗")?.display ?? "", /^\$1\.00（消费日志汇总）.*2026-11-29/);
  assert.deepEqual(f.requests.map(r => r.path), ["/api/user/self", "/api/user/self", "/api/log/self", "/api/log/self"]);
  await f.hooks.auth.usage(f.getAuth);
  assert.equal(f.requests.length, 4);
});

for (const [name, change] of [
  ["wrong UID", { user_id: 42 }], ["missing UID", { user_id: undefined }],
  ["missing ID", { id: undefined }], ["missing timestamp", { created_at: undefined }],
  ["non-consumption row", { type: 1 }], ["future row", { created_at: now / 1000 + 1 }],
]) test(`Bearer daily spend rejects ${name} without hiding the verified balance`, async () => {
  const f = await fixture({ todaySpend: true, logs: () => page(1, 1, [row(1, change)]) });
  assert.equal((await f.login()).type, "success");
  const result = await f.hooks.auth.usage(f.getAuth);
  assert.equal(result.balance, "$1.00");
  assert.match(result.windows.find(w => w.name === "今日消耗")?.display ?? "", /^不可用/);
  assert.deepEqual(f.requests.map(r => r.path), ["/api/user/self", "/api/user/self", "/api/log/self"]);
});

test("Bearer daily spend distinguishes a genuine empty result from invalid pagination", async () => {
  for (const [logs, expected] of [
    [() => page(1, 0, []), /^\$0\.00（消费日志汇总）/],
    [() => page(1, 2001, [row(1)]), /^不可用/],
    [() => page(1, 2, [row(1)]), /^不可用/],
    [() => page(1, 2, [row(1), row(1)]), /^不可用/],
    [() => page(2, 1, [row(1)]), /^不可用/],
  ]) {
    const f = await fixture({ todaySpend: true, logs });
    assert.equal((await f.login()).type, "success");
    const result = await f.hooks.auth.usage(f.getAuth);
    assert.match(result.windows.find(w => w.name === "今日消耗")?.display ?? "", expected);
    assert.equal(f.requests.filter(r => r.path === "/api/log/self").length, 1);
  }
});

test("Bearer log 429 stops without retrying or presenting a partial sum", async () => {
  const f = await fixture({ todaySpend: true, logs: p => p === 1 ? page(1, 101, Array.from({ length: 100 }, (_, i) => row(i + 1))) : Response.json({ success: false }, { status: 429 }) });
  await f.login();
  const result = await f.hooks.auth.usage(f.getAuth);
  assert.equal(result.balance, "$1.00");
  assert.match(result.windows.find(w => w.name === "今日消耗")?.display ?? "", /^不可用.*限流/);
  assert.equal(f.requests.filter(r => r.path === "/api/log/self").length, 2);
});

test("Bearer log requests require a verified profile and a bounded canonical consumption query", async () => {
  const paths = [];
  const site = createSiteClient({ fetchImpl: async url => { paths.push(new URL(url).pathname); return profile(); } });
  const op = site.openSession({ siteURL: origin, browserAccessToken: token, userId: "41" });
  const good = `/api/log/self?p=1&page_size=100&type=2&start_timestamp=${beijingMidnight}&end_timestamp=${now / 1000}`;
  try {
    await assert.rejects(op.request(good), /校验.*身份/);
    await op.self();
    for (const bad of [good + "&user_id=42", good.replace("&type=2", "&type=1"), good.replace("p=1", "p=21"), good.replace(String(beijingMidnight), String(beijingMidnight - 86400))]) {
      await assert.rejects(op.request(bad), /只读|查询范围/);
    }
    await assert.rejects(op.request(good, { body: {} }), /只读/);
    assert.deepEqual(paths, ["/api/user/self"]);
  } finally { op.close(); }
});

test("browser Bearer handoff supports balance-only account without reading old token endpoints", async () => {
  const f = await fixture();
  const result = await f.login();
  assert.equal(result.type, "success", result.error);
  assert.equal(result.access, "anyrouter");
  assert.equal(f.requests.length, 1);
});

const dashboardPath = "/api/data/self?start_timestamp=1795951613&end_timestamp=1796038013&default_time=hour";
const dashboardRequest = request.replace("/api/user/self", dashboardPath).replace(" -H", " -X 'GET' -H") + " -H 'User-Agent: ignore-this-copied-header'";

test("Firefox dashboard cURL supplies only the session Bearer; login independently verifies self", async () => {
  const f = await fixture();
  const result = await f.login(dashboardRequest, { modelKey });
  assert.equal(result.type, "success", result.error);
  assert.equal(result.uid, "anyrouter:41");
  assert.equal(result.access, modelKey);
  assert.doesNotMatch(result.refresh, /private-synthetic-refresh|start_timestamp|ignore-this-copied-header/);
  assert.deepEqual(f.requests.map(r => r.path), ["/api/user/self"]);
  assert.notEqual(f.requests[0].init.headers.get("user-agent"), "ignore-this-copied-header");
});

test("flow dashboard cURL also verifies the supplied UID through self", async () => {
  const f = await fixture();
  const result = await f.login(dashboardRequest.replace("/api/data/self", "/api/data/flow/self") + " -H 'New-Api-User: 42'");
  assert.equal(result.type, "failed");
  assert.match(result.error, /用户 ID 不一致/);
  assert.equal(await f.getAuth(), undefined);
  assert.deepEqual(f.requests.map(r => r.path), ["/api/user/self"]);
});

test("dashboard handoff cannot import cookies, PAT, duplicate headers or another origin", async () => {
  for (const value of [
    dashboardRequest.replace(`-H 'authorization: Bearer ${token}'`, "-H 'New-Api-User: 41'"),
    dashboardRequest.replace(token, `nap_${"Synthetic".padEnd(43, "x")}`),
    dashboardRequest + ` -H 'Authorization: Bearer ${token}'`,
    dashboardRequest.replace(origin, "https://outside.invalid"),
    dashboardRequest.replace("/api/data/self", "/api/data/self/extra"),
  ]) {
    const f = await fixture();
    const result = await f.login(value);
    assert.equal(result.type, "failed");
    assert.deepEqual(f.requests, []);
  }
});

test("JSON handoff retains a supplied UID as a strict identity check", async () => {
  const f = await fixture();
  const input = JSON.stringify({ authorization: `Bearer ${token}`, userId: "42", cookie: "synthetic_refresh=ignored" });
  const result = await f.login(input);
  assert.equal(result.type, "failed"); assert.match(result.error, /用户 ID 不一致/);
  assert.equal(await f.getAuth(), undefined);
  assert.equal(f.requests.length, 1);
});

test("Bearer handoff rejects model keys, duplicate authorization, invalid UID and other destinations", () => {
  for (const value of [request.replace("Bearer " + token, `Bearer ${modelKey}`), request + ` -H 'Authorization: Bearer ${token}'`,
    request.replace(origin, "https://outside.invalid"), request.replace("/api/user/self", "/api/user/auth/refresh"),
    JSON.stringify({ authorization: `Bearer ${token}`, userId: false }),
    JSON.stringify({ authorization: `Bearer ${token}\r\nfoo` })]) assert.throws(() => parseSessionHandoff(value));
});

test("the console access token cannot also be installed as the inference key", async () => {
  const f = await fixture();
  const result = await f.login(request, { modelKey: token });
  assert.equal(result.type, "failed");
  assert.match(result.error, /模型 Key/);
  assert.equal(result.error.includes(token), false);
  assert.deepEqual(f.requests, []);
});

test("new console authorization refusal asks for a fresh self export and never invalidates the model key", async () => {
  let count = 0;
  const f = await fixture({ self: () => count++ === 0 ? profile() : Response.json({ success: false, code: "AUTH_UNAUTHORIZED", message: `Unauthorized, invalid access token ${token}` }, { status: 401 }) });
  assert.equal((await f.login(request, { modelKey })).type, "success");
  const result = await f.hooks.auth.usage(f.getAuth);
  assert.match(result.error, /重新.*(?:self|Bearer)/i);
  assert.equal(result.error.includes(token), false);
  assert.equal(result.signIn, "kept"); assert.deepEqual(result.windows, []);
  assert.equal((await f.getAuth()).access, modelKey);
  assert.equal(f.requests.length, 2);
});

test("expired JWT is rejected before handoff networking, but an unverified future JWT claim never establishes identity", async () => {
  let reads = 0;
  const jwt = exp => ["eyJhbGciOiJIUzI1NiJ9", Buffer.from(JSON.stringify({ exp, sub: "41" })).toString("base64url"), "synthetic-signature"].join(".");
  const site = createSiteClient({ now: () => now, fetchImpl: async () => { reads++; return profile(42); } });
  await assert.rejects(site.profile({ siteURL: origin, browserAccessToken: jwt(now / 1000), userId: "41" }), { kind: "reauthorize" });
  assert.equal(reads, 0);
  await assert.rejects(site.profile({ siteURL: origin, browserAccessToken: jwt(now / 1000 + 900), userId: "41" }), { kind: "identity" });
  assert.equal(reads, 1);
});

test("a browser Bearer cannot trigger credential relay to non-self paths or refresh", async () => {
  const site = createSiteClient({ fetchImpl: async () => assert.fail("must not request") });
  const account = { siteURL: origin, browserAccessToken: token, userId: "41" };
  await assert.rejects(site.request(account, "/api/user/auth/refresh", { body: {} }), /暂不支持|只读/);
  await assert.rejects(site.request(account, "/api/token/"), /暂不支持|只读/);
});

test("known WAF challenge keeps only edge cookies in the current Bearer GET, with no persisted jar", async () => {
  const cookies = [];
  const site = createSiteClient({ fetchImpl: async (_url, init) => {
    cookies.push(init.headers.get("cookie"));
    if (cookies.length === 1) return new Response("<html><script>var arg1='0123456789abcdef0123456789abcdef01234567';</script></html>", { headers: [
      ["content-type", "text/html"], ["set-cookie", "acw_tc=synthetic-edge; Path=/; Secure"], ["set-cookie", "synthetic_refresh=do-not-reuse; Path=/; HttpOnly"],
    ] });
    return profile();
  } });
  const verified = await site.profile({ siteURL: origin, browserAccessToken: token });
  assert.deepEqual(cookies.map(c => c?.split("; ").map(v => v.split("=")[0]).sort()), [undefined, ["acw_sc__v2", "acw_tc"]]);
  assert.equal(verified.account.sessionState, undefined);
  assert.equal(verified.account.session, "");
});

test("new AUTH_UNAUTHORIZED response for a legacy import points to the new export", async () => {
  const site = createSiteClient({ fetchImpl: async () => Response.json({ success: false, code: "AUTH_UNAUTHORIZED", message: "Unauthorized, invalid access token" }, { status: 401 }) });
  await assert.rejects(site.self({ siteURL: origin, session: "session=synthetic-legacy", userId: "41" }), /Bearer|self/);
});
