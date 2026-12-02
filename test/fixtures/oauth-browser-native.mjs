// Explicit smoke: node (or the installed Bun) this-file /absolute/path/to/chrome.
// No IdP or account access: navigation is replaced with a synthetic local page.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { startOAuthBrowser } from "../../lib/oauth-browser.mjs";

const state = "synthetic-offline-browser-state-1234567890";
const callback = `https://anyrouter.top/oauth/linuxdo?code=synthetic-offline-code&state=${state}`;
let child, session, completeLoad, pending = "", syntheticDocument = false;
const loaded = new Promise(resolve => { completeLoad = resolve; });
const launch = (binary, args, options) => {
  child = spawn(binary, [...args, "--headless=new", "--disable-background-networking", "--disable-component-update", "--disable-sync", "--host-resolver-rules=MAP * ~NOTFOUND"], options);
  const write = child.stdio[3].write.bind(child.stdio[3]);
  child.stdio[3].write = (bytes, ...rest) => {
    const message = JSON.parse(String(bytes).replace(/\0$/, ""));
    if (message.method === "Fetch.enable") session = message.sessionId;
    if (message.method === "Page.navigate") {
      write(JSON.stringify({ id:99998,method:"Page.enable",sessionId:message.sessionId }) + "\0");
      message.params.url = "data:text/html," + encodeURIComponent(`<a href="${callback.replace(/&/g, "&amp;")}">Allow test</a>`);
      return write(JSON.stringify(message) + "\0", ...rest);
    }
    return write(bytes, ...rest);
  };
  child.stdio[4].on("data", bytes => {
    pending += bytes.toString(); let at;
    while ((at = pending.indexOf("\0")) >= 0) {
      const message = JSON.parse(pending.slice(0, at)); pending = pending.slice(at + 1);
      if (message.sessionId === session && message.method === "Page.frameNavigated") {
        syntheticDocument = message.params.frame.url.startsWith("data:text/html,");
      }
      if (message.sessionId === session && syntheticDocument && message.method === "Page.loadEventFired") completeLoad();
    }
  });
  return child;
};
const flow = await startOAuthBrowser(`https://connect.linux.do/oauth2/authorize?state=${state}`, {
  provider:"linuxdo",state,browserPath:process.argv[2],timeoutMs:10000,
}, { launch });
try {
  await Promise.race([loaded, flow.callback]);
  child.stdio[3].write(JSON.stringify({ id:99999,method:"Runtime.evaluate",sessionId:session,params:{expression:"document.querySelector('a').click()"} }) + "\0");
  assert.equal(await flow.callback, callback);
  console.log(JSON.stringify({ nativeBrowserCallbackCaptured:true,offline:true }));
} finally { await flow.close(); }
