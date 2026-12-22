// Test-only: official AnyRouter HTTP traffic goes to a verified local fixture.
// One synthetic relay is answered in memory. Block all other origins and redirects.
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";

const nativeFetch = globalThis.fetch;
const base = new URL(process.env.MAGPIE_TEST_ORIGIN);
if (base.hostname !== "127.0.0.1" || base.protocol !== "http:" || base.username || base.password || base.pathname !== "/") {
  throw new Error("Integration tests require a loopback fixture origin.");
}
// The native CLI may inject system proxy settings. Test HTTP must be direct,
// including when a machine-wide proxy would otherwise intercept localhost.
for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) delete process.env[name];
process.env.NO_PROXY = "*"; process.env.no_proxy = "*";
globalThis.__ANYROUTER_OFFLINE_FIXTURE__ = { origin: base.origin };
const fence = process.env.MAGPIE_TEST_FENCE_FILE;
if (fence) {
  if (!path.isAbsolute(fence) || !/^offline-fence-\d+\.json$/.test(path.basename(fence)) ||
      !path.basename(path.dirname(fence)).startsWith("anyrouter-")) throw new Error("Invalid test-owned fence marker path.");
  writeFileSync(fence, JSON.stringify({ pid: process.pid, origin: base.origin, executable: process.execPath }), "utf8");
}

globalThis.fetch = (input, init = {}) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  // Synthetic relay is answered entirely in memory. Never pass it to nativeFetch.
  if (url.href === "https://relay.invalid/v1/responses") {
    const headers = new Headers(init.headers);
    if (headers.get("authorization") !== "Bearer synthetic-relay-only" ||
        headers.has("cookie") || headers.has("new-api-user") || init.redirect !== "manual" ||
        init.credentials !== "omit" || init.method !== "POST" || input instanceof Request) {
      throw new Error("Unexpected relay credentials or redirect policy");
    }
    if (existsSync(path.join(process.cwd(), "relay-401.flag"))) {
      return Promise.resolve(Response.json({ error: { code: "invalid_api_key", message: "synthetic relay key expired" } },
        { status: 401, headers: { "x-magpie-sign-in": "expired" } }));
    }
    const response = { status: "completed", output: [{ type: "message", content: [
      { type: "output_text", text: "offline-relay-ok" },
    ] }] };
    if (!JSON.parse(init.body).stream) return Promise.resolve(Response.json(response));
    const events = [{ type: "response.output_text.delta", delta: "offline-relay-start" },
      { type: "response.completed", response }];
    return Promise.resolve(new Response(new ReadableStream({
      start(controller) {
        for (const event of events) controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\n'));
        controller.close();
      },
    }), { headers: { "content-type": "text/event-stream" } }));
  }
  if (url.origin !== "https://anyrouter.top" || url.username || url.password || url.hash) {
    throw new Error("External network request refused by the offline host fixture.");
  }
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init.headers).forEach((value, name) => headers.set(name, value));
  headers.set("x-test-upstream-origin", url.origin);
  headers.set("x-test-redirect-policy", init.redirect ?? "follow");
  const target = base.origin + url.pathname + url.search;
  return nativeFetch(input instanceof Request ? new Request(target, input) : target, {
    ...init, headers, proxy: "", redirect: "manual",
  });
};
