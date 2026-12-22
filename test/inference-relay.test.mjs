import assert from "node:assert/strict";
import test from "node:test";
import { buildCatalog } from "../lib/catalog.mjs";
import { createModelClient } from "../lib/model-client.mjs";
import { createProvider } from "../lib/provider.mjs";

const official = "https://anyrouter.top", origin = "https://relay.invalid";
const pat = "nap_" + "a".repeat(43), key = "synthetic-relay-key", original = "synthetic-original-key";
const auth = (userId = "42", access = original) => ({
  type: "oauth", access,
  refresh: JSON.stringify({ schema: 2, provider: "anyrouter", mode: "access-token", userId, browserAccessToken: pat }),
});
const post = {
  method: "POST", body: '{"model":"test","stream":false}', credentials: "include",
  headers: { "content-type": "application/json", "x-session-id": "fixture-session",
    cookie: "private", "new-api-user": "42", authorization: "Bearer " + pat, "proxy-authorization": "private",
    "x-api-key": "private", "x-goog-api-key": "private", "x-other": "private", "x-client-request-id": "private" },
};

async function fixture({ enabled = true, rule = { origin, key }, read = () => ({ 42: rule }),
  getAuth = async () => auth(), options = {}, config = {}, respond = () => new Response("ok") } = {}) {
  const calls = [];
  let reads = 0;
  const loader = createModelClient({
    getConfig: () => config,
    option: name => name === "inference-relay" ? enabled : options[name],
    readRelays: async signal => { reads++; return read(signal); },
    fetchImpl: async (target, init) => { calls.push({ target, init }); return respond(init); },
  });
  const client = await loader(getAuth);
  const send = (path, init = post) => client.fetch(official + path, init);
  return { calls, send, client, loader, get reads() { return reads; } };
}

test("only explicit consent and an inference-capable PAT account can select a relay", async () => {
  const option = (await createProvider()).auth.options.find(o => o.key === "inference-relay");
  assert.equal(option.default, false);
  assert.match(option.confirm, /Key.*提示词.*工具结果.*会话标识.*回复/);
  for (const config of [{ enabled: false }, { enabled: "true" }, { enabled: 1 }, { enabled: null },
    { getAuth: async () => ({ type: "api", key: original }) }]) {
    const f = await fixture(config);
    await f.send("/v1/chat/completions");
    assert.equal(f.reads, 0);
    assert.equal(f.calls[0].target, official + "/v1/chat/completions");
    assert.equal(f.calls[0].init.headers.get("authorization"), "Bearer " + original);
  }
  const f = await fixture({ getAuth: async () => auth("42", "") });
  assert.equal((await (await f.send("/v1/responses")).json()).error.code, "anyrouter_missing_api_key");
  assert.equal(f.reads, 0);
  assert.equal(f.calls.length, 0);
});

test("simultaneous UIDs, including an unmatched one, do not share destinations or credentials", async () => {
  const f = await fixture({ read: () => ({ 42: { origin, key }, 43: { origin: "https://other.invalid", key: "other-key" } }) });
  const clients = await Promise.all(["42", "43", "44"].map(uid => f.loader(async () => auth(uid, original + uid))));
  await Promise.all(clients.map((client, i) => client.fetch(official + "/v1/chat/completions", {
    ...post, body: JSON.stringify({ model: "test", user: i }),
  })));
  assert.equal(f.calls.length, 3);
  for (const { target, init } of f.calls) {
    const i = JSON.parse(init.body).user;
    assert.equal(target, [origin, "https://other.invalid", official][i] + "/v1/chat/completions");
    assert.equal(init.headers.get("authorization"), "Bearer " + [key, "other-key", original + "44"][i]);
  }
});

test("only generation POSTs use the relay, including when model IDs look like protocol names", async () => {
  const f = await fixture();
  for (const path of ["/v1/models", "/v1/models/responses", "/v1/models/messages", "/v1/dashboard/billing/usage",
    "/v1/dashboard/billing/subscription", "/v1/messages/count_tokens", "/v1beta/models/test:countTokens", "/v1/responses/compact"]) {
    await f.send(path);
    assert.equal(f.calls.at(-1).target, official + path);
  }
  await f.send("/v1/responses", { method: "GET" });
  assert.equal(f.calls.at(-1).target, official + "/v1/responses");
  assert.equal(f.reads, 0);
  for (const url of [origin + "/v1/messages", official + "/v1/unknown", official + "/api/user/self"]) {
    const result = await f.client.fetch(url, post);
    assert.equal(result.status, 400);
    assert.equal((await result.json()).error.code, "anyrouter_untrusted_destination");
  }
  assert.equal(f.reads, 0);
  assert.equal(f.calls.length, 9);
});

