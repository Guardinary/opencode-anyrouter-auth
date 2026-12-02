import { SiteError, quotaNumber, retryAfterMs, solveWafChallenge, isShieldChallenge, classifySiteMessage, siteFailure, readBoundedText } from "./site-response.mjs";
import { Cookie } from "tough-cookie";
import { parseOAuthCallback } from "./oauth-browser.mjs";
import { assertSameUser, beijingDay, withSiteIdentity, OWNED_SESSION_MODES } from "./accounts.mjs";
import { browserHeaders } from "./headers.mjs";
import { restoreSession, importCookieHeader, cookieHeader, applySetCookies, serializeSession, mergeCookies } from "./cookies.mjs";
import { ANYROUTER_ORIGIN, BROWSER_BEARER_EXPIRED, browserBearerExpiryMs, deadlineSignal, isConsolePat, isRecord, positiveId, redactedMessage, throwIfAborted, trustedURL, usableModelKey, validBrowserAccessToken, validLoginRefresh } from "./safety.mjs";

export { mergeCookies };
export { SiteError, quotaNumber, solveWafChallenge, classifySiteMessage, readBoundedText } from "./site-response.mjs";
const EDGE_COOKIE_NAMES = new Set(["acw_tc", "acw_sc__v2"]);
export const DAILY_LOG_PAGE_SIZE = 100, MAX_DAILY_LOG_PAGES = 20;
export const MAX_EXTERNAL_AGE_MS = 86400000;
const EXTERNAL_LOG_READ = Symbol("external log read");
const CHECKIN_REQUEST = Symbol("check-in request");
const PAT_KEY_REQUEST = Symbol("PAT Key import");
const PAT_KEY_LIST = "/api/token/?p=1&page_size=100";
const PAT_KEY_DETAIL = /^\/api\/token\/[1-9]\d{0,15}$/;
const PAT_KEY_REVEAL = /^\/api\/token\/[1-9]\d{0,15}\/key$/;
const MODERN_CHECKIN_PATH = "/api/user/checkin";
function isBoundedLogPath(path, external = false) {
  const match = /^\/api\/log\/self\?p=([1-9]\d?)&page_size=(\d{1,3})&type=2&start_timestamp=(\d{1,13})&end_timestamp=(\d{1,13})$/.exec(path);
  if (!match) return false;
  const [, page, size, first, last] = match, start = Number(first), end = Number(last);
  return Number(page) <= MAX_DAILY_LOG_PAGES && size === String(DAILY_LOG_PAGE_SIZE) && end >= start &&
    (external ? end - start <= MAX_EXTERNAL_AGE_MS / 1000 : (start + 28800) % 86400 === 0 && end - start < 86400);
}

const LOGIN_REFRESH_PATH = "/api/user/auth/refresh";
const LOGIN_REFRESH_COOKIE = "new_api_refresh";

function loginRefreshBinding(response, data, now) {
  const separate = response.headers.getSetCookie?.() ?? [];
  const headers = separate.length ? separate : (response.headers.get("set-cookie") ?? "").split(/,(?=\s*[^;,=\s]+=)/);
  const named = headers.flatMap(line => line.split(/,(?=\s*[^;,=\s]+=)/)).filter(line => /^\s*new_api_refresh\s*=/.test(line));
  if (named.length !== 1 || named[0].length > 8192) return undefined;
  const cookie = Cookie.parse(named[0]);
  if (!cookie || cookie.path !== "/api/user/auth" || cookie.domain || !cookie.httpOnly || cookie.sameSite !== "strict") return undefined;
  const sessionExpiry = data?.session?.expires_at;
  if (!Number.isSafeInteger(sessionExpiry) || !Number.isSafeInteger(sessionExpiry * 1000)) return undefined;
  const expiresAt = Math.min(sessionExpiry * 1000, cookie.expiryTime(new Date(now)));
  const binding = { sid: data.session.sid, value: cookie.value, expiresAt };
  return expiresAt > now && validLoginRefresh(binding, data.access_token, data.user?.id) ? binding : undefined;
}

