import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { beijingDay, readAccount, saveAccount } from "../lib/accounts.mjs";
import { DECLARED_MODEL_IDS } from "../lib/declared-models.mjs";
import { apiKey, existingProgram, openOfflineFixture, responseBody, root, runProgram, startHost } from "./fixtures/offline-host.mjs";

// Explicit opt-in: all credential records and caches belong to temporary HOME,
// and every plugin HTTP request is intercepted before reaching the network.
// MAGPIE_TEST_HOST, MAGPIE_TEST_BINARY, MAGPIE_TEST_BUN must be native absolute
// paths (C:/... on Windows). No dependency installation or live sign-in occurs.
const hostPath = process.env.MAGPIE_TEST_HOST;
const binary = process.env.MAGPIE_TEST_BINARY;
const bun = process.env.MAGPIE_TEST_BUN;
const hostSkip = !hostPath || !bun ? "Set MAGPIE_TEST_HOST and MAGPIE_TEST_BUN for isolated loopback RPC verification." : false;

async function withHost(work, config = {}, options = {}) {
  const executable = await existingProgram(bun), script = await existingProgram(hostPath);
  const fixture = await openOfflineFixture(executable);
  const host = startHost(executable, script, fixture);
  try {
    const loaded = await host.rpc("init", { directory: fixture.home, authPath: fixture.authPath, modelsDevPath: fixture.modelsDevPath,
      config, plugins: [{ spec: root, target: root, options: { modelsRegistryPath: fixture.modelsDevPath, ...options } }] });
    assert.equal(loaded.result.plugins.length, 1);
    assert.equal(loaded.result.plugins[0].error, undefined);
    assert.deepEqual(loaded.result.plugins[0].provides, ["anyrouter"]);
    return await work(host, fixture);
  } finally { await host.close(); await fixture.close(); }
}
const storedAuth = async fixture => JSON.parse(await readFile(fixture.authPath, "utf8"));
const providerRow = async host => (await host.rpc("providers")).result.find(row => row.id === "anyrouter");
const head = reply => reply.events.find(event => event.event === "head");
async function modelFetch(host, model, npm, url, body) {
  return host.rpc("fetch", { provider: "anyrouter", account: "anyrouter", model, npm, url, method: "POST",
    body: Buffer.from(JSON.stringify(body)).toString("base64"), session: "synthetic-session", proxy: "direct" });
}

