import assert from "node:assert/strict";
import test from "node:test";
import {
  createSiteClient,
  mergeCookies,
  quotaNumber,
  solveWafChallenge
} from "../lib/site-client.mjs";
import { inferenceHeaders } from "../lib/headers.mjs";

const json = (data, headers = {}) => new Response(JSON.stringify({ success: true, data }), {
  headers: { "content-type": "application/json", ...headers }
});
const rawJson = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json", ...headers }
});
const html = (body, headers = {}) => new Response(body, {
  headers: { "content-type": "text/html", ...headers }
});
const pat = `nap_${"SyntheticSiteClient".padEnd(43, "x")}`;
const account = extra => ({
  mode: "access-token",
  site: "top",
  siteURL: "https://anyrouter.top",
  apiBase: "https://anyrouter.top/v1",
  userId: "",
  username: "alice",
  key: "private-model-key",
  browserAccessToken: pat,
  ...extra
});
const status = (extra = {}, headers = {}) => json({
  turnstile_check: false,
  quota_per_unit: 500000,
  ...extra
}, headers);
const waf = () => html('<html><script>var arg1 = "challenge"</script></html>');
const key = { id: 7, status: 1, key: "existing-model-key", expired_time: -1, unlimited_quota: true };

function harness(steps, options = {}) {
  const calls = [];
  const client = createSiteClient({
    ...options,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      const next = steps.shift();
      assert.ok(next, "Unexpected additional site request: " + new URL(url).pathname);
      return typeof next === "function" ? next(url, init) : next;
    }
  });
  return { client, calls };
}

test("account reads are read-only and reject another user's data", async () => {
  const h = harness([
    json({ id: 123, quota: 0, used_quota: 500000 }),
    json({ id: 124, quota: 5 })
  ]);
  const state = account({ userId: "123", browserAccessToken: pat });
  assert.equal((await h.client.self(state)).quota, 0);
  await assert.rejects(h.client.self(state), /不一致/);
  assert.ok(h.calls.every(call => call.url.endsWith("/api/user/self") && call.init.method === "GET"));
  assert.equal(h.calls[0].init.headers.get("authorization"), `Bearer ${pat}`);
  assert.equal(h.calls[0].init.headers.get("new-api-user"), null);
  assert.doesNotMatch(JSON.stringify(h.calls.map(call => call.init.body)), /private-password/);
});

test("profile acquisition enriches verified identity from the Bearer self", async () => {
  const h = harness([
    json({ id: 123, username: "site-alice", email: "alice@example.test" })
  ]);
  const source = account({ userId: "123", browserAccessToken: pat });
  const result = await h.client.profile(source);
  assert.equal(result.profileVerified, true);
  assert.equal(result.account.email, "alice@example.test");
  assert.equal(result.account.username, "site-alice");
  assert.equal(h.calls.length, 1);
});

test("wrong-user profile is not a credential update", async () => {
  const h = harness([json({ id: 124, username: "bob" })]);
  const state = account({ userId: "123", browserAccessToken: pat });
  await assert.rejects(h.client.profile(state), /不一致/);
});

test("Tengine rate limiting, custom denial and security-level WAF are classified apart", async () => {
  const limited = harness([html("<html>limited</html>", { "x-tengine-error": "denied by http_ratelimit" })]);
  await assert.rejects(limited.client.status(account()), { kind: "rate-limit" });
  assert.equal(limited.calls.length, 1, "a rate limit is not a solvable JS challenge");

  const custom = harness([html("<html>denied</html>", { "x-tengine-error": "denied by http_custom" })]);
  await assert.rejects(custom.client.status(account()), { kind: "waf" });
  assert.equal(custom.calls.length, 1);

  const security = harness([html("<html>blocked</html>", { "x-tengine-error": "denied by http_security_level_rule" })]);
  await assert.rejects(security.client.status(account()), { kind: "waf" });
  assert.equal(security.calls.length, 1);

  const solvable = harness([
    html("<html><script>var arg1='0123456789abcdef0123456789abcdef01234567';</script></html>",
      { "x-tengine-error": "denied by http_custom" }),
    status()
  ]);
  const result = await solvable.client.status(account());
  assert.equal(result.data.turnstile_check, false);
  assert.equal(solvable.calls.length, 2);
  assert.equal(solvable.calls[1].init.headers.get("cookie"), "acw_sc__v2=d2c7186598ab1a508a4f6064e4fa746323ab17c6");
});

