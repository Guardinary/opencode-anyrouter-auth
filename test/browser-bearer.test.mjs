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

async function fixture({ self = profile } = {}) {
  let auth;
  const requests = [];
  const hooks = await createProvider({ magpie: { option: () => true }, client: { auth: { set: async ({ body }) => { auth = body; } } } }, {}, {
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      requests.push({ path, init });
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
    const flow = await hooks.auth.methods[3].authorize(inputs);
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
  await assert.rejects(f.hooks.auth.calls(f.getAuth), /暂不支持/);
  const usage = await f.hooks.auth.usage(f.getAuth);
  assert.equal(usage.balance, "$1.00");
  assert.equal(usage.windows.length, 2);
  const model = await f.hooks.auth.loader(f.getAuth);
  assert.equal((await model.fetch(`${origin}/v1/responses`, { method: "POST", body: "{}" })).status, 200);
  assert.deepEqual(f.requests.map(r => r.path), ["/api/user/self", "/api/user/self", "/v1/responses"]);
});

test("browser Bearer handoff supports balance-only account without reading old token endpoints", async () => {
  const f = await fixture();
  const result = await f.login();
  assert.equal(result.type, "success", result.error);
  assert.equal(result.access, "anyrouter");
  assert.equal(f.requests.length, 1);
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
