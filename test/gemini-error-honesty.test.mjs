import assert from "node:assert/strict";
import test from "node:test";
import { explainResponse } from "../lib/response.mjs";
import { createProvider } from "../lib/provider.mjs";

const message = "当前模型 gemini-4-neon 负载已经达到上限，请稍后重试 (request id: synthetic-capacity)";
const payload = { error: { message, type: "new_api_error", param: "", code: "get_channel_failed" } };
const frame = value => `data: ${JSON.stringify(value)}\n\n`;
const headers = { "content-type": "text/event-stream", "x-request-id": "synthetic-capacity", "content-digest": "synthetic-obsolete" };

for (const [name, body, status, expected] of [
  ["plain JSON with committed SSE headers", JSON.stringify(payload), 200, 503],
  ["plain JSON with interior blank lines", JSON.stringify(payload, null, 2).replace('"param":', '\n\n  "param":'), 200, 503],
  ["normal SSE explicit capacity error", frame(payload), 200, 503],
  ["real nonstream HTTP500", JSON.stringify(payload), 500, 500],
]) test(`${name} reports load capacity in the visible native error, not an empty reply`, async () => {
  const response = new Response(body, { status, headers: { ...headers, ...(status === 500 ? { "content-type": "application/json" } : {}) } });
  const result = await explainResponse(response, { protocol: "gemini" });
  assert.equal(result.status, expected);
  const { error } = await result.json();
  assert.equal(error.type, "anyrouter_upstream_busy");
  assert.equal(error.code, expected); assert.equal(error.status, expected === 500 ? "INTERNAL" : "UNAVAILABLE");
  assert.match(error.message, /负载.*上限/); assert.match(error.message, /未自动重试/);
  assert.equal(error.upstream, message); assert.equal(result.headers.get("x-request-id"), "synthetic-capacity");
  assert.equal(result.headers.get("content-digest"), null);
});

test("native streaming loader surfaces mislabeled capacity JSON with exactly one model fetch and redaction", async () => {
  const key = "sk-synthetic-honesty"; let fetches = 0;
  const hooks = await createProvider({}, {}, { fetchImpl: async () => {
    fetches++;
    return new Response(JSON.stringify({ error: { ...payload.error, message: message + ` ${key}` } }), { headers });
  } });
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key }));
  const result = await loaded.fetch("https://anyrouter.top/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse", { method: "POST", body: '{"contents":[]}' });
  assert.equal(result.status, 503); assert.match((await result.clone().json()).error.message, /负载.*上限/);
  assert.equal((await result.text()).includes(key), false); assert.equal(fetches, 1);
});

for (const [name, body] of [
  ["unknown wrapper prose", JSON.stringify({ message, opaque: "synthetic-signed", error: {} })],
  ["semantic candidate plus error", JSON.stringify({ ...payload, candidates: [{ content: { parts: [{ text: "partial answer" }] } }] })],
  ["signed candidate plus error", JSON.stringify({ ...payload, candidates: [{ content: { parts: [{ thoughtSignature: "synthetic-signature" }] } }] })],
  ["business failure veto", JSON.stringify({ error: { ...payload.error, message: "余额不足；" + message } })],
  ["incomplete JSON", JSON.stringify(payload).slice(0, -1)],
  ["truncated SSE frame", `data: ${JSON.stringify(payload)}\n`],
  ["prior unknown SSE frame plus JSON", 'event: custom.signal\ndata: {"opaque":"synthetic"}\n\n' + JSON.stringify(payload)],
  ["ordinary empty body", ""],
]) test(`${name} remains original bytes and is not invented as model capacity`, async () => {
  const result = await explainResponse(new Response(body, { headers }), { protocol: "gemini" });
  assert.equal(result.status, 200); assert.equal(await result.text(), body);
});

test("mislabeled JSON is recognized across single-byte UTF-8 chunks without eager inference replay", async () => {
  const bytes = new TextEncoder().encode("  " + JSON.stringify(payload));
  const result = await explainResponse(new Response(new ReadableStream({ start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); controller.close();
  } }), { headers }), { protocol: "gemini" });
  assert.equal(result.status, 503); assert.match((await result.json()).error.message, /负载.*上限/);
});

test("mislabeled JSON obeys the exact byte limit and preserves invalid UTF-8", async () => {
  const text = JSON.stringify(payload);
  for (const size of [65536, 65537]) {
    const bytes = new TextEncoder().encode(text + " ".repeat(size - Buffer.byteLength(text)));
    const result = await explainResponse(new Response(bytes, { headers }), { protocol: "gemini" });
    assert.equal(result.status, size === 65536 ? 503 : 200);
    if (size > 65536) assert.deepEqual(new Uint8Array(await result.arrayBuffer()), bytes);
  }
  const bytes = new Uint8Array([...new TextEncoder().encode('{"error":{"message":"负载已达上限'), 255, ...new TextEncoder().encode('"}}')]);
  const result = await explainResponse(new Response(bytes, { headers }), { protocol: "gemini" });
  assert.equal(result.status, 200); assert.deepEqual(new Uint8Array(await result.arrayBuffer()), bytes);
});

test("mislabeled JSON inspection deadline preserves the pending read and late bytes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let source;
  const prefix = new TextEncoder().encode('{"error":');
  const pending = explainResponse(new Response(new ReadableStream({ start(controller) { source = controller; controller.enqueue(prefix); } }), { headers }), { protocol: "gemini" });
  // Let the first chunk reach the decoder before expiring the same 15s budget.
  await Promise.resolve(); await Promise.resolve();
  t.mock.timers.tick(15000);
  const result = await pending;
  const suffix = new TextEncoder().encode(JSON.stringify(payload.error) + "}");
  source.enqueue(suffix); source.close();
  assert.equal(result.status, 200);
  assert.deepEqual(new Uint8Array(await result.arrayBuffer()), new Uint8Array([...prefix, ...suffix]));
});

test("mislabeled JSON abort propagates its reason and cancels upstream without waiting", async () => {
  const controller = new AbortController(); let cancelled = false;
  const pending = explainResponse(new Response(new ReadableStream({ start(source) { source.enqueue(new TextEncoder().encode('{"error":')); },
    cancel() { cancelled = true; return new Promise(() => {}); } }), { headers }), { protocol: "gemini", signal: controller.signal });
  controller.abort(new Error("synthetic cancelled inspection"));
  await assert.rejects(pending, /synthetic cancelled inspection/); assert.equal(cancelled, true);
});

test("a fully empty completed event stays an honest unknown empty response, not a guessed busy cause", async () => {
  const result = await explainResponse(new Response(frame({ type: "response.completed", response: { status: "completed", output: [], usage: { input_tokens: 0, output_tokens: 0 } } }), { headers }), { protocol: "gemini" });
  assert.equal(result.status, 502);
  const { error } = await result.json(); assert.equal(error.type, "anyrouter_empty_response");
  assert.doesNotMatch(error.message, /负载|限流/);
});
