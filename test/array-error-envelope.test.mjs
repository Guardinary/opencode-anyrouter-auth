import assert from "node:assert/strict";
import test from "node:test";
import { explainResponse } from "../lib/response.mjs";
import { createProvider } from "../lib/provider.mjs";

const rateError = { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Synthetic resource exhausted" } };
const frame = value => `data: ${JSON.stringify(value)}\n\n`;
const jsonHeaders = { "content-type": "application/json", "x-request-id": "synthetic-array-error", "content-digest": "obsolete" };
const sseHeaders = { ...jsonHeaders, "content-type": "text/event-stream" };

for (const status of [200, 400, 429]) test(`single array error in HTTP ${status} JSON produces a native 429 without replay`, async () => {
  const result = await explainResponse(new Response(JSON.stringify([rateError]), { status, headers: jsonHeaders }), { protocol: "gemini", retryAfterSeconds: 17 });
  assert.equal(result.status, 429);
  const { error } = await result.json();
  assert.equal(error.code, 429);
  assert.equal(error.status, "RESOURCE_EXHAUSTED");
  assert.equal(error.type, "anyrouter_upstream_rate_limit");
  assert.equal(error.upstream, rateError.error.message);
  assert.equal(result.headers.get("retry-after"), "17");
  assert.equal(result.headers.get("x-request-id"), "synthetic-array-error");
  assert.equal(result.headers.get("content-digest"), null);
});

for (const status of [500, 503]) test(`single array error preserves real HTTP ${status} server status`, async () => {
  const result = await explainResponse(Response.json([{ error: { code: "server_error", message: "Synthetic service failure" } }], { status }), { protocol: "gemini" });
  assert.equal(result.status, status);
  const { error } = await result.json();
  assert.equal(error.code, status);
  assert.equal(error.status, status === 500 ? "INTERNAL" : "UNAVAILABLE");
  assert.equal(error.upstream, "Synthetic service failure");
});

for (const [name, body] of [
  ["SSE", frame([rateError])],
  ["SSE after harmless comments", ": synthetic keepalive\r\n\r\n" + frame([rateError])],
  ["plain array JSON with mislabeled SSE headers", JSON.stringify([rateError])],
]) test(`${name} exposes a single array error instead of an empty successful reply`, async () => {
  const result = await explainResponse(new Response(body, { headers: sseHeaders }), { protocol: "gemini", retryAfterSeconds: 19 });
  assert.equal(result.status, 429);
  assert.equal(result.headers.get("retry-after"), "19");
  const { error } = await result.json();
  assert.equal(error.code, 429);
  assert.equal(error.status, "RESOURCE_EXHAUSTED");
});

for (const format of ["json", "sse"]) test(`unknown, multi-element, nested, semantic and business ${format} arrays retain their bytes`, async () => {
  for (const payload of [
    [], [rateError, rateError], [[rateError]], [null], ["not an error"],
    [{ error: null }], [{ error: {} }], [{ response: { error: rateError.error } }],
    [{ candidates: [{ content: { parts: [{ text: "Synthetic successful output" }] } }] }],
    [{ ...rateError, candidates: [{ content: { parts: [{ thoughtSignature: "synthetic-signed-output" }] } }] }],
    [{ ...rateError, output: [{ type: "function_call", name: "synthetic_tool", arguments: "{}", call_id: "call-1" }] }],
    [{ ...rateError, response: { output: [{ type: "message", content: [{ type: "output_text", text: "partial" }] }] } }],
    [{ error: { ...rateError.error, message: "You exceeded your current quota" } }],
    [{ error: { ...rateError.error, message: "余额不足" } }],
    [{ error: { code: 401, message: "invalid api key" } }],
  ]) {
    const body = format === "json" ? JSON.stringify(payload) : frame(payload);
    const result = await explainResponse(new Response(body, { headers: format === "json" ? jsonHeaders : sseHeaders }), { protocol: "gemini" });
    assert.equal(result.status, 200, body);
    assert.equal(await result.text(), body);
  }
});

for (const prefix of [
  frame({ candidates: [{ content: { parts: [{ text: "already emitted" }] } }] }),
  'event: custom.signal\ndata: {"opaque":"synthetic"}\n\n',
]) test(`prior content or unknown event prevents later array error rewriting: ${prefix.slice(0, 22)}`, async () => {
  const body = prefix + frame([rateError]);
  const result = await explainResponse(new Response(body, { headers: sseHeaders }), { protocol: "gemini" });
  assert.equal(result.status, 200);
  assert.equal(await result.text(), body);
});

test("array errors preserve explicit waits, redact credentials and keep one model fetch", async () => {
  const key = "sk-synthetic-array-model", upstream = JSON.stringify([{ error: { ...rateError.error, message: `Synthetic exhausted ${key}` } }]);
  let calls = 0;
  const hooks = await createProvider({}, {}, { fetchImpl: async () => {
    calls++; return new Response(upstream, { headers: { ...jsonHeaders, "retry-after": "42" } });
  } });
  const model = await hooks.auth.loader(async () => ({ type: "api", key }));
  const result = await model.fetch("https://anyrouter.top/v1beta/models/gemini-4-carbon:generateContent", { method: "POST", body: '{"contents":[]}' });
  assert.equal(result.status, 429);
  assert.equal(result.headers.get("retry-after"), "42");
  assert.equal((await result.text()).includes(key), false);
  assert.equal(calls, 1);
});

for (const format of ["json", "sse"]) test(`array error ${format} is recognized across one-byte UTF-8 chunks`, async () => {
  const payload = [{ error: { ...rateError.error, message: "合成限流错误" } }];
  const bytes = new TextEncoder().encode(format === "json" ? JSON.stringify(payload) : frame(payload));
  const response = new Response(new ReadableStream({ start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } }), { headers: sseHeaders });
  const result = await explainResponse(response, { protocol: "gemini" });
  assert.equal(result.status, 429);
  assert.equal((await result.json()).error.upstream, "合成限流错误");
});

