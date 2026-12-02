import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { startOAuthBrowser } from "../lib/oauth-browser.mjs";

const state = "synthetic-auth-flow-state-123456789";
const authURL = `https://connect.linux.do/oauth2/authorize?state=${state}`;
const callbackURL = `https://anyrouter.top/oauth/linuxdo?code=synthetic-code&state=${state}`;
function fakeBrowser() {
  const child = new EventEmitter();
  child.stdio = [null, null, null, new PassThrough(), new PassThrough()];
  child.exitCode = null;
  const commands = []; let source = "";
  child.stdio[3].on("data", bytes => {
    source += bytes.toString(); let index;
    while ((index = source.indexOf("\0")) >= 0) {
      const message = JSON.parse(source.slice(0, index)); source = source.slice(index + 1); commands.push(message);
      const result = message.method === "Target.createTarget" ? { targetId: "test-page" } : message.method === "Target.attachToTarget" ? { sessionId: "test-session" } : {};
      child.stdio[4].write(JSON.stringify({ id: message.id, result }) + "\0");
      if (message.method === "Browser.close") { child.exitCode = 0; child.emit("exit", 0); }
    }
  });
  child.kill = () => { child.exitCode = 1; child.emit("exit", 1); };
  const emit = url => child.stdio[4].write(JSON.stringify({ method: "Fetch.requestPaused", sessionId: "test-session", params: { requestId: "req", resourceType: "Document", request: { method: "GET", url } } }) + "\0");
  return { child, commands, emit };
}
async function fixture(extra = {}) {
  const fake = fakeBrowser();
  const flow = await startOAuthBrowser(authURL, { provider: "linuxdo", state, browserPath: process.execPath, timeoutMs: 1000, ...extra }, { launch: () => fake.child });
  return { ...fake, flow };
}

test("temporary browser intercepts the expected callback before website scripts run", async () => {
  const h = await fixture();
  try {
    assert.ok(h.commands.find(c => c.method === "Fetch.enable" && c.sessionId === "test-session"));
    h.emit(callbackURL);
    assert.equal(await h.flow.callback, callbackURL);
    const fulfilled = h.commands.find(c => c.method === "Fetch.fulfillRequest");
    assert.equal(fulfilled.params.responseCode, 200);
    assert.doesNotMatch(Buffer.from(fulfilled.params.body, "base64").toString(), /synthetic-code|synthetic-auth-flow/);
    assert.equal(h.commands.some(c => c.method === "Fetch.continueRequest"), false);
  } finally { await h.flow.close(); }
  assert.equal(h.child.exitCode, 0);
});

test("wrong state and duplicate query parameters do not complete a pending login", async () => {
  const h = await fixture();
  try {
    h.emit(callbackURL.replace(state, "other-state"));
    h.emit(callbackURL + "&code=other-code");
    h.emit(callbackURL + "&state=" + state);
    h.emit(callbackURL);
    assert.equal(await h.flow.callback, callbackURL);
    assert.deepEqual(h.commands.filter(c => c.method === "Fetch.fulfillRequest").map(c => c.params.responseCode), [400, 400, 400, 200]);
  } finally { await h.flow.close(); }
});

test("only one matching callback can win a concurrent delivery", async () => {
  const h = await fixture();
  try {
    h.emit(callbackURL); h.emit(callbackURL.replace("synthetic-code", "synthetic-other"));
    assert.equal(await h.flow.callback, callbackURL);
    assert.deepEqual(h.commands.filter(c => c.method === "Fetch.fulfillRequest").map(c => c.params.responseCode), [200, 409]);
  } finally { await h.flow.close(); }
});

test("waiting indefinitely is bounded by the login deadline", async () => {
  const h = await fixture({ timeoutMs: 50 });
  await assert.rejects(h.flow.callback, /超时/);
  await h.flow.close();
  assert.equal(h.child.exitCode, 0);
});

test("cancellation closes only the owned browser and rejects the pending callback", async () => {
  const signal = new AbortController(); const h = await fixture({ signal: signal.signal });
  const reason = Error("synthetic cancelled");
  const rejected = assert.rejects(h.flow.callback, err => err === reason);
  signal.abort(reason); await rejected; await h.flow.close();
  assert.equal(h.child.exitCode, 0);
});

test("write-pipe EPIPE fails only its OAuth flow and closes the owned browser", async () => {
  const h = await fixture();
  try {
    const rejected = assert.rejects(h.flow.callback, /连接/);
    assert.doesNotThrow(() => h.child.stdio[3].emit("error", Object.assign(Error("synthetic broken pipe"), { code: "EPIPE" })));
    await rejected;
    await h.flow.close();
    assert.notEqual(h.child.exitCode, null);
    const other = await fixture();
    try { other.emit(callbackURL); assert.equal(await other.flow.callback, callbackURL); }
    finally { await other.flow.close(); }
  } finally { await h.flow.close(); }
});

test("a process exit before callback is an explicit login failure", async () => {
  const h = await fixture();
  try {
    const rejected = assert.rejects(h.flow.callback, /浏览器/);
    h.child.exitCode = 1; h.child.emit("exit", 1);
    await rejected;
  } finally { await h.flow.close(); }
});

test("unsupported providers and foreign authorization origins never launch a browser", async () => {
  let launches = 0;
  const launch = () => { launches++; return fakeBrowser().child; };
  for (const [url, provider] of [["https://evil.example/authorize", "linuxdo"], [authURL, "github"], [authURL, "unknown"]]) {
    await assert.rejects(startOAuthBrowser(url, { provider, state, browserPath: process.execPath }, { launch }));
  }
  assert.equal(launches, 0);
});