test("site operations reject API-only and unknown origins but accept the one API base", async () => {
  for (const state of [
    account({ userId: "123", session: "session=site", siteURL: "https://a-ocnfniawgw.cn-shanghai.fcapp.run" }),
    account({ userId: "123", session: "session=site", siteURL: "https://legacy.example" })
  ]) {
    const h = harness([]);
    await assert.rejects(h.client.self(state), /只支持 anyrouter\.top/);
    assert.equal(h.calls.length, 0);
  }
  const h = harness([json({ id: 123, quota: 0 })]);
  await h.client.self(account({ userId: "123", browserAccessToken: pat, apiBase: "https://anyrouter.top/v1" }));
  assert.equal(h.calls[0].url, "https://anyrouter.top/api/user/self");
});

test("cookie merging handles Expires commas, WAF rotation and scoped deletion", () => {
  const headers = new Headers();
  const future = new Date(Date.now() + 3600000).toUTCString();
  headers.append("set-cookie", `session=new; Expires=${future}; Path=/; HttpOnly`);
  headers.append("set-cookie", "acw_tc=waf; Path=/");
  headers.append("set-cookie", "old=gone; Max-Age=0; Path=/");
  assert.equal(mergeCookies("session=old; old=old", headers), "session=new; acw_tc=waf");
});

test("missing or malformed quota values are not zero", () => {
  for (const value of [null, undefined, "", " ", false, true, "not-a-number", Infinity, {}]) {
    assert.equal(quotaNumber(value), null);
  }
  assert.equal(quotaNumber("0"), 0);
  assert.equal(quotaNumber(0), 0);
  assert.equal(quotaNumber("123.5"), 123.5);
});

test("inference headers cannot be overridden by account or incoming credentials", () => {
  // AnyRouter's Claude Code path authenticates with ANTHROPIC_AUTH_TOKEN, so
  // every non-Gemini protocol carries `Authorization: Bearer`; only Gemini uses
  // its native `x-goog-api-key`.
  for (const [protocol, expectedHeader, expectedValue] of [
    ["responses", "authorization", "Bearer private-model-key"],
    ["chat", "authorization", "Bearer private-model-key"],
    ["anthropic", "authorization", "Bearer private-model-key"],
    ["gemini", "x-goog-api-key", "private-model-key"]
  ]) {
    const headers = inferenceHeaders(
      account(),
      { "x-selected-model": "native-model", cookie: "session=never-forward", authorization: "gateway-key", "new-api-user": "123" },
      protocol
    );
    assert.equal(headers.get("x-selected-model"), "native-model");
    assert.equal(headers.get("cookie"), null);
    assert.equal(headers.get("new-api-user"), null);
    assert.equal(headers.get(expectedHeader), expectedValue, protocol);
    assert.equal(["authorization", "x-api-key", "x-goog-api-key"].filter(name => headers.has(name)).length, 1, protocol);
  }
});

test("Anthropic inference headers restore the Claude Code client identity", () => {
  const headers = inferenceHeaders(account(), { "x-session-id": "s1" }, "anthropic");
  assert.equal(headers.get("authorization"), "Bearer private-model-key");
  assert.equal(headers.has("x-api-key"), false);
  assert.match(headers.get("user-agent"), /^claude-cli\//);
  assert.equal(headers.get("x-app"), "cli");
  assert.equal(headers.get("anthropic-version"), "2023-06-01");
  assert.match(headers.get("anthropic-beta"), /claude-code-20250219/);
  assert.equal(headers.get("anthropic-dangerous-direct-browser-access"), "true");

  const off = inferenceHeaders(account(), {}, "anthropic", false);
  assert.equal(off.get("authorization"), "Bearer private-model-key");
  assert.equal(off.get("anthropic-beta"), null);
});

test("site requests use browser headers and ignore account custom model headers", async () => {
  const read = harness([json({ id: 123, quota: 0 })]);
  await read.client.self(account({ userId: "123", browserAccessToken: pat }));
  const headers = read.calls[0].init.headers;
  assert.match(headers.get("user-agent"), /^Mozilla\/5\.0 .*Chrome\//);
  assert.equal(headers.get("accept"), "application/json, text/plain, */*");
  assert.match(headers.get("accept-language"), /^zh-CN/);
  assert.match(headers.get("sec-ch-ua"), /Chrome/);
  assert.equal(headers.get("sec-fetch-site"), "same-origin");
  assert.equal(headers.get("referer"), "https://anyrouter.top/");
  assert.equal(headers.has("origin"), false);

  const override = harness([json({ id: 123, quota: 0 })]);
  await override.client.self(account({
    userId: "123",
    browserAccessToken: pat,
    headers: "User-Agent: model-client\nAccept: application/json"
  }));
  assert.match(override.calls[0].init.headers.get("user-agent"), /^Mozilla\/5\.0/);
  assert.notEqual(override.calls[0].init.headers.get("accept"), "application/xml");
});