test("installed host RPC: PAT login, Bearer quota/check-in, key import guard and one fetch per request", {
  skip: hostSkip, timeout: 60000,
}, async t => withHost(async (host, fixture) => {
  const { rpc } = host;
  const pat = `nap_${"SyntheticHostPAT".padEnd(43, "x")}`;
  fixture.state.browserBearer = pat;
  const preview = await providerRow(host);
  assert.equal(preview.methods.length, 1);
  assert.equal(preview.methods.filter(method => method.type === "oauth").length, 1);
  assert.deepEqual(preview.models.map(model => model.id), DECLARED_MODEL_IDS);
  assert.equal(preview.models.find(model => model.id === "gpt-6.1-sol").npm, "@ai-sdk/openai");
  assert.equal(preview.models.find(model => model.id === "gpt-6-astra-cc-format").npm, "@ai-sdk/anthropic");
  assert.equal(preview.models.find(model => model.id === "gpt-6.1-sol").image, true);
  await assert.rejects(rpc("apiKey", { provider: "anyrouter", method: 0, key: "", inputs: {} }), /not an API key method/);

  const prompts = [];
  let filled = {};
  for (;;) {
    const { result } = await rpc("prompt", { provider: "anyrouter", method: 0, inputs: filled });
    if (!result.prompt) break;
    prompts.push(result.prompt.key);
    if (result.prompt.key === "accessToken") filled.accessToken = pat;
    if (result.prompt.key === "importModelKey") filled.importModelKey = "no";
    if (result.prompt.key === "modelKey") filled.modelKey = "";
  }
  assert.deepEqual(prompts, ["accessToken", "importModelKey", "modelKey"]);
  // Reconnect an existing published keyless PAT account; its host key must
  // survive rather than creating a same-UID duplicate with a new display name.
  const previous = saveAccount({ mode: "access-token", siteURL: "https://anyrouter.top", userId: "123", key: "",
    browserAccessToken: pat, loginGeneration: "synthetic-before-reconnect" });
  previous.accountId = "AnyRouter 123（PAT 只读）";
  await rpc("import", { provider: "anyrouter", key: "anyrouter", auth: previous });
  const start = await rpc("authorize", { provider: "anyrouter", method: 0, inputs: filled, proxy: "direct" });
  assert.equal(start.result.ok, true);
  assert.equal(start.result.method, "auto");
  const done = await rpc("callback", { session: start.result.session });
  assert.equal(done.result.ok, true, done.result.error);
  const accountName = done.result.account;
  const savedAccounts = await storedAuth(fixture);
  assert.equal(accountName, "anyrouter", "reconnection retains the host account used by routing and proxy settings");
  assert.equal(Object.values(savedAccounts).filter(auth => auth.uid === "anyrouter:123").length, 1);
  const record = savedAccounts[accountName];
  assert.equal(record.uid, "anyrouter:123");
  assert.notEqual(readAccount(record).loginGeneration, readAccount(previous).loginGeneration);
  const state = JSON.parse(record.refresh);
  assert.equal(state.mode, "access-token");
  assert.equal(state.browserAccessToken, pat);
  assert.equal(state.password, undefined);
  assert.equal(state.session, undefined);
  assert.equal(state.sessionState, undefined);
  assert.ok(state.loginGeneration);

  assert.deepEqual((await providerRow(host)).models, []);
  const beforeNoKey = fixture.requests.filter(req => req.path.startsWith("/v1/")).length;
  const guarded = await modelFetch(host, "fixture-responses", "@ai-sdk/openai", "https://anyrouter.top/v1/responses", { model: "fixture-responses", input: "hello" });
  assert.equal(head(guarded).status, 400);
  assert.match(responseBody(guarded.events), /anyrouter_missing_api_key/);
  assert.equal(fixture.requests.filter(req => req.path.startsWith("/v1/")).length, beforeNoKey);

  fixture.state.gzipSelf = true;
  fixture.state.logs = [{ id: 9003, type: 2, user_id: 123, quota: 1000000, created_at: Math.floor(Date.now() / 1000), request_id: "req-host-9003-aaaa" }];
  const beforeUsage = fixture.requests.length;
  const usage = (await rpc("usage", { provider: "anyrouter", account: accountName, proxy: "direct" })).result;
  assert.equal(usage.balance, "$24.691356");
  assert.deepEqual(usage.windows.map(window => window.name), ["累计消耗", "余额", "今日消耗"]);
  assert.match(usage.windows[2].display, /^\$2\.00.*消费日志汇总.*北京时间/);
  const usageReads = fixture.requests.slice(beforeUsage).filter(req => req.path.startsWith("/api/"));
  assert.deepEqual(usageReads.map(req => req.path), ["/api/user/self", "/api/log/self"]);
  assert.equal(usageReads.every(req => req.headers.authorization === `Bearer ${pat}` && !req.headers.cookie && !req.headers["new-api-user"]), true);

  const beforeCheckin = fixture.requests.length;
  const checked = (await rpc("checkin", { provider: "anyrouter", account: accountName, proxy: "direct" })).result;
  assert.equal(checked.outcome, "claimed");
  assert.equal(checked.credit, 0.5);
  const checkinTraffic = () => fixture.requests.slice(beforeCheckin).filter(req => req.path.startsWith("/api/user/"));
  assert.deepEqual(checkinTraffic().map(req => `${req.method} ${req.path}`), ["GET /api/user/self", "GET /api/user/checkin", "POST /api/user/checkin"]);
  assert.equal((await rpc("checkin", { provider: "anyrouter", account: accountName, proxy: "direct" })).result.outcome, "done");
  assert.equal(checkinTraffic().length, 3);
  assert.equal(fixture.requests.filter(req => req.path === "/api/user/sign_in").length, 0, "the legacy sign_in route must never be called");
  assert.equal(readAccount((await storedAuth(fixture))[accountName]).lastCheckinDay, beijingDay());

  const current = (await storedAuth(fixture))[accountName];
  const next = saveAccount({ ...readAccount(current), key: apiKey, keyId: "7", loginGeneration: "synthetic-relogin" }, current);
  await rpc("import", { provider: "anyrouter", key: "anyrouter", auth: next });
  await rpc("reload", { provider: "anyrouter", account: "anyrouter" });
  const models = (await providerRow(host)).models;
  assert.deepEqual(models.map(model => model.id), ["fixture-responses", "fixture-messages"]);
  assert.equal(models[0].npm, "@ai-sdk/openai");
  assert.equal(models[1].npm, "@ai-sdk/anthropic");
  const before = fixture.requests.filter(req => req.path === "/v1/responses").length;
  const response = await modelFetch(host, "fixture-responses", "@ai-sdk/openai", "https://anyrouter.top/v1/responses", { model: "fixture-responses", input: "hello", stream: true });
  assert.equal(head(response).status, 200);
  assert.match(responseBody(response.events), /safe-result/);
  const sent = fixture.requests.filter(req => req.path === "/v1/responses");
  assert.equal(sent.length - before, 1);
  assert.equal(sent.at(-1).headers.authorization, `Bearer ${apiKey}`);
  assert.equal(sent.at(-1).headers.cookie, undefined);
  assert.equal(sent.at(-1).headers["new-api-user"], undefined);
  assert.match(sent.at(-1).headers["user-agent"], /^codex_exec\//);
  const sentBody = JSON.parse(sent.at(-1).body);
  assert.equal(sentBody.prompt_cache_key, "synthetic-session");
  assert.equal(sentBody.stream, true);
  const whole = await modelFetch(host, "fixture-responses", "@ai-sdk/openai", "https://anyrouter.top/v1/responses", { model: "fixture-responses", input: "hello", stream: false });
  assert.equal(head(whole).status, 200);
  assert.equal(JSON.parse(responseBody(whole.events)).output[0].content[0].text, "safe-result");
  const afterWhole = fixture.requests.filter(req => req.path === "/v1/responses");
  assert.equal(afterWhole.length - before, 2);
  assert.equal(JSON.parse(afterWhole.at(-1).body).stream, false);
  const directory = path.join(fixture.home, ".config", "anyrouter");
  const rules = path.join(directory, "relays.json");
  await mkdir(directory, { recursive: true });
  await rpc("setProviderOptions", { options: { anyrouter: { "inference-relay": true } } });
  const generate = stream => modelFetch(host, "fixture-responses", "@ai-sdk/openai",
    "https://anyrouter.top/v1/responses", { model: "fixture-responses", input: "hello", stream });
  // Missing and malformed files must not silently send the prompt to the official route.
  for (const invalid of [null, "{"]) {
    if (invalid) await writeFile(rules, invalid, { mode: 0o600 });
    const failure = await generate(false);
    assert.equal(head(failure).status, 400);
    assert.match(responseBody(failure.events), /anyrouter_relay_config/);
  }
  const dedicated = "synthetic-relay-only";
  await writeFile(rules, JSON.stringify({
    [readAccount(next).userId]: { origin: "https://relay.invalid", key: dedicated }
  }), { mode: 0o600 });
  const proxied = await generate(false);
  assert.equal(head(proxied).status, 200);
  assert.match(responseBody(proxied.events), /offline-relay-ok/);
  const streamed = await generate(true);
  assert.equal(head(streamed).status, 200);
  assert.match(responseBody(streamed.events), /offline-relay-start[\s\S]+offline-relay-ok/);
  assert.equal(fixture.requests.filter(req => req.path === "/v1/responses").length, afterWhole.length);

  const timed = await storedAuth(fixture);
  timed[accountName].expires = Date.now() + 3600000;
  await rpc("import", { provider: "anyrouter", key: accountName, auth: timed[accountName] });
  const deniedFlag = path.join(fixture.home, "relay-401.flag");
  await writeFile(deniedFlag, "1");
  const denied = await generate(false);
  assert.equal(head(denied).status, 401);
  assert.equal(head(denied).headers["x-magpie-sign-in"], "kept");
  assert.match(responseBody(denied.events), /invalid_api_key/);
  assert.equal((await storedAuth(fixture))[accountName].expires, timed[accountName].expires);
  await rm(deniedFlag);

  const beforeSite = fixture.requests.length;
  await rpc("usage", { provider: "anyrouter", account: accountName, proxy: "direct" });
  const siteReads = fixture.requests.slice(beforeSite).filter(req => req.path === "/api/user/self");
  assert.equal(siteReads.length, 1);
  assert.equal(siteReads[0].headers["x-test-upstream-origin"], "https://anyrouter.top");
  assert.equal(siteReads[0].headers.authorization, 'Bearer ' + pat);
  assert.ok(!JSON.stringify(fixture.requests).includes(dedicated));
  const stored = await storedAuth(fixture);
  assert.equal(readAccount(stored[accountName]).key, apiKey);
  assert.ok(!JSON.stringify(stored).includes(dedicated));
  const logs = JSON.stringify(host.events.filter(event => event.event === "log"));
  assert.doesNotMatch(logs, /site-password|sk-synthetic-offline-model|session=s123/);
  assert.ok(!logs.includes(pat) && !logs.includes(dedicated));
  t.diagnostic("Isolated host RPC: PAT login, consume-log quota, modern check-in and key-import guard verified.");
}, { provider: { anyrouter: {} } }));

test("installed host RPC: authoritative account models, config/runtime SDKs, fallback/empty lists and independent switches", {
  skip: hostSkip, timeout: 60000,
}, async t => withHost(async (host, fixture) => {
  const { rpc } = host;
  fixture.state.rows = [
    { id: "gpt-6.1-sol" }, { id: "claude-opus-4-6" }, { id: "claude-3-5-haiku-20241022" },
    { id: "gpt-future", reasoning: true, modalities: { input: ["text", "image"], output: ["text"] }, context_length: 10000, max_output_tokens: 1000 },
    { id: "claude-future", reasoning: true, supported_endpoint_types: ["anthropic"] },
    { id: "gpt-override", reasoning: true }, { id: "disabled" },
    { id: "gemini-4-carbon" }, { id: "gemini-4-neon" },
  ];
  fixture.state.prices = [
    { model_name: "gemini-4-neon", quota_type: 0, model_ratio: 1, completion_ratio: 5, enable_groups: ["default"] },
    { model_name: "gemini-4-carbon", quota_type: 0, model_ratio: 2, completion_ratio: 5, enable_groups: ["default"] },
    { model_name: "not-accessible", quota_type: 0, model_ratio: 1, completion_ratio: 5, enable_groups: ["default"] },
  ];
  await rpc("import", { provider: "anyrouter", key: "anyrouter", auth: { type: "api", key: apiKey } });
  const success = await providerRow(host), byId = Object.fromEntries(success.models.map(row => [row.id, row]));
  assert.deepEqual(Object.keys(byId), ["gpt-6.1-sol", "claude-opus-4-6", "claude-3-5-haiku-20241022", "gpt-future", "claude-future", "friendly", "gemini-4-carbon", "gemini-4-neon"]);
  for (const id of ["gemini-4-carbon", "gemini-4-neon"]) {
    assert.equal(byId[id].npm, "@ai-sdk/google");
    assert.equal(byId[id].url, "https://anyrouter.top/v1beta");
  }
  assert.equal(success.fellBack, false);
  assert.deepEqual(byId["gemini-4-neon"].cost, { input: 2, output: 10 });
  assert.deepEqual(byId["gemini-4-carbon"].cost, { input: 4, output: 20 });
  assert.equal(byId["gpt-future"].cost, undefined);
  assert.deepEqual(byId.friendly.cost, { input: 0, output: 3 });
  assert.equal(byId["not-accessible"], undefined);
  const pricesBeforeReload = fixture.requests.filter(req => req.path === "/api/pricing").length;
  const modelsBeforeReload = fixture.requests.filter(req => req.path === "/v1/models").length;
  await rpc("reload", { provider: "anyrouter", account: "anyrouter" });
  const recatalog = await providerRow(host);
  assert.ok(fixture.requests.filter(req => req.path === "/v1/models").length > modelsBeforeReload, "model permissions must still be refreshed");
  assert.equal(fixture.requests.filter(req => req.path === "/api/pricing").length, pricesBeforeReload, "host refresh must reuse anonymous pricing");
  assert.deepEqual(recatalog.models.find(model => model.id === "gemini-4-neon").cost, { input: 2, output: 10 });
  for (const sent of fixture.requests.filter(req => req.path === "/api/pricing")) {
    assert.equal(sent.headers.cookie, undefined); assert.equal(sent.headers.authorization, undefined);
    assert.equal(sent.headers["new-api-user"], "-1");
  }
  assert.equal(byId["gpt-future"].npm, "@ai-sdk/openai");
  assert.equal(byId["gpt-future"].reasoning, true);
  assert.equal(byId["gpt-future"].image, true);
  assert.equal(byId["gpt-future"].context, 10000);
  assert.equal(byId["claude-future"].npm, "@ai-sdk/anthropic");
  assert.equal(byId["gpt-6.1-sol"].image, true);
  assert.deepEqual(byId["gpt-6.1-sol"].outputs, ["text"]);
  assert.equal(byId["claude-3-5-haiku-20241022"].reasoning, false);
  assert.equal(byId.friendly.apiId, "gpt-override");
  assert.equal(byId.friendly.npm, "@ai-sdk/openai-compatible");
  assert.equal(byId.friendly.reasoning, false);
  assert.equal(byId.friendly.image, false);
  assert.equal(byId.manual, undefined);
  assert.equal(byId["registry-only"], undefined);

  for (const mode of ["failure", "waf"]) {
    fixture.state.listMode = mode;
    await rpc("reload", { provider: "anyrouter", account: "anyrouter" });
    const fallback = await providerRow(host);
    assert.equal(fallback.fellBack, true);
    assert.equal(fallback.models.find(row => row.id === "gpt-6.1-sol").npm, "@ai-sdk/openai");
    assert.equal(fallback.models.find(row => row.id === "claude-opus-4-6").npm, "@ai-sdk/anthropic");
    assert.equal(fallback.models.some(row => row.id === "manual"), true);
    assert.equal(fallback.models.some(row => row.id === "registry-only"), false);
    assert.deepEqual(fallback.models.find(row => row.id === "friendly").cost, { input: 0, output: 3 });
    assert.equal(fallback.models.find(row => row.id === "gemini-4-neon").cost, undefined);
    assert.equal((await storedAuth(fixture)).anyrouter.key, apiKey);
  }
  fixture.state.listMode = "empty";
  await rpc("reload", { provider: "anyrouter", account: "anyrouter" });
  const empty = await providerRow(host);
  assert.deepEqual(empty.models, []);
  assert.equal(empty.fellBack, false);
  fixture.state.listMode = "success";
  await rpc("reload", { provider: "anyrouter", account: "anyrouter" });

  for (const codex of [false, true]) for (const claude of [false, true]) {
    await rpc("setProviderOptions", { options: { anyrouter: { "send-codex-headers": codex, "claude-code-compat": claude } } });
    const prior = fixture.requests.filter(req => req.path === "/v1/messages").length;
    const response = await modelFetch(host, "claude-future", "@ai-sdk/anthropic", "https://anyrouter.top/v1/messages", { model: "claude-future", system: "synthetic system", messages: [], max_tokens: 16 });
    assert.equal(head(response).status, 200);
    assert.match(responseBody(response.events), /safe-claude-result/);
    const messages = fixture.requests.filter(req => req.path === "/v1/messages");
    assert.equal(messages.length - prior, 1);
    assert.equal(Boolean(messages.at(-1).headers["anthropic-beta"]), claude);
    assert.equal(messages.at(-1).query.includes("beta=true"), claude);
    assert.equal(Array.isArray(JSON.parse(messages.at(-1).body).system), claude);
    const gpt = await modelFetch(host, "gpt-future", "@ai-sdk/openai", "https://anyrouter.top/v1/responses", { model: "gpt-future", input: "synthetic" });
    assert.equal(head(gpt).status, 200);
    const sent = fixture.requests.filter(req => req.path === "/v1/responses").at(-1);
    assert.equal(Boolean(JSON.parse(sent.body).client_metadata), codex);
    assert.equal(Boolean(sent.headers.originator), codex);
  }
  for (const mode of ["client", "body-cap"]) {
    fixture.state.responseFailure = mode;
    const before = fixture.requests.length;
    const response = await modelFetch(host, "gpt-future", "@ai-sdk/openai", "https://anyrouter.top/v1/responses", { model: "gpt-future", input: "synthetic" });
    assert.equal(head(response).status, mode === "client" ? 400 : 503);
    assert.equal(fixture.requests.length - before, 1);
    if (mode === "client") {
      assert.equal(head(response).headers["x-magpie-sign-in"], "kept");
      assert.equal(JSON.parse(responseBody(response.events)).error.code, "unauthorized_client");
    } else {
      assert.doesNotMatch(responseBody(response.events), /request body is too large/);
      assert.match(decodeURIComponent(head(response).headers["x-anyrouter-upstream-error"]), /request body is too large/);
    }
  }
  fixture.state.responseFailure = undefined;
  const compact = await modelFetch(host, "gpt-future", "@ai-sdk/openai", "https://anyrouter.top/v1/responses/compact", {
    model: "gpt-future", input: [{ type: "message", id: "synthetic-old-item", role: "user", content: "hello" }],
  });
  assert.equal(head(compact).status, 200);
  const compactSent = fixture.requests.at(-1);
  assert.equal(compactSent.path, "/v1/responses/compact");
  assert.equal(JSON.parse(compactSent.body).input[0].id, undefined);
  assert.equal(Object.hasOwn(JSON.parse(compactSent.body), "store"), false);
  const schemaRequest = { contents: [{ role: "user", parts: [{ text: "synthetic", thoughtSignature: "retain-synthetic-signature" }] }],
    tools: [{ functionDeclarations: [{ name: "synthetic", parameters: { type: "array", maxItems: "3" } }] }] };
  await modelFetch(host, "gemini-4-neon", "@ai-sdk/google", "https://anyrouter.top/v1beta/models/gemini-4-neon:generateContent", schemaRequest);
  assert.equal(JSON.parse(fixture.requests.at(-1).body).tools[0].functionDeclarations[0].parameters.maxItems, 3);
  assert.deepEqual(JSON.parse(fixture.requests.at(-1).body).contents, schemaRequest.contents);
  await rpc("setProviderOptions", { options: { anyrouter: { "send-codex-headers": false, "send-antigravity-headers": true } } });
  await modelFetch(host, "gemini-4-neon", "@ai-sdk/google", "https://anyrouter.top/v1beta/models/gemini-4-neon:generateContent", { contents: [] });
  assert.match(fixture.requests.at(-1).headers["user-agent"], /^antigravity\/cli\//);
  await rpc("setProviderOptions", { options: { anyrouter: { "send-codex-headers": true, "send-antigravity-headers": false } } });
  await modelFetch(host, "gpt-future", "@ai-sdk/openai", "https://anyrouter.top/v1/responses", { model: "gpt-future", input: "synthetic" });
  assert.match(fixture.requests.at(-1).headers["user-agent"], /^codex_exec\//);
  await rpc("setProviderOptions", { options: { anyrouter: { "send-codex-headers": true, "send-antigravity-headers": true } } });
  for (const action of ["generateContent", "streamGenerateContent", "countTokens"]) {
    const body = { contents: [{ role: "user", parts: [{ text: "synthetic", thoughtSignature: "retain-synthetic-signature" }] }], generationConfig: { maxOutputTokens: 16 } };
    const modelPath = `/v1beta/models/gemini-4-neon:${action}`;
    const before = fixture.requests.filter(req => req.path === modelPath).length;
    const result = await modelFetch(host, "gemini-4-neon", "@ai-sdk/google", `https://anyrouter.top/v1beta/models/gemini-4-neon:${action}?alt=sse`, body);
    assert.equal(head(result).status, 200);
    if (action === "countTokens") assert.equal(JSON.parse(responseBody(result.events)).totalTokens, 5);
    else assert.match(responseBody(result.events), /safe-gemini-result/);
    assert.equal(fixture.requests.filter(req => req.path === modelPath).length - before, 1);
    const sent = fixture.requests.at(-1);
    assert.equal(sent.path, `/v1beta/models/gemini-4-neon:${action}`);
    assert.equal(sent.headers["x-goog-api-key"], apiKey);
    assert.match(sent.headers["user-agent"], /^antigravity\/cli\//);
    assert.equal(sent.headers["x-goog-api-client"], "gl-go/1.28.0");
    assert.equal(sent.headers.originator, undefined);
    assert.equal(sent.headers.authorization, undefined);
    assert.equal(sent.headers.cookie, undefined);
    assert.deepEqual(JSON.parse(sent.body), body);
  }
  for (const mode of ["mislabeled-json", "sse-error", "http500"]) {
    fixture.state.geminiFailure = mode;
    const before = fixture.requests.length;
    const action = mode === "http500" ? "generateContent" : "streamGenerateContent";
    const result = await modelFetch(host, "gemini-4-neon", "@ai-sdk/google", `https://anyrouter.top/v1beta/models/gemini-4-neon:${action}?alt=sse`, { contents: [] });
    assert.equal(head(result).status, mode === "http500" ? 500 : 503);
    const { error } = JSON.parse(responseBody(result.events));
    assert.equal(error.code, head(result).status); assert.equal(error.type, "anyrouter_upstream_busy");
    assert.match(error.message, /负载.*上限/); assert.match(error.upstream, /synthetic-capacity/);
    assert.equal(fixture.requests.length - before, 1, "diagnostics must never replay generation");
  }
  fixture.state.geminiFailure = undefined;
  const beforeDisabledCalls = fixture.requests.length;
  assert.deepEqual((await rpc("calls", { provider: "anyrouter", account: "anyrouter", since: 0 })).result.calls, []);
  assert.equal(fixture.requests.length, beforeDisabledCalls);
  const timestamp = Math.floor(Date.now() / 1000) - 1;
  fixture.state.tokens = [{ id: 7, user_id: 123, key: apiKey }, { id: 8, user_id: 123, key: "synthetic-other-client" }];
  fixture.state.logs = [7, 8].map((token_id, index) => ({ id: 9301 + index, type: 2, user_id: 123, token_id, created_at: timestamp,
    model_name: "gpt-future", prompt_tokens: 100, completion_tokens: 20, other: '{"cache_tokens":0}' }));
  const sameTimestamp = Math.floor(Date.now() / 1000);
  await rpc("setProviderOptions", { options: { anyrouter: { "site-external-usage": true } } });
  fixture.state.browserBearer = `nap_${"SyntheticLogFixture".padEnd(43, "x")}`;
  const modernAuth = saveAccount({ mode: "access-token", site: "top", siteURL: "https://anyrouter.top", userId: "123", browserAccessToken: fixture.state.browserBearer });
  await rpc("import", { provider: "anyrouter", key: "anyrouter", auth: modernAuth });
  fixture.state.logs = [{ id: 1, type: 2, user_id: 123, token_id: 7, created_at: sameTimestamp, model_name: "gpt-future",
    prompt_tokens: 100, completion_tokens: 20, request_id: "synthetic-stable-log-request",
    other: '{"cache_tokens":30,"cache_creation_tokens":40,"cache_write_tokens":40}' }];
  const modernCalls = (await rpc("calls", { provider: "anyrouter", account: "anyrouter", since: sameTimestamp * 1000 })).result.calls;
  assert.equal(modernCalls.length, 1);
  assert.match(modernCalls[0].rid, /^anyrouter:123:req:[a-f0-9]{64}$/);
  assert.deepEqual([modernCalls[0].in, modernCalls[0].cache_read, modernCalls[0].cache_write], [30, 30, 40]);
  assert.doesNotMatch(JSON.stringify(modernCalls), /synthetic-stable-log-request/);
  const oldTimestamp = sameTimestamp - 2 * 86400 - 600;
  fixture.state.logs.push({ ...fixture.state.logs[0], created_at: oldTimestamp, request_id: "synthetic-old-log-request" });
  const beforeCatchup = fixture.requests.length;
  const caughtUp = (await rpc("calls", { provider: "anyrouter", account: "anyrouter", since: oldTimestamp * 1000, proxy: "direct" })).result.calls;
  assert.deepEqual(caughtUp.map(c => c.t), [sameTimestamp * 1000, oldTimestamp * 1000]);
  assert.equal(caughtUp[0].rid, modernCalls[0].rid);
  assert.notEqual(caughtUp[1].rid, caughtUp[0].rid);
  assert.deepEqual(fixture.requests.slice(beforeCatchup).map(r => r.path), ["/api/user/self", "/api/log/self", "/api/log/self", "/api/log/self"]);
  t.diagnostic("Real host normalization: native Gemini, model authority, pricing cache, compatibility switches and modern request-ID catch-up verified.");
}, { provider: { anyrouter: { npm: "@ai-sdk/anthropic", api: "https://anyrouter.top/v1", pricingGroup: "default", models: {
  friendly: { id: "gpt-override", cost: { input: 0, output: 3 }, provider: { npm: "@ai-sdk/openai-compatible", api: "https://anyrouter.top/v1" }, reasoning: false, attachment: false, tool_call: false, modalities: { input: ["text"], output: ["text"] } },
  disabled: { disabled: true }, manual: { provider: { npm: "@ai-sdk/openai" } },
} } } }));

test("isolated real Magpie CLI: verified Bun fence, plugin add/list, PAT account and offline quota", {
  skip: !binary || !bun ? "Set MAGPIE_TEST_BINARY and MAGPIE_TEST_BUN for a test-local offline CLI session." : false, timeout: 180000,
}, async t => {
  const executable = await existingProgram(binary), runtime = await existingProgram(bun);
  const fixture = await openOfflineFixture(runtime);
  let sequence = 0;
  const cli = async (argv, input = "") => {
    const fence = path.join(fixture.home, `offline-fence-${++sequence}.json`);
    const result = await runProgram(executable, argv, { cwd: fixture.home, env: { ...fixture.env, MAGPIE_TEST_FENCE_FILE: fence }, input });
    assert.equal(result.code, 0, `The isolated Magpie command must exit successfully: ${argv.join(" ")} ${result.stderr.slice(0, 1200)}`);
    const marker = JSON.parse(await readFile(fence, "utf8"));
    assert.equal(marker.origin, fixture.origin, "The actual CLI-spawned host must load the offline fence.");
    return result;
  };
  try {
    const probe = await runProgram(runtime, ["--eval", "console.log(JSON.stringify(globalThis.__ANYROUTER_OFFLINE_FIXTURE__));"], { cwd: fixture.home, env: fixture.env, timeoutMs: 5000 });
    assert.equal(probe.code, 0);
    assert.equal(JSON.parse(probe.stdout).origin, fixture.origin, "Verify the Bun preload before invoking any credential-bearing CLI operation.");
    const added = await cli(["plugin", "add", root.replace(/[\\/]+$/, "")]);
    assert.match(added.stdout, /added /);
    // New Magpie may serve plugin metadata from the credential-free cache
    // populated by the fenced add command without spawning another Bun host.
    const beforeList = fixture.requests.length;
    const listing = await runProgram(executable, ["plugin", "list", "--json"], { cwd: fixture.home, env: fixture.env });
    assert.equal(listing.code, 0);
    assert.equal(fixture.requests.length, beforeList, "cached listing must not perform plugin HTTP");
    const listed = JSON.parse(listing.stdout);
    assert.equal(listed.loaded.length, 1);
    assert.equal(listed.loaded[0].error, undefined);
    assert.deepEqual(listed.loaded[0].provides, ["anyrouter"]);
    assert.ok(listed.loaded[0].files.some(file => /[\\/]lib[\\/]provider\.mjs$/.test(file)));
    const provider = listed.providers.find(row => row.id === "anyrouter");
    if (provider) {
      assert.equal(provider.methods.length, 1);
      assert.deepEqual(provider.models.map(row => row.id), DECLARED_MODEL_IDS);
      assert.equal(provider.models.find(row => row.id === "gpt-6.1-sol").npm, "@ai-sdk/openai");
      assert.equal(provider.models.find(row => row.id === "gpt-6.1-sol").image, true);
    } else {
      assert.deepEqual(listed.providers, [], "cached metadata does not evaluate providers; direct RPC above verifies their declarations");
    }
    const pat = `nap_${"SyntheticCliPAT".padEnd(43, "x")}`;
    const probeFence = path.join(fixture.home, `offline-fence-${++sequence}.json`);
    const invalidLogin = await runProgram(executable, ["plugin", "login", "anyrouter", "1", "--no-open"], {
      cwd: fixture.home, env: { ...fixture.env, MAGPIE_TEST_FENCE_FILE: probeFence }, input: "invalid-synthetic-pat\n", timeoutMs: 5000,
    });
    assert.equal(invalidLogin.code, 1);
    assert.match(invalidLogin.stdout, /nap_ PAT/);
    assert.equal(JSON.parse(await readFile(probeFence, "utf8")).origin, fixture.origin);
    assert.equal(fixture.requests.length, beforeList, "invalid login verifies the actual host fence before any credential-bearing request");
    fixture.state.browserBearer = pat;
    const fakeKey = "sk-sandbox-host-integration-key";
    const signed = await cli(["plugin", "login", "anyrouter", "1", "--no-open"], `${pat}\n1\n${fakeKey}\n`);
    assert.match(signed.stdout, /signed in to AnyRouter/);
    const signedAuth = Object.values(await storedAuth(fixture)).find(auth => auth.uid === "anyrouter:123");
    assert.equal(readAccount(signedAuth).browserAccessToken, pat);
    assert.equal(readAccount(signedAuth).key, fakeKey);
    const quota = await cli(["quota", "anyrouter", "--json"]);
    const row = JSON.parse(quota.stdout).find(item => item.provider === "anyrouter");
    assert.equal(row.balance, "$24.691356");
    assert.equal(fixture.requests.some(req => req.path === "/api/user/self" && req.headers.authorization === `Bearer ${pat}`), true);

    const beforeModelTest = fixture.requests.length;
    const tested = await cli(["provider", "test", "anyrouter", "gpt-6.1-sol"]);
    assert.match(tested.stdout, /responses.*gpt-6\.1-sol/);
    const modelRequests = fixture.requests.slice(beforeModelTest).filter(req => req.method === "POST");
    assert.equal(modelRequests.length, 1);
    assert.equal(modelRequests[0].path, "/v1/responses");
    assert.equal(modelRequests[0].headers.authorization, `Bearer ${fakeKey}`);
    assert.equal(modelRequests[0].headers.cookie, undefined);

    fixture.state.browserBearer = pat;
    await writeFile(fixture.authPath, JSON.stringify({ anyrouter: saveAccount({ mode: "access-token", site: "top", siteURL: "https://anyrouter.top", apiBase: "https://anyrouter.top/v1",
      userId: "123", username: "alice", email: "alice@example.test", key: apiKey, browserAccessToken: pat, loginGeneration: "synthetic-cli-pat" }) }));
    const bearerQuota = JSON.parse((await cli(["quota", "anyrouter", "--json"])).stdout).find(item => item.provider === "anyrouter");
    assert.equal(bearerQuota.balance, "$24.691356");
    assert.equal(bearerQuota.windows.find(window => window.name === "余额").balance, 24.691356);
    assert.equal(fixture.requests.every(req => req.headers["x-test-upstream-origin"] === "https://anyrouter.top"), true);
    assert.equal(fixture.requests.filter(req => req.path === "/api/user/sign_in").length, 0, "The CLI test must not even simulate an unsolicited sign-in.");
    t.diagnostic(`Actual CLI verified with ${sequence} fenced host launches; all plugin HTTP traffic was handled by the loopback fixture.`);
  } finally { await fixture.close(); }
});
