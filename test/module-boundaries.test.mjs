import assert from "node:assert/strict";
import test from "node:test";
import { createLoginMethods } from "../lib/login-methods.mjs";
import { createModelClient } from "../lib/model-client.mjs";
import { SiteError, readBoundedText } from "../lib/site-response.mjs";
import { SiteError as PublicSiteError } from "../lib/site-client.mjs";
import { gzipSync } from "node:zlib";
import { loginRefreshBinding } from "../lib/login-session.mjs";

test("login methods can be constructed independently without starting network or browsers", async () => {
  let requests = 0;
  const site = { openSession: () => { requests++; assert.fail("not authorizing"); } };
  const methods = createLoginMethods({ site });
  assert.deepEqual(methods.map(m => m.label), ["AnyRouter 账号密码", "LinuxDO 登录", "GitHub 登录", "PAT 连接", "AnyRouter 模型 API Key（仅推理）"]);
  assert.deepEqual(methods.map(m => m.type), ["oauth", "oauth", "oauth", "oauth", "api"]);
  const pat = await methods[3].authorize({ accessToken: `nap_${"SyntheticBoundary".padEnd(43, "x")}` });
  assert.equal(pat.method, "auto");
  assert.equal(requests, 0, "actual authentication belongs to callback, not factory construction");
  assert.equal(methods[4].authorize, undefined);
});

test("standalone model client preserves streaming choice and never receives site credentials", async () => {
  const requests = [];
  const loader = createModelClient({ option: () => false, fetchImpl: async (url, init) => {
    requests.push({ url, init }); return Response.json({ output: [] });
  } });
  const client = await loader(async () => ({ type: "api", key: "sk-synthetic-module-model" }));
  const result = await client.fetch("https://anyrouter.top/v1/responses", { method: "POST", body: '{"model":"gpt-future","stream":false}' });
  assert.equal(result.status, 200);
  assert.equal(requests.length, 1);
  assert.equal(JSON.parse(requests[0].init.body).stream, false);
  assert.equal(requests[0].init.headers.get("authorization"), "Bearer sk-synthetic-module-model");
  assert.equal(requests[0].init.headers.get("cookie"), null);
  assert.equal(requests[0].init.redirect, "manual");
  const refused = await client.fetch("https://untrusted.example/v1/responses", { method: "POST", body: '{}' });
  assert.equal(refused.status, 400);
  assert.equal(requests.length, 1);
});

test("extracted model client keeps reading live configuration and switches", async () => {
  let config = {}, compatible = false;
  const requests = [];
  const loader = createModelClient({ getConfig: () => config, option: () => compatible, fetchImpl: async (_url, init) => {
    requests.push(init); return Response.json({ output: [] });
  } });
  const client = await loader(async () => ({ type: "api", key: "sk-synthetic-live-config" }));
  const request = () => client.fetch("https://anyrouter.top/v1/responses", { method: "POST", body:'{"model":"gpt-future","input":"hi"}' });
  assert.equal((await request()).status, 200);
  assert.equal(requests[0].headers.get("originator"), null);
  config = { models: { "gpt-future": { provider: { api:"https://untrusted.example/v1" } } } };
  assert.equal((await request()).status, 400);
  assert.equal(requests.length, 1);
  config = {}; compatible = true;
  assert.equal((await request()).status, 200);
  assert.equal(requests[1].headers.get("originator"), "codex_exec");
});

test("site response utilities retain public error identity and bounded gzip decoding", async () => {
  assert.equal(SiteError, PublicSiteError, "moving the class must not break instanceof guards");
  const payload = '{"success":true,"data":{"quota":1}}';
  assert.equal(await readBoundedText(new Response(gzipSync(payload))), payload);
  const error = new SiteError("rate-limit", "synthetic limit", { status:429, retryAfterMs:60000 });
  assert.ok(error instanceof PublicSiteError);
  assert.equal(error.kind, "rate-limit");
  assert.equal(error.retryAfterMs, 60000);
});

test("owned session binding is reusable without a provider or site transport", () => {
  const now = Date.parse("2026-12-02T00:00:00Z"), sid = "11111111-2222-4333-8444-555555555555";
  const access_token = `${Buffer.from('{"alg":"HS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ sid, sub:"41", exp:now/1000+900 })).toString("base64url")}.synthetic`;
  const value = `${sid}.${"a".repeat(64)}`;
  const response = new Response(null, { headers:{"set-cookie":`new_api_refresh=${value}; Path=/api/user/auth; HttpOnly; SameSite=Strict; Max-Age=60`} });
  const bundle = { access_token, user:{id:41}, session:{sid,expires_at:now/1000+86400} };
  assert.deepEqual(loginRefreshBinding(response, bundle, now), { sid, value, expiresAt:now+60000 });
  assert.equal(loginRefreshBinding(response, { ...bundle, user:{id:42} }, now), undefined);
});
