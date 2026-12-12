import assert from "node:assert/strict";
import test from "node:test";
import { explainResponse } from "../lib/response.mjs";
import { createProvider } from "../lib/provider.mjs";

const key = "sk-synthetic-client-compat";
for (const format of ["json", "array", "text"]) test(`explicit unauthorized client ${format} keeps sign-in without inference replay`, async () => {
  const message = `unauthorized client detected ${key}`;
  const raw = format === "text" ? message : JSON.stringify(format === "array" ? [{ error: { message } }] : { error: { message } });
  let calls = 0;
  const hooks = await createProvider({}, {}, { fetchImpl: async () => {
    calls++; return new Response(raw, { status: 401, headers: { "content-type": format === "text" ? "text/plain" : "application/json", "x-request-id": "synthetic-client", "content-digest": "obsolete" } });
  } });
  const loader = await hooks.auth.loader(async () => ({ type: "api", key }));
  const result = await loader.fetch("https://anyrouter.top/v1/responses", { method: "POST", body: '{"model":"gpt-synthetic","input":"hello"}' });
  assert.equal(result.status, 400);
  assert.equal(result.headers.get("x-magpie-sign-in"), "kept");
  assert.equal(result.headers.get("x-request-id"), "synthetic-client");
  assert.equal(result.headers.get("content-digest"), null);
  const error = (await result.json()).error;
  assert.equal(error.code, "unauthorized_client");
  assert.match(error.message, /客户端|请求头/);
  assert.equal(JSON.stringify(error).includes(key), false);
  assert.equal(calls, 1);
});

test("ordinary authentication, semantic JSON and uninspectable 401 responses remain original", async () => {
  for (const raw of [
    '{"error":{"code":"invalid_api_key","message":"invalid api key"}}',
    '{"error":{"code":"invalid_api_key","message":"invalid api key; unauthorized client detected"}}',
    '{"output":[{"type":"message","content":[{"type":"output_text","text":"unauthorized client detected"}]}],"error":{"message":"unauthorized client detected"}}',
    '{"message":"unauthorized client detected","opaque":"signed"}',
    JSON.stringify({ error: { message: "unauthorized client detected" } }) + " ".repeat(65536),
  ]) {
    const response = new Response(raw, { status: 401, headers: { "content-type": "application/json" } });
    const result = await explainResponse(response);
    assert.equal(result, response);
    assert.equal(await result.text(), raw);
  }
});

const capWords = /request body is too large|request_too_large|maximum allowed number of bytes/i;
for (const format of ["json", "sse"]) test(`transient ${format} body-cap wording is isolated in a redacted bounded header`, async () => {
  const payload = { error: { code: "server_is_overloaded (request_too_large)", status: 503,
    message: `Synthetic busy; request body is too large ${key} ` + "文".repeat(400) } };
  const raw = format === "sse" ? `data: ${JSON.stringify(payload)}\n\n` : JSON.stringify(payload);
  const result = await explainResponse(new Response(raw, { headers: { "content-type": format === "sse" ? "text/event-stream" : "application/json", "x-request-id": "synthetic-body-cap" } }), { account: { key } });
  assert.equal(result.status, 503);
  const body = await result.text();
  assert.equal(capWords.test(body), false);
  const header = result.headers.get("x-anyrouter-upstream-error");
  assert.ok(header && /^[\x20-\x7e]+$/.test(header));
  assert.ok(header.length < 4096);
  const decoded = decodeURIComponent(header);
  assert.match(decoded, /request_too_large|request body is too large/);
  assert.equal(decoded.includes(key), false);
  assert.equal(result.headers.get("x-request-id"), "synthetic-body-cap");
});

test("rate-limit body-cap isolation retains upstream wait and handles lone surrogates", async () => {
  const result = await explainResponse(Response.json({ error: { code: 429, message: "maximum allowed number of bytes \ud800" } }, { headers: { "retry-after": "37" } }));
  assert.equal(result.status, 429);
  assert.equal(result.headers.get("retry-after"), "37");
  assert.match(decodeURIComponent(result.headers.get("x-anyrouter-upstream-error")), /maximum allowed/);
  assert.equal(capWords.test(await result.text()), false);
});

test("transient header encoding preserves Unicode pairs and removes only lone surrogates", async () => {
  const result = await explainResponse(Response.json({ error: { status: 503, message: "request body is too large 🚀 \ud800" } }));
  assert.equal(result.status, 503);
  const text = decodeURIComponent(result.headers.get("x-anyrouter-upstream-error"));
  assert.match(text, /🚀/);
  assert.equal(/[\uD800-\uDFFF]/u.test(text.replace("🚀", "")), false);
  await result.text();
});

test("all explicit authentication tags veto client-identity reclassification", async () => {
  for (const error of [
    { code: "new_api_error", type: "invalid_api_key", message: "unauthorized client detected" },
    { code: "new_api_error", status: "UNAUTHENTICATED", message: "unauthorized client detected" },
    { status: 401, message: "unauthorized client detected" },
    { type: "permission_error", message: "unauthorized client detected" },
  ]) {
    const response = Response.json({ error }, { status: 401 });
    assert.equal(await explainResponse(response), response);
    await response.text();
  }
});

test("real 413, business errors and ordinary successful output are never body-cap rewritten", async () => {
  for (const [status, payload] of [
    [413, { error: { code: "request_too_large", message: "request body is too large" } }],
    [200, { error: { code: 503, message: "余额不足; request body is too large" } }],
    [200, { output: [{ type: "message", content: [{ type: "output_text", text: "request body is too large" }] }] }],
  ]) {
    const raw = JSON.stringify(payload), response = new Response(raw, { status, headers: { "content-type": "application/json" } });
    const result = await explainResponse(response);
    assert.equal(result, response);
    assert.equal(await result.text(), raw);
  }
});