test("malformed rules, account credentials and extra query fields fail closed", async () => {
  for (const rule of [null, [], {}, { origin, key: pat }, { origin, key: original }, { origin, key: "" },
    { origin, key: " padded " }, { origin, key, reuseModelKey: false }, { origin, reuseModelKey: true },
    ...["http://relay.invalid", "https://u:p@relay.invalid", origin + "/", origin + "/path", origin + "?a=b",
      origin + "#fragment"].map(origin => ({ origin, key }))]) {
    const f = await fixture({ rule });
    const result = await f.send("/v1/responses");
    assert.equal(result.status, 400);
    assert.equal((await result.json()).error.code, "anyrouter_relay_config");
    assert.equal(f.calls.length, 0);
  }
  for (const read of [() => null, () => [], () => ({ origin, key }), () => { throw new Error(key); }]) {
    const f = await fixture({ read });
    const result = await f.send("/v1/messages");
    assert.equal(result.status, 400);
    assert.ok(!(await result.text()).includes(key));
    assert.equal(f.calls.length, 0);
  }
  const f = await fixture();
  const changed = await f.send("/v1/chat/completions", { ...post, url: official + "/v1/responses" });
  assert.equal((await changed.json()).error.code, "anyrouter_relay_config");
  for (const path of ["/v1/messages?key=private", "/v1/responses?beta=true", "/v1/chat/completions?alt=sse",
    "/v1beta/models/test:generateContent?alt=other"]) assert.equal((await f.send(path)).status, 400);
  assert.equal(f.calls.length, 0);
});

test("an account switch during config I/O or cancellation up to the last auth check prevents dispatch", async () => {
  let current = auth();
  const f = await fixture({ getAuth: async () => current, read() { current = auth("43"); return { 42: { origin, key } }; } });
  assert.equal((await f.send("/v1/responses")).status, 409);
  assert.equal(f.calls.length, 0);
  for (const stage of ["before", "read", "auth"]) {
    const controller = new AbortController();
    let count = 0;
    const g = await fixture({
      getAuth: async () => { if (++count === 3 && stage === "auth") controller.abort(); return auth(); },
      read() { if (stage === "read") controller.abort(); return { 42: { origin, key } }; },
    });
    if (stage === "before") controller.abort();
    await assert.rejects(g.send("/v1/responses", { ...post, signal: controller.signal }), { name: "AbortError" });
    assert.equal(g.calls.length, 0);
  }
});