test("mislabeled array JSON shares the SSE byte budget and preserves incomplete documents", async () => {
  const text = JSON.stringify([rateError]);
  for (const size of [65536, 65537]) {
    const bytes = new TextEncoder().encode(text + " ".repeat(size - Buffer.byteLength(text)));
    const result = await explainResponse(new Response(bytes, { headers: sseHeaders }), { protocol: "gemini" });
    assert.equal(result.status, size === 65536 ? 429 : 200);
    if (size > 65536) assert.deepEqual(new Uint8Array(await result.arrayBuffer()), bytes);
    else await result.text();
  }
  for (const body of [text.slice(0, -1), frame([rateError]).slice(0, -1)]) {
    const result = await explainResponse(new Response(body, { headers: sseHeaders }), { protocol: "gemini" });
    assert.equal(result.status, 200);
    assert.equal(await result.text(), body);
  }
});

test("mislabeled array inspection deadline preserves the pending read and late bytes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let source;
  const bytes = new TextEncoder().encode(JSON.stringify([rateError]));
  const prefix = bytes.subarray(0, 3), suffix = bytes.subarray(3);
  const pending = explainResponse(new Response(new ReadableStream({ start(controller) {
    source = controller; controller.enqueue(prefix);
  } }), { headers: sseHeaders }), { protocol: "gemini" });
  await Promise.resolve(); await Promise.resolve();
  t.mock.timers.tick(15000);
  const result = await pending;
  source.enqueue(suffix); source.close();
  assert.equal(result.status, 200);
  assert.deepEqual(new Uint8Array(await result.arrayBuffer()), bytes);
});

test("mislabeled array cancellation propagates the original reason without waiting for source cancel", async () => {
  const controller = new AbortController();
  let cancelled = false;
  const pending = explainResponse(new Response(new ReadableStream({
    start(source) { source.enqueue(new TextEncoder().encode("[{")); },
    cancel() { cancelled = true; return new Promise(() => {}); },
  }), { headers: sseHeaders }), { protocol: "gemini", signal: controller.signal });
  const reason = new Error("synthetic array inspection cancelled");
  controller.abort(reason);
  await assert.rejects(pending, error => error === reason);
  assert.equal(cancelled, true);
});

test("array error handling obeys the JSON size boundary and unknown UTF-8 preservation", async () => {
  const text = JSON.stringify([rateError]);
  for (const size of [65536, 65537]) {
    const bytes = new TextEncoder().encode(text + " ".repeat(size - Buffer.byteLength(text)));
    const result = await explainResponse(new Response(bytes, { headers: jsonHeaders }), { protocol: "gemini" });
    assert.equal(result.status, size === 65536 ? 429 : 200);
    if (size > 65536) assert.deepEqual(new Uint8Array(await result.arrayBuffer()), bytes);
    else await result.text();
  }
  const bytes = Uint8Array.from([...Buffer.from('[{"error":{"message":"'), 255, ...Buffer.from('"}}]')]);
  const result = await explainResponse(new Response(bytes, { headers: jsonHeaders }), { protocol: "gemini" });
  assert.equal(result.status, 200);
  assert.deepEqual(new Uint8Array(await result.arrayBuffer()), bytes);
});