export function createSiteClient({ fetchImpl = (...args) => fetch(...args), timeoutMs = 30000, now = Date.now } = {}) {
  // The supported console has one fixed origin. All sessions and anonymous
  // pricing share this in-process cooldown; model fetch never uses it.
  let cooldownUntil = 0;
  const cooldownMs = () => Math.max(0, cooldownUntil - now());
  const limited = () => new SiteError("rate-limit", `AnyRouter 站点限流，请至少 ${Math.ceil(cooldownMs() / 1000)} 秒后重试。`, { status: 429, retryAfterMs: cooldownMs() });
  function rememberLimit(response, data) {
    if (response.status !== 429 && !/http_ratelimit/i.test(response.headers.get("x-tengine-error") ?? "") &&
        !(data?.success === false && siteFailure(response, data, "", "账号请求").kind === "rate-limit")) return false;
    cooldownUntil = Math.max(cooldownUntil, now() + Math.max(60000, retryAfterMs(response.headers, now())));
    return true;
  }
  async function refreshLoginSession(account, signal, beforeRefresh) {
    const old = account.loginRefresh;
    if (account.siteURL !== ANYROUTER_ORIGIN || !OWNED_SESSION_MODES.has(account.mode) ||
        !validLoginRefresh(old, account.browserAccessToken, account.userId) || old.expiresAt <= now()) {
      throw new SiteError("reauthorize", "AnyRouter 续期会话无效或已过期，请重新登录；模型 Key 不受影响。");
    }
    throwIfAborted(signal);
    if (cooldownMs() > 0) throw limited();
    const headers = browserHeaders();
    headers.set("origin", ANYROUTER_ORIGIN);
    headers.set("referer", `${ANYROUTER_ORIGIN}/`);
    headers.set("x-auth-session", old.sid);
    headers.set("cookie", `${LOGIN_REFRESH_COOKIE}=${old.value}`);
    headers.set("cache-control", "no-store");
    // Read-only WAF bootstrap happens before durable retirement. Only edge
    // cookies join the single refresh request; they are never persisted.
    const bootstrap = openSession({ siteURL: ANYROUTER_ORIGIN }, { signal });
    try {
      const { cookies } = await bootstrap.request("/api/status", { anonymous: true });
      const edge = cookies.split(";").map(part => part.trim()).filter(part => EDGE_COOKIE_NAMES.has(part.split("=")[0]));
      headers.set("cookie", [...edge, `${LOGIN_REFRESH_COOKIE}=${old.value}`].join("; "));
    } finally { bootstrap.close(); }
    if (old.expiresAt <= now()) throw new SiteError("reauthorize", "AnyRouter 可续期会话已过期，请重新登录。");
    await beforeRefresh?.();
    throwIfAborted(signal);
    if (old.expiresAt <= now()) throw new SiteError("reauthorize", "AnyRouter 可续期会话已过期，请重新登录。");
    try {
      const response = await fetchImpl(`${ANYROUTER_ORIGIN}${LOGIN_REFRESH_PATH}`,  { method: "POST", headers, redirect: "manual", signal });
      if (rememberLimit(response)) { void response.body?.cancel().catch(() => {}); throw limited(); }
      const raw = await readBoundedText(response, 2 * 1024 * 1024, { signal, timeoutMs });
      let data; try { data = JSON.parse(raw); } catch {}
      if (rememberLimit(response, data)) throw limited();
      if (!response.ok || data?.success !== true || isShieldChallenge(response, raw)) throw new Error();
      const bundle = data.data;
      const binding = loginRefreshBinding(response, bundle, now());
      const expires = browserBearerExpiryMs(bundle?.access_token);
      if (bundle?.token_type !== "Bearer" || positiveId(bundle.user?.id) !== account.userId || bundle.access_token === account.key ||
          !binding || binding.sid !== old.sid || binding.value === old.value || !Number.isSafeInteger(bundle.access_expires_at) ||
          expires !== bundle.access_expires_at * 1000 || now() >= expires) throw new Error();
      return { ...account, browserAccessToken: bundle.access_token, loginRefresh: { ...binding, expiresAt: Math.min(binding.expiresAt, old.expiresAt) } };
    } catch (error) {
      throwIfAborted(signal);
      if (error instanceof SiteError && error.kind === "rate-limit") throw error;
      throw new SiteError("reauthorize", "AnyRouter 会话续期未确认，未重试旧凭据；请重新登录，模型 Key 不受影响。");
    }
  }

  function openSession(initial, { signal, beforeMutation, allowPatKeyImport = false } = {}) {
    if (initial.siteURL !== ANYROUTER_ORIGIN) throw new SiteError("config", "站点接口只支持 anyrouter.top。");
    let account = { ...initial }, jar;
    const browserToken = account.browserAccessToken;
    if (browserToken !== undefined && !validBrowserAccessToken(browserToken)) throw new SiteError("config", "浏览器 Bearer 无效，请通过 GitHub/LinuxDO 独立登录或 PAT 重新连接。");
    const expires = browserBearerExpiryMs(browserToken);
    const requireFreshBearer = () => {
      if (expires !== undefined && now() >= expires) throw new SiteError("reauthorize", BROWSER_BEARER_EXPIRED);
    };
    try { jar = browserToken ? importCookieHeader("") : restoreSession(account, now()); } catch { throw new SiteError("config", "Cookie 状态损坏，请重新登录。"); }
    const budget = deadlineSignal(signal, timeoutMs);
    let identityMismatch = false, verifiedSelf = false;
    const snapshot = () => browserToken ? undefined : serializeSession(jar, now());
    const current = () => ({ ...account, sessionState: snapshot(), session: browserToken ? "" : cookieHeader(jar, `${account.siteURL}/api/user/self`, now()) });
    const checkIdentity = user => {
      try { account = withSiteIdentity(account, user); } catch {
        identityMismatch = true; throw new SiteError("identity", "站点返回的用户 ID 不一致，未更新当前账号。");
      }
    };
    async function requestRaw(path, options = {}) {
      throwIfAborted(budget.signal);
      const { body, anonymous = false, navigation = false, allowChallenge = true, operation = "账号请求" } = options;
      if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) throw new SiteError("config", "站点路径无效。");
      // rc.52 dashboard routes authenticate from Authorization Bearer only; no Cookie
      // or opaque-token fallback. Anonymous bootstrap requests (login WAF/status) stay.
      if (!browserToken && !anonymous) throw new SiteError("reauthorize", "本站（rc.52）仅接受 Authorization Bearer；旧 Cookie、密码或旧系统令牌账号请通过 GitHub/LinuxDO 独立登录或改用 PAT 重新连接。模型 Key 不受影响。");
      const url = trustedURL(account.siteURL + path).href;
      if (browserToken) {
        const isLog = isBoundedLogPath(path, options[EXTERNAL_LOG_READ] === true && !account.key);
        const isCheckin = path === MODERN_CHECKIN_PATH && options[CHECKIN_REQUEST] === true && expires !== undefined;
        const isKeyImport = isConsolePat(browserToken) && options[PAT_KEY_REQUEST] === true && (body === undefined
          ? path === PAT_KEY_LIST || PAT_KEY_DETAIL.test(path) : PAT_KEY_REVEAL.test(path));
        if ((!isLog && !isCheckin && !isKeyImport && path !== "/api/user/self") || body !== undefined && !isCheckin && !isKeyImport || anonymous || navigation) {
          throw new SiteError("inactive", "新版控制台令牌只读本人资料或有界消费日志，暂不支持其他操作。");
        }
        if ((isLog || isCheckin || isKeyImport) && !verifiedSelf) throw new SiteError("identity", "读取日志、导入 Key 或签到前需要校验本站账号身份。");
      }
      if (body !== undefined) { await beforeMutation?.(); throwIfAborted(budget.signal); }
      const attempts = body === undefined && allowChallenge ? 2 : 1;
      for (let attempt = 0; attempt < attempts; attempt++) {
        throwIfAborted(budget.signal);
        requireFreshBearer();
        if (cooldownMs() > 0) throw limited();
        const headers = browserHeaders();
        headers.set("referer", account.siteURL + (navigation ? "/login" : "/"));
        headers.set("cache-control", "no-store");
        if (navigation) { headers.set("accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"); headers.set("sec-fetch-mode", "navigate"); headers.set("sec-fetch-dest", "document"); }
        const cookies = cookieHeader(jar, url, now()); if (cookies) headers.set("cookie", cookies);
        if (browserToken) headers.set("authorization", `Bearer ${browserToken}`);
        else headers.set("new-api-user", anonymous ? "-1" : account.userId || "-1");
        if (body !== undefined) { headers.set("content-type", "application/json"); headers.set("origin", account.siteURL); }
        if (operation === "每日签到") headers.set("x-requested-with", "XMLHttpRequest");
        let response;
        try {
          response = await fetchImpl(url, { method: body === undefined ? "GET" : "POST", headers,
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}), redirect: "manual", signal: budget.signal });
          // The Bearer operation may retain edge cookies in memory, never refresh cookies.
          applySetCookies(jar, response.headers, url, now(), browserToken ? EDGE_COOKIE_NAMES : undefined);
          if (rememberLimit(response)) { void response.body?.cancel().catch(() => {}); throw limited(); }
          const raw = await readBoundedText(response, 2 * 1024 * 1024, { signal: budget.signal, timeoutMs });
          let data; try { data = JSON.parse(raw); } catch {}
          if (rememberLimit(response, data)) throw limited();
          const result = { response, raw, data, status: response.status, cookies: cookieHeader(jar, url, now()), sessionState: snapshot() };
          const tengine = response.headers.get("x-tengine-error") ?? "";
          if (body === undefined && attempt + 1 < attempts && !/http_ratelimit|http_security_level_rule/i.test(tengine) && isShieldChallenge(response, raw)) {
            const solution = solveWafChallenge(raw);
            if (solution) { applySetCookies(jar, new Headers({ "set-cookie": `${solution}; Path=/; Secure; Max-Age=3600` }), url, now()); continue; }
          }
          return result;
        } catch (error) {
          if (budget.signal.aborted) throw budget.signal.reason;
          if (error instanceof SiteError) throw error;
          throw new SiteError("unavailable", "站点请求失败或超时，请检查账号代理与网络。");
        }
      }
    }
    async function request(path, options = {}) {
      const r = await requestRaw(path, options);
      if (!r.response.ok || !isRecord(r.data) || r.data.success !== true || isShieldChallenge(r.response, r.raw)) {
        const failure = siteFailure(r.response, r.data, r.raw, options.operation ?? "账号请求", current());
        if (isConsolePat(browserToken)) {
          if (failure.kind === "forbidden" && r.data?.code === "ACCESS_TOKEN_SCOPE_DENIED") {
            const scope = path === "/api/user/self" ? "profile:read" : options[PAT_KEY_REQUEST]
              ? options.body === undefined ? "api_key:read" : "api_key:reveal" : "usage:read";
            throw new SiteError("forbidden", `个人访问令牌缺少 ${scope} 权限。`, { status: failure.status });
          }
          if (failure.kind === "credentials") throw new SiteError("reauthorize", "个人访问令牌无效、已过期或已撤销，请重新连接 PAT；模型 Key 不受影响。", { status: failure.status });
        }
        if (path === "/api/user/self" && failure.kind === "credentials" && r.data?.code === "ACCESS_TOKEN_LEGACY_RETIRED") {
          throw new SiteError("reauthorize", "站点已停用旧版系统令牌，请改用新版个人访问令牌（PAT）。", { status: failure.status });
        }
        if (failure.kind === "credentials" && (browserToken || path === "/api/user/self" && r.data?.code === "AUTH_UNAUTHORIZED")) {
          throw new SiteError("reauthorize", "本站控制台凭据已失效或不再受支持，请通过 GitHub/LinuxDO 独立登录或 PAT 重新连接；模型 Key 不受影响。", { status: failure.status });
        }
        throw failure;
      }
      requireFreshBearer();
      return { data: r.data.data, cookies: r.cookies, sessionState: r.sessionState, raw: r.raw, response: r.response };
    }
    async function self() {
      if (!browserToken) {
        // rc.52 requires an Authorization Bearer; retired Cookie/password/opaque
        // records report the migration locally without any network request.
        throw new SiteError("reauthorize", "本站（rc.52）仅接受浏览器登录 Bearer 或 PAT；旧 Cookie／密码账号请通过 GitHub/LinuxDO 独立登录或 PAT 重新连接，模型 Key 不受影响。");
      }
      verifiedSelf = false;
      const r = await request("/api/user/self"); checkIdentity(r.data);
      verifiedSelf = true; return r.data;
    }
    async function profile() { const user = await self(); return { user, account: current(), profileVerified: true }; }
    async function login({ allowModern = false } = {}) {
      if (!account.username || !account.password) throw new SiteError("credentials", "需要 AnyRouter 站点用户名和密码。");
      // Bootstrap the known WAF read-only. Both login and sign_in POSTs are single-shot.
      let info;
      try { info = await request("/api/status", { anonymous: true }); }
      catch (error) {
        if (error.kind !== "waf") throw error;
        await requestRaw("/login", { anonymous: true, navigation: true });
        info = await request("/api/status", { anonymous: true });
      }
      if (!isRecord(info.data) || typeof info.data.turnstile_check !== "boolean") throw new SiteError("unavailable", "站点没有返回明确的登录验证配置。");
      if (info.data.turnstile_check) throw new SiteError("captcha", "AnyRouter 开启了 Turnstile，请在浏览器登录后导入本站会话。");
      const modern = Object.hasOwn(info.data, "password_login_encryption_enabled");
      if (modern && !allowModern) throw new SiteError("reauthorize", "检测到新版控制台；不会在后台使用旧密码，请通过浏览器或 PAT 重新连接。");
      if (info.data.password_login_enabled === false || modern && (info.data.password_login_enabled !== true || info.data.password_login_encryption_enabled !== false)) {
        throw new SiteError("inactive", "站点未确认支持普通密码登录，请使用浏览器登录或 PAT。");
      }
      const r = await request("/api/user/login?turnstile=", { anonymous: true, body: { username: account.username, password: account.password }, operation: "密码登录" });
      if (r.data?.flow_token || r.data?.require_2fa) throw new SiteError("captcha", "站点要求额外登录验证，请在浏览器完成后导入会话。");
      if (modern || isRecord(r.data?.user) || r.data?.token_type === "Bearer") {
        if (!allowModern) throw new SiteError("reauthorize", "站点返回新版登录凭据，请使用浏览器或 PAT 重新连接。");
        const { access_token: token, token_type: scheme, access_expires_at: expiry, user } = r.data ?? {};
        const deadline = browserBearerExpiryMs(token);
        if (scheme !== "Bearer" || !Number.isSafeInteger(expiry) || deadline === undefined || expiry * 1000 !== deadline || now() >= deadline || !positiveId(user?.id)) {
          throw new SiteError("unavailable", "站点未返回有效的新版登录信息，请使用浏览器登录或 PAT。");
        }
        checkIdentity(user);
        const loginRefresh = account.mode === "password" ? loginRefreshBinding(r.response, r.data, now()) : undefined;
        if (!loginRefresh) throw new SiteError("unavailable", "本站未提供有效的独立续期会话，密码登录未完成。");
        return { user, status: info.data, account: { ...account, password: "", session: "", sessionState: undefined, accessToken: "", checkinEnabled: false, browserAccessToken: token, loginRefresh } };
      }
      checkIdentity(r.data);
      return { user: r.data, status: info.data, account: current() };
    }
    async function beginOAuth(provider) {
      if (!["github", "linuxdo"].includes(provider) || account.mode !== provider || browserToken) throw new SiteError("inactive", "OAuth 登录方式无效。");
      const { data: status } = await request("/api/status", { anonymous: true });
      const client = status?.[`${provider}_client_id`];
      if (status?.[`${provider}_oauth`] !== true || typeof client !== "string" || !client) throw new SiteError("inactive", "本站未开放这种 OAuth 登录。");
      const { data } = await request("/api/oauth/state", { anonymous: true, body: { provider, intent: "login" }, operation: "创建 OAuth 登录" });
      if (typeof data?.flow_token !== "string" || !/^[A-Za-z0-9_-]{16,256}$/.test(data.flow_token) ||
          !Number.isSafeInteger(data.expires_at) || !Number.isSafeInteger(data.expires_at * 1000) || data.expires_at * 1000 <= now()) {
        throw new SiteError("unavailable", "本站未返回有效的 OAuth 登录流程。");
      }
      const url = new URL(provider === "github" ? "https://github.com/login/oauth/authorize" : "https://connect.linux.do/oauth2/authorize");
      url.searchParams.set("client_id", client); url.searchParams.set("state", data.flow_token);
      if (provider === "github") url.searchParams.set("scope", "user:email");
      else url.searchParams.set("response_type", "code");
      const edgeState = snapshot();
      edgeState.jar.cookies = edgeState.jar.cookies.filter(cookie => EDGE_COOKIE_NAMES.has(cookie.key));
      return { url: url.href, state: data.flow_token, expiresAt: data.expires_at * 1000, edgeState };
    }
    async function completeOAuth(value, provider, flow) {
      if (!["github", "linuxdo"].includes(provider) || account.mode !== provider || browserToken || now() >= flow.expiresAt) throw new SiteError("reauthorize", "OAuth 登录流程无效或已过期。");
      const { code, state } = parseOAuthCallback(value, provider, flow.state);
      // GET exchange is semantically mutating. Never replay an authorization code.
      const { data, response } = await request(`/api/oauth/${provider}?${new URLSearchParams({ code, state })}`, { anonymous: true, allowChallenge: false, operation: "OAuth 登录" });
      if (data?.flow_token || data?.require_verification || data?.require_2fa) throw new SiteError("captcha", "本站要求额外登录验证，请在独立登录窗口完成验证；也可改用 PAT。");
      const binding = loginRefreshBinding(response, data, now()), expiry = browserBearerExpiryMs(data?.access_token);
      if (!binding || data?.token_type !== "Bearer" || !Number.isSafeInteger(data.access_expires_at) || expiry !== data.access_expires_at * 1000 || now() >= expiry) {
        throw new SiteError("unavailable", "本站未提供有效的独立 OAuth 续期会话。");
      }
      checkIdentity(data.user);
      return { user: data.user, account: { ...account, browserAccessToken: data.access_token, loginRefresh: binding, session: "", sessionState: undefined, accessToken: "", password: "", checkinEnabled: false } };
    }
    async function importPatKey(selection = "") {
      if (!allowPatKeyImport || !isConsolePat(browserToken)) throw new SiteError("inactive", "未授权导入已有模型 Key。");
      if (!verifiedSelf) throw new SiteError("identity", "导入模型 Key 前需要验证 PAT 的账号身份。");
      const id = positiveId(selection);
      if (selection && !id) throw new SiteError("selection", "模型 Key ID 必须是正整数。");
      const options = { operation: "读取已有模型 Key", [PAT_KEY_REQUEST]: true };
      const { data } = await request(id ? `/api/token/${id}` : PAT_KEY_LIST, options);
      const items = id ? [data] : data?.items;
      if (!Array.isArray(items) || !id && (data.page !== 1 || data.page_size !== 100 || data.total !== items.length || items.length > 100)) {
        throw new SiteError("selection", "站点 Key 列表不完整，请填写目标 Key ID。");
      }
      const seen = new Set(), candidates = [];
      for (const item of items) {
        const keyId = positiveId(item?.id);
        if (!isRecord(item) || !keyId || seen.has(keyId) || positiveId(item.user_id) !== account.userId || id && keyId !== id) {
          throw new SiteError("identity", "站点未确认模型 Key 身份，未读取完整 Key。");
        }
        seen.add(keyId);
        const exp = quotaNumber(item.expired_time), remain = quotaNumber(item.remain_quota);
        if (item.status === 1 && (exp === -1 || exp !== null && exp > now() / 1000) && (item.unlimited_quota === true || remain !== null && remain > 0)) candidates.push(keyId);
      }
      if (candidates.length !== 1) throw new SiteError("selection", candidates.length
        ? `有多把可用模型 Key，请从站点令牌页选填 Key ID（${candidates.slice(0, 8).join("、")}${candidates.length > 8 ? "…" : ""}）。`
        : "没有可用模型 Key；可改选仅连接控制台或手填已有 Key。");
      const keyId = candidates[0];
      const { data: revealed } = await request(`/api/token/${keyId}/key`, { ...options, body: {} });
      const raw = revealed?.key;
      if (!usableModelKey(raw) || !/^(?:sk-)?[A-Za-z0-9_-]{16,512}$/.test(raw)) throw new SiteError("selection", "站点没有返回有效的完整模型 Key。");
      return { keyId, key: raw.startsWith("sk-") ? raw : `sk-${raw}` };
    }
    async function signIn() {
      const operation = "每日签到";
      // rc.52 has no /api/user/sign_in; only the modern Bearer check-in exists.
      if (!browserToken) throw new SiteError("inactive", "本站（rc.52）不提供旧式签到 POST；请用浏览器登录 JWT 或 PAT。");
      const { data } = await request(MODERN_CHECKIN_PATH, { operation, [CHECKIN_REQUEST]: true });
      if (data?.enabled === false) throw new SiteError("inactive", "本站当前没有开放签到。");
      if (data?.enabled !== true || typeof data?.stats?.checked_in_today !== "boolean") {
        throw new SiteError("unavailable", "本站未返回有效的签到状态，未提交签到。");
      }
      if (data.stats.checked_in_today) return { success: true, message: "今天已经签到。", status: 200 };
      const r = await requestRaw(MODERN_CHECKIN_PATH, { operation, [CHECKIN_REQUEST]: true, body: {} });
      if (!r.response.ok || !isRecord(r.data) || typeof r.data.success !== "boolean" || isShieldChallenge(r.response, r.raw)) throw siteFailure(r.response, r.data, r.raw, operation, current());
      // A well-formed but unsuccessful POST is classified from its message (captcha,
      // already, inactive...); only a confirmed success carries a verifiable reward.
      if (!r.data.success) return { success: false, message: redactedMessage(r.data.message ?? "", current()), status: r.status };
      const { quota_awarded, checkin_date } = r.data.data ?? {};
      const date = typeof checkin_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(checkin_date) ? new Date(checkin_date) : null;
      if (!Number.isSafeInteger(quota_awarded) || quota_awarded < 0 || !date || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== checkin_date) {
        throw new SiteError("unavailable", "站点未返回可验证的签到结果，请在本站确认。");
      }
      return { success: true, message: "本站签到成功。", quotaAwarded: quota_awarded, status: r.status };
    }
    const externalLogPage = path => {
      if (!browserToken || account.key || !isBoundedLogPath(path, true)) throw new SiteError("inactive", "该账号不支持此站外日志查询。");
      return request(path, { [EXTERNAL_LOG_READ]: true });
    };
    return { requestRaw, request, externalLogPage, login, beginOAuth, completeOAuth, self, profile, importPatKey, signIn, snapshot, account: current,
      safeToPersist: () => !identityMismatch, signal: budget.signal,
      status: () => request("/api/status", { anonymous: true }), close: () => budget.close() };
  }
  async function run(account, signal, call) { const op = openSession(account, { signal }); try { return await call(op); } finally { op.close(); } }
  function checkinResult(result, quotaPerUnit = 500000) {
    const message = result.message || "";
    const classified = classifySiteMessage(message, result.status);
    const outcome = ["captcha", "ineligible", "inactive"].includes(classified) ? classified :
      result.success ? !message || classified === "done" ? "done" : "claimed" : classified ?? "failed";
    const lastCheckin = { outcome, message: message || (outcome === "done" ? "今日已签到，没有新的可领取额度。" : "站点未确认签到成功。") };
    if (outcome === "claimed") {
      const reward = result.quotaAwarded !== undefined ? result.quotaAwarded / quotaPerUnit : NaN;
      if (Number.isFinite(reward) && reward > 0) lastCheckin.credit = reward;
    }
    return { lastCheckinDay: beijingDay(now()), lastCheckin };
  }
  return { openSession, checkinResult, cooldownMs, refreshLoginSession,
    request: (a, p, o = {}) => run(a, o.signal, op => op.request(p, o)),
    requestRaw: (a, p, o = {}) => run(a, o.signal, op => op.requestRaw(p, o)),
    status: (a, signal) => run(a, signal, op => op.status()), login: (a, signal) => run(a, signal, op => op.login()),
    self: (a, signal) => run(a, signal, op => op.self()), profile: (a, signal) => run(a, signal, op => op.profile()),
    signIn: (a, signal) => run(a, signal, op => op.signIn()),
  };
}
export const _internal = { classifySiteMessage, isShieldChallenge, retryAfterMs, siteFailure, solveWafChallenge };
