import { spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ANYROUTER_ORIGIN, throwIfAborted } from "./safety.mjs";

const authOrigins = { github: "https://github.com", linuxdo: "https://connect.linux.do" };
const MAX_FRAME = 4 * 1024 * 1024;
export function parseOAuthCallback(value, provider, state) {
  let url;
  try { url = new URL(value); } catch { throw new Error("请使用本次授权的完整回调地址。"); }
  if (!Object.hasOwn(authOrigins, provider) || url.origin !== ANYROUTER_ORIGIN || url.username || url.password || url.hash ||
      ![`/oauth/${provider}`, `/oauth/${provider}/magpie`].includes(url.pathname) ||
      url.searchParams.getAll("state").length !== 1 || url.searchParams.get("state") !== state) {
    throw new Error("回调不属于本次 AnyRouter 登录，未兑换授权码。");
  }
  if (url.searchParams.has("error")) throw new Error("第三方授权未获同意，请重新登录。");
  const code = url.searchParams.get("code");
  if (url.searchParams.getAll("code").length !== 1 || !code || code.length > 4096 || /[^\x21-\x7e]/.test(code)) {
    throw new Error("回调缺少有效的一次性授权码。");
  }
  return { code, state };
}

async function browserExecutable(explicit) {
  const candidates = explicit ? [explicit] : process.platform === "win32" ? [
    path.join(process.env.PROGRAMFILES || "C:/Program Files", "Google/Chrome/Application/chrome.exe"),
    path.join(process.env.LOCALAPPDATA || "", "Google/Chrome/Application/chrome.exe"),
    path.join(process.env["PROGRAMFILES(X86)"] || "C:/Program Files (x86)", "Microsoft/Edge/Application/msedge.exe"),
  ] : process.platform === "darwin" ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"] :
    ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  for (const candidate of candidates) {
    if (!path.isAbsolute(candidate)) continue;
    try { if ((await stat(candidate)).isFile()) return candidate; } catch { /* Missing candidate. */ }
  }
  throw new Error("未找到可用的 Chrome/Edge。请安装兼容 Chromium 的浏览器、配置 oauthBrowserPath，或改用 PAT。");
}

