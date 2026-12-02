import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { createSiteClient, readBoundedText } from "../lib/site-client.mjs";

const challenge = "<html><script>var arg1='0123456789abcdef0123456789abcdef01234567';</script></html>";
const challengeHeaders = { "content-type": "text/html; charset=utf-8", "x-tengine-error": "denied by http_custom" };
const pat = `nap_${"SyntheticGzip".padEnd(43, "x")}`;
const account = { mode: "access-token", siteURL: "https://anyrouter.top", userId: "41", browserAccessToken: pat };
const verifyProfile = () => Response.json({ success: true, data: { id: 41, quota: 250000, used_quota: 0 } });

function chunked(chunks, init) {
  return new Response(new ReadableStream({ start(controller) {
    for (const chunk of chunks) controller.enqueue(chunk);
    controller.close();
  } }), init);
}

for (const encoding of [undefined, "gzip"]) test(`WAF gzip body (${encoding ?? "missing encoding header"}) recovers through one existing GET retry`, async () => {
  const compressed = gzipSync(challenge);
  const headers = new Headers(challengeHeaders);
  if (encoding) headers.set("content-encoding", encoding);
  const calls = [];
  const site = createSiteClient({ fetchImpl: async (url, init) => {
    calls.push({ path: new URL(url).pathname, method: init.method, cookie: init.headers.get("cookie") });
    assert.equal(init.headers.get("authorization"), `Bearer ${account.browserAccessToken}`);
    return calls.length === 1 ? chunked([compressed.subarray(0, 1), new Uint8Array(), compressed.subarray(1)], { headers }) : verifyProfile();
  } });
  const verified = await site.profile(account);
  assert.equal(verified.user.quota, 250000);
  assert.equal(verified.account.sessionState, undefined);
  assert.deepEqual(calls.map(({ path, method }) => [path, method]), [["/api/user/self", "GET"], ["/api/user/self", "GET"]]);
  assert.equal(calls[0].cookie, null);
  assert.ok(calls[1].cookie?.startsWith("acw_sc__v2="), "retry carries only the computed WAF cookie");
});

test("already decompressed UTF-8 is not inflated again when a host retains the gzip header", async () => {
  const body = Buffer.from('账单正常');
  assert.equal(await readBoundedText(chunked([body.subarray(0, 1), body.subarray(1, 4), body.subarray(4)], { headers: { "content-encoding": "gzip" } }), body.length), "账单正常");
  assert.equal(await readBoundedText(new Response("x"), 1), "x");
  assert.equal(await readBoundedText(new Response(null), 0), "");
});

test("reject compressed input that exceeds its read cap and gzip whose output exceeds the same cap", async () => {
  const small = gzipSync("hello");
  await assert.rejects(readBoundedText(new Response(small), small.length - 1), /大小上限/);
  const exact = gzipSync("z".repeat(128));
  assert.equal(await readBoundedText(new Response(exact), 128), "z".repeat(128));
  const expanded = gzipSync("z".repeat(32768));
  assert.ok(expanded.length < 128);
  await assert.rejects(readBoundedText(new Response(expanded), 128), /解压后.*大小上限/);
});

test("truncated gzip is not accepted or retried as a challenge; invalid UTF-8 after inflate is still rejected", async () => {
  const broken = gzipSync(challenge).subarray(0, -4);
  let reads = 0;
  const site = createSiteClient({ fetchImpl: async () => { reads++; return new Response(broken, { headers: challengeHeaders }); } });
  await assert.rejects(site.self(account), { kind: "unavailable", message: /gzip/ });
  assert.equal(reads, 1);
  await assert.rejects(readBoundedText(new Response(gzipSync(Buffer.of(0xff)))), /UTF-8/);
});

test("caller abort still cancels a body stalled after a gzip prefix", async () => {
  let cancelled = false, started;
  const pulled = new Promise(resolve => { started = resolve; });
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.of(0x1f, 0x8b)); },
    pull() { started(); return new Promise(() => {}); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 }));
  const abort = new AbortController();
  const reason = new Error("synthetic caller aborted");
  const result = readBoundedText(response, 128, { signal: abort.signal });
  const rejected = assert.rejects(result, err => err === reason);
  await pulled;
  abort.abort(reason);
  await rejected;
  assert.equal(cancelled, true);
});