const encoder = new TextEncoder();
const sse = source => new Response(new ReadableStream(source), { headers: { "content-type": "text/event-stream" } });
const outputs = {
  chat: { choices: [{ delta: { content: "甲" } }] },
  responses: { type: "response.output_text.delta", delta: "甲" },
  messages: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "甲" } },
  gemini: { candidates: [{ content: { role: "model", parts: [{ text: "甲" }] } }] },
};
for (const [protocol, output] of Object.entries(outputs)) {
  test(protocol + " preserves adaptation, isolated credentials and JSON / fragmented SSE bytes", async () => {
    const gemini = protocol === "gemini";
    for (const stream of [false, true]) {
      const action = stream ? "streamGenerateContent" : "generateContent";
      const path = gemini ? "/v1/models/test:" + action + "/?key=private" + (stream ? "&alt=sse" : "")
        : "/v1/" + (protocol === "chat" ? "chat/completions" : protocol);
      const target = gemini ? "/v1beta/models/test:" + action + (stream ? "?alt=sse" : "")
        : path + (protocol === "messages" ? "?beta=true" : "");
      const input = gemini ? {
        contents: [{ parts: [{ thoughtSignature: "signed", text: "text" }] }],
        generationConfig: { responseSchema: { minItems: "2" } },
      } : { model: "test", stream, ...(protocol === "responses" ? { input: "hi" } : { messages: [] }) };
      const json = JSON.stringify(output);
      const wire = "data: " + json + "\n\ndata: " + json.replace("甲", "乙") + "\n\n";
      const f = await fixture({ respond: () => !stream ? Response.json(output) : sse({
        start(controller) {
          const bytes = encoder.encode(wire), cut = bytes.indexOf(0xe7) + 1; // split a UTF-8 character
          for (const part of [bytes.slice(0, 3), bytes.slice(3, cut), bytes.slice(cut)]) controller.enqueue(part);
          controller.close();
        },
      }) });
      const response = await f.send(path, { ...post, body: JSON.stringify(input) });
      assert.equal(response.status, 200);
      assert.equal(await response.text(), stream ? wire : json);
      assert.equal(f.calls.length, 1);
      assert.equal(f.calls[0].target, origin + target);
      const { init } = f.calls[0];
      assert.equal(init.redirect, "manual");
      assert.equal(init.credentials, "omit");
      assert.equal(init.headers.get("authorization"), gemini ? null : "Bearer " + key);
      assert.equal(init.headers.get("x-goog-api-key"), gemini ? key : null);
      assert.doesNotMatch(JSON.stringify([...init.headers]), /private|nap_|synthetic-original-key|new-api-user/);
      const body = JSON.parse(init.body);
      if (gemini) {
        assert.deepEqual(body.contents, input.contents);
        assert.equal(body.generationConfig.responseSchema.minItems, 2);
      } else assert.equal(body.stream, stream);
      if (protocol === "messages") assert.equal(JSON.parse(body.metadata.user_id).session_id, "fixture-session");
    }
  });
}

test("explicit SDK selection survives relay routing; a model cannot choose its own relay URL", async () => {
  const id = "gemini-fixture";
  const provider = { npm: "@ai-sdk/openai", api: official + "/v1" };
  const config = { models: { alias: { id, provider } } };
  const { alias } = buildCatalog([{ id }], {}, {}, config);
  assert.equal(alias.api.npm, "@ai-sdk/openai");
  assert.equal(alias.api.url, official + "/v1");
  const f = await fixture({ config });
  const init = { ...post, body: JSON.stringify({ model: id, input: "hello" }) };
  await f.client.fetch(alias.api.url + "/responses", init);
  assert.equal(f.calls[0].target, origin + "/v1/responses");
  assert.equal(f.calls[0].init.headers.get("authorization"), "Bearer " + key);
  assert.equal(f.calls[0].init.headers.has("x-goog-api-key"), false);
  provider.api = "https://untrusted.invalid/v1";
  assert.equal((await f.send("/v1/responses", init)).status, 400);
  assert.equal(f.calls.length, 1);
});

test("Codex session repair matches direct transport without copying arbitrary tracing headers", async () => {
  for (const repair of [false, true]) {
    const body = JSON.stringify({ model: "test", input: [{ type: "message", id: "msg_1", role: "user", content: "hi" }],
      previous_response_id: "resp_old", stream: true });
    const sent = [];
    for (const enabled of [false, true]) {
      const f = await fixture({ enabled, options: { "codex-session-repair": repair } });
      await f.send("/v1/responses", { ...post, body });
      sent.push(f.calls[0].init);
    }
    const [direct, proxied] = sent;
    for (const name of ["session-id", "thread-id", "originator", "user-agent"]) {
      assert.equal(proxied.headers.get(name), direct.headers.get(name));
    }
    for (const name of ["x-codex-window-id", "x-codex-turn-metadata", "x-client-request-id"]) {
      assert.ok(direct.headers.has(name));
      assert.ok(!proxied.headers.has(name));
    }
    const a = JSON.parse(direct.body), b = JSON.parse(proxied.body);
    assert.deepEqual(b.input, a.input);
    assert.equal(b.previous_response_id, repair ? undefined : "resp_old");
    assert.equal(b.prompt_cache_key, a.prompt_cache_key);
    assert.equal(b.client_metadata["x-codex-window-id"], a.client_metadata["x-codex-window-id"]);
  }
});