// Chromium's local CDP pipe works in Node 20 and Bun without a WebSocket
// dependency or an exposed debug port. Each login owns a disposable profile.
export async function startOAuthBrowser(url, { provider, state, signal, browserPath, timeoutMs = 300000 } = {}, { launch = spawn } = {}) {
  let authorization;
  try { authorization = new URL(url); } catch { throw new Error("OAuth 授权地址无效。"); }
  if (!Object.hasOwn(authOrigins, provider) || authorization.origin !== authOrigins[provider] || authorization.username || authorization.password || authorization.hash ||
      authorization.pathname !== (provider === "github" ? "/login/oauth/authorize" : "/oauth2/authorize") || authorization.searchParams.get("state") !== state || typeof state !== "string" || !state ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000) throw new Error("OAuth 授权参数无效。");
  throwIfAborted(signal);
  const executable = await browserExecutable(browserPath);
  const parent = path.resolve(tmpdir()), profile = await mkdtemp(path.join(parent, "anyrouter-oauth-"));
  let child, timer, sequence = 0, buffered = Buffer.alloc(0), settled = false, received = false, closing, pipeBroken = false;
  const pending = new Map();
  let resolveCallback, rejectCallback;
  const callback = new Promise((resolve, reject) => { resolveCallback = resolve; rejectCallback = reject; });
  void callback.catch(() => {});
  const fail = error => {
    if (!settled) { settled = true; rejectCallback(error); }
    // Keep the initiating failure authoritative if cleanup also fails.
    void close().catch(() => {});
  };
  const abort = () => fail(signal.reason ?? new Error("OAuth 登录已取消。"));
  function command(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      if (!child || child.exitCode !== null) return reject(new Error("OAuth 浏览器已退出。"));
      const id = ++sequence;
      const deadline = setTimeout(() => { pending.delete(id); reject(new Error("OAuth 浏览器响应超时。")); }, Math.min(15000, timeoutMs));
      pending.set(id, { resolve, reject, deadline });
      child.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0", error => {
        if (error && pending.has(id)) { pending.delete(id); clearTimeout(deadline); reject(new Error("OAuth 浏览器连接失败。")); }
      });
    });
  }
  async function close() {
    if (closing) return closing;
    closing = Promise.resolve().then(async () => {
      clearTimeout(timer); signal?.removeEventListener("abort", abort);
      if (!settled) { settled = true; rejectCallback(new Error("OAuth 浏览器登录已结束。")); }
      if (child?.exitCode === null) {
        if (pipeBroken) child.kill();
        else try { await command("Browser.close"); } catch { /* Process may exit before acknowledgement. */ }
        if (child.exitCode === null) await new Promise(resolve => {
          const deadline = setTimeout(() => { child.kill(); resolve(); }, 3000);
          child.once("exit", () => { clearTimeout(deadline); resolve(); });
        });
      }
      for (const item of pending.values()) { clearTimeout(item.deadline); item.reject(new Error("OAuth 浏览器已关闭。")); }
      pending.clear();
      if (path.dirname(path.resolve(profile)) !== parent || !path.basename(profile).startsWith("anyrouter-oauth-")) throw new Error("浏览器目录清理边界无效。");
      try { await rm(profile, { recursive: true, force: true, maxRetries:10, retryDelay:100 }); }
      catch { throw new Error("未能清理独立 OAuth 浏览器目录，请检查本机临时目录权限。"); }
    });
    return closing;
  }
  let session;
  async function paused(message) {
    if (message.sessionId !== session || settled) return;
    const event = message.params;
    let code, denied = false;
    try { code = parseOAuthCallback(event.request.url, provider, state); }
    catch {
      try { const u = new URL(event.request.url); denied = u.origin === ANYROUTER_ORIGIN && u.searchParams.get("state") === state && u.searchParams.has("error"); } catch {}
    }
    const duplicate = !!code && received;
    const valid = code && !received && event.resourceType === "Document" && event.request.method === "GET";
    if (valid) received = true;
    await command("Fetch.fulfillRequest", { requestId: event.requestId, responseCode: valid ? 200 : duplicate ? 409 : 400,
      responseHeaders: [{ name:"Content-Type",value:"text/plain; charset=utf-8" },{ name:"Cache-Control",value:"no-store" },{ name:"Referrer-Policy",value:"no-referrer" }],
      body: Buffer.from(valid ? "授权回调已接收，请返回 Magpie 完成账号核验。" : "回调不属于本次登录，请返回原授权页。").toString("base64") }, session);
    if (valid && !settled) { settled = true; resolveCallback(event.request.url); }
    else if (denied) fail(new Error("第三方授权被拒绝。"));
  }
  try {
    throwIfAborted(signal);
    child = launch(executable, ["--remote-debugging-pipe", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "about:blank"],
      { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
    child.stdio[3].on("error", () => {
      pipeBroken = true;
      const error = new Error("OAuth 浏览器写入连接中断。");
      for (const item of pending.values()) { clearTimeout(item.deadline); item.reject(error); }
      pending.clear(); fail(error);
    });
    child.on("error", () => fail(new Error("无法启动 OAuth 浏览器。")));
    child.on("exit", () => {
      for (const item of pending.values()) { clearTimeout(item.deadline); item.reject(new Error("OAuth 浏览器已退出。")); }
      pending.clear(); if (!closing) fail(new Error("OAuth 浏览器在登录完成前退出。"));
    });
    child.stdio[4].on("data", bytes => {
      buffered = Buffer.concat([buffered, bytes]);
      if (buffered.length > MAX_FRAME) { fail(new Error("OAuth 浏览器响应超过上限。")); return; }
      let at;
      while ((at = buffered.indexOf(0)) >= 0) {
        let message; try { message = JSON.parse(buffered.subarray(0, at).toString()); } catch { fail(new Error("OAuth 浏览器协议无效。")); return; }
        buffered = buffered.subarray(at + 1);
        if (pending.has(message.id)) {
          const item = pending.get(message.id); pending.delete(message.id); clearTimeout(item.deadline);
          message.error ? item.reject(new Error("OAuth 浏览器命令失败。")) : item.resolve(message.result);
        } else if (message.method === "Fetch.requestPaused") void paused(message).catch(() => fail(new Error("无法截获 OAuth 回调。")));
      }
    });
    child.stdio[4].on("error", () => fail(new Error("OAuth 浏览器连接中断。")));
    signal?.addEventListener("abort", abort, { once: true });
    throwIfAborted(signal);
    timer = setTimeout(() => fail(new Error("OAuth 登录等待超时，请重新登录。")), timeoutMs);
    const { targetId } = await command("Target.createTarget", { url: "about:blank" });
    session = (await command("Target.attachToTarget", { targetId, flatten: true })).sessionId;
    await command("Fetch.enable", { patterns: [{ urlPattern: `${ANYROUTER_ORIGIN}/oauth/*`, resourceType: "Document", requestStage: "Request" }] }, session);
    await command("Page.navigate", { url: authorization.href }, session);
    return { callback, close };
  } catch (error) { await close(); throw error; }
}