test("native Request body survives; 307/308, errors and timeout never replay or fall back", async () => {
  for (const status of [307, 308, 401, 429, 500, 503, 504, 0]) {
    const f = await fixture({ respond: () => {
      if (!status) throw new DOMException("timed out", "TimeoutError");
      return new Response("opaque", { status, headers: { location: official } });
    } });
    const body = '{"stream":true}';
    const result = f.client.fetch(new Request(official + "/v1/chat/completions", { ...post, body }));
    if (!status) await assert.rejects(result, { name: "TimeoutError" });
    else assert.equal((await result).status, status < 400 ? 502 : status);
    assert.deepEqual(f.calls.map(c => c.target), [origin + "/v1/chat/completions"]);
    assert.equal(await new Response(f.calls[0].init.body).text(), body);
  }
});

test("partial output is preserved on interrupted or cancelled streams without resending", async () => {
  for (const abort of [false, true]) {
    const controller = new AbortController();
    let source, cancelled = false;
    const part = 'data: {"type":"response.output_text.delta","delta":"partial"}\n\n';
    const f = await fixture({ respond: init => {
      assert.equal(init.signal, controller.signal);
      return sse({ start(c) { source = c; c.enqueue(encoder.encode(part)); }, cancel() { cancelled = true; } });
    } });
    const response = await f.send("/v1/responses", { ...post, signal: controller.signal });
    const reader = response.body.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), part);
    const pending = reader.read();
    if (abort) controller.abort();
    else source.error(new Error("connection lost"));
    await assert.rejects(pending, abort ? { name: "AbortError" } : /connection lost/);
    if (abort) assert.ok(cancelled);
    assert.deepEqual(f.calls.map(c => c.target), [origin + "/v1/responses"]);
  }
});

test("generated diagnostic text and encoded headers redact all known credentials", async () => {
  const record = auth(), before = JSON.stringify(record);
  for (const cap of [true, false]) {
    const message = [cap ? "request body is too large" : "busy", key, original, pat].join(" ");
    const f = await fixture({ getAuth: async () => record, respond: () => Response.json({ error: { message } }, { status: 503 }) });
    const response = await f.send("/v1/responses");
    assert.equal(response.status, 503);
    const text = await response.text();
    const header = decodeURIComponent(response.headers.get("x-anyrouter-upstream-error") ?? "");
    assert.match(cap ? header : text, /\[REDACTED\]/);
    for (const secret of [key, original, pat]) assert.ok(!(text + header).includes(secret));
    assert.equal(JSON.stringify(record), before);
    assert.deepEqual(f.calls.map(c => c.target), [origin + "/v1/responses"]);
  }
});

test("relay authentication failures keep official sign-in with diagnostics on or off", async () => {
  for (const diagnostics of [false, true]) for (const marker of [undefined, "expired"]) {
    const record = auth(), before = JSON.stringify(record);
    const raw = JSON.stringify({ error: { code: "invalid_api_key", message: "relay key expired" } });
    const headers = { "content-type": "application/json", "x-request-id": "synthetic-relay" };
    if (marker) headers["x-magpie-sign-in"] = marker;
    const f = await fixture({
      getAuth: async () => record,
      options: { "request-diagnostics": diagnostics },
      respond: () => new Response(raw, { status: 401, statusText: "Unauthorized", headers }),
    });
    const response = await f.send("/v1/responses");
    assert.equal(response.status, 401);
    assert.equal(response.statusText, "Unauthorized");
    assert.equal(response.headers.get("x-magpie-sign-in"), "kept");
    assert.equal(response.headers.get("x-request-id"), "synthetic-relay");
    assert.equal(await response.text(), raw);
    assert.equal(JSON.stringify(record), before);
    assert.deepEqual(f.calls.map(c => c.target), [origin + "/v1/responses"]);
  }
});

test("relay sign-in marker preserves the original response stream", async () => {
  const raw = "data: synthetic-relay-output\n\n";
  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(raw)); c.close(); } });
  const f = await fixture({
    options: { "request-diagnostics": false },
    respond: () => new Response(stream, { headers: { "content-type": "text/event-stream" } }),
  });
  const response = await f.send("/v1/responses");
  assert.equal(response.headers.get("x-magpie-sign-in"), "kept");
  assert.equal(response.body, stream);
  assert.equal(await response.text(), raw);
  assert.equal(f.calls.length, 1);
});
