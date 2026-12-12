import { createHash } from "node:crypto";
import { SiteError, quotaNumber, retryAfterMs, solveWafChallenge, isShieldChallenge, classifySiteMessage, siteMessage, siteFailure, readBoundedText } from "./site-response.mjs";
import { assertSameUser, beijingDay, validCalendarDay, withSiteIdentity } from "./accounts.mjs";
import { browserHeaders } from "./headers.mjs";
import { importCookieHeader, cookieHeader, applySetCookies, mergeCookies } from "./cookies.mjs";
import { ANYROUTER_ORIGIN, deadlineSignal, isConsolePat, isRecord, positiveId, redactedMessage, throwIfAborted, trustedURL, usableModelKey } from "./safety.mjs";

export { mergeCookies };
export { SiteError, quotaNumber, solveWafChallenge, classifySiteMessage, readBoundedText } from "./site-response.mjs";
const EDGE_COOKIE_NAMES = new Set(["acw_tc", "acw_sc__v2", "cdn_sec_tc"]);
export const DAILY_LOG_PAGE_SIZE = 100, MAX_DAILY_LOG_PAGES = 20;
export const MAX_EXTERNAL_AGE_MS = 86400000;
const EXTERNAL_LOG_READ = Symbol("external log read");
const CHECKIN_REQUEST = Symbol("check-in request");
const PAT_KEY_REQUEST = Symbol("PAT Key import");
const PAT_KEY_LIST = "/api/token/?p=1&page_size=100";
const PAT_KEY_DETAIL = /^\/api\/token\/[1-9]\d{0,15}$/;
const PAT_KEY_REVEAL = /^\/api\/token\/[1-9]\d{0,15}\/key$/;
const MODERN_CHECKIN_PATH = "/api/user/checkin";
function latestRecordDay(records) {
  if (!Array.isArray(records)) return "";
  let latest = "";
  for (const item of records) {
    const day = validCalendarDay(item?.checkin_date);
    if (day && day > latest) latest = day;
  }
  return latest;
}
function isBoundedLogPath(path, external = false) {
  const match = /^\/api\/log\/self\?p=([1-9]\d?)&page_size=(\d{1,3})&type=2&start_timestamp=(\d{1,13})&end_timestamp=(\d{1,13})$/.exec(path);
  if (!match) return false;
  const [, page, size, first, last] = match, start = Number(first), end = Number(last);
  return Number(page) <= MAX_DAILY_LOG_PAGES && size === String(DAILY_LOG_PAGE_SIZE) && end >= start &&
    (external ? end - start <= MAX_EXTERNAL_AGE_MS / 1000 : (start + 28800) % 86400 === 0 && end - start < 86400);
}

export function createSiteClient({ fetchImpl = (...args) => fetch(...args), timeoutMs = 30000, now = Date.now } = {}) {
  // The supported console has one fixed origin. All sessions and anonymous
  // pricing share this in-process cooldown; model fetch never uses it.
  let cooldownUntil = 0;
  const challenges = new Map();
  const challengeKey = (account, path) => createHash("sha256").update(JSON.stringify([
    account.siteURL, account.userId, account.browserAccessToken, account.loginGeneration, path.split("?")[0],
  ])).digest("hex");
  const wafCooldownMs = (account, path = "/api/user/self") => Math.max(0, (challenges.get(challengeKey(account, path)) ?? 0) - now());
  function rememberChallenge(account, path, failure) {
    if (!["waf", "captcha"].includes(failure.kind)) return;
    for (const [key, until] of challenges) if (until <= now()) challenges.delete(key);
    const key = challengeKey(account, path);
    challenges.delete(key); challenges.set(key, now() + 600000);
    if (challenges.size > 64) challenges.delete(challenges.keys().next().value);
  }
  const cooldownMs = () => Math.max(0, cooldownUntil - now());
  const limited = () => new SiteError("rate-limit", `AnyRouter 站点限流，请至少 ${Math.ceil(cooldownMs() / 1000)} 秒后重试。`, { status: 429, retryAfterMs: cooldownMs() });
  function rememberLimit(response, data) {
    if (response.status !== 429 && !/http_ratelimit/i.test(response.headers.get("x-tengine-error") ?? "") &&
        !(data?.success === false && siteFailure(response, data, "", "账号请求").kind === "rate-limit")) return false;
    cooldownUntil = Math.max(cooldownUntil, now() + Math.max(60000, retryAfterMs(response.headers, now())));
    return true;
  }


  function openSession(initial, { signal, beforeMutation, allowPatKeyImport = false } = {}) {
    if (initial.siteURL !== ANYROUTER_ORIGIN) throw new SiteError("config", "站点接口只支持 anyrouter.top。");
    let account = { ...initial }, jar;
    const browserToken = account.browserAccessToken;
    if (browserToken !== undefined && !isConsolePat(browserToken)) throw new SiteError("config", "该分支仅支持 PAT 连接。");
    try { jar = importCookieHeader(""); } catch { throw new SiteError("config", "Cookie 状态损坏，请重新登录。"); }
    const budget = deadlineSignal(signal, timeoutMs);
    let identityMismatch = false, verifiedSelf = false;
    const current = () => ({ ...account, session: "", sessionState: undefined });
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
      if (!browserToken && !anonymous) throw new SiteError("reauthorize", "该分支仅支持 PAT 连接。");
      const url = trustedURL(account.siteURL + path).href;
      if (browserToken) {
        const isLog = isBoundedLogPath(path, options[EXTERNAL_LOG_READ] === true && !account.key);
        const isCheckin = path === MODERN_CHECKIN_PATH && options[CHECKIN_REQUEST] === true && isConsolePat(browserToken);
        const isKeyImport = isConsolePat(browserToken) && options[PAT_KEY_REQUEST] === true && (body === undefined
          ? path === PAT_KEY_LIST || PAT_KEY_DETAIL.test(path) : PAT_KEY_REVEAL.test(path));
        if ((!isLog && !isCheckin && !isKeyImport && path !== "/api/user/self") || body !== undefined && !isCheckin && !isKeyImport || anonymous || navigation) {
          throw new SiteError("inactive", "新版控制台令牌只支持本人资料、有界消费日志、签到或已授权 Key 导入。");
        }
        if ((isLog || isCheckin || isKeyImport) && !verifiedSelf) throw new SiteError("identity", "读取日志、导入 Key 或签到前需要校验本站账号身份。");
      }
      if (body !== undefined) { await beforeMutation?.(); throwIfAborted(budget.signal); }
      const attempts = body === undefined && allowChallenge ? 2 : 1;
      for (let attempt = 0; attempt < attempts; attempt++) {
        throwIfAborted(budget.signal);
        if (cooldownMs() > 0) throw limited();
        const wait = browserToken ? wafCooldownMs(account, path) : 0;
        if (wait > 0) throw new SiteError("waf", `站点验证码退避冷却中，请至少 ${Math.ceil(wait / 1000)} 秒后再查；模型调用不受影响。可在官网查看余额，PAT 不绕过验证码。`);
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
          const result = { response, raw, data, status: response.status, cookies: cookieHeader(jar, url, now()) };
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
        if (isConsolePat(browserToken)) rememberChallenge(account, path, failure);
        if (isConsolePat(browserToken)) {
          if (failure.kind === "forbidden" && r.data?.code === "ACCESS_TOKEN_SCOPE_DENIED") {
            const scope = path === "/api/user/self" ? "profile:read"
              : options[CHECKIN_REQUEST] ? options.body === undefined ? "wallet:read" : "wallet:write"
              : options[PAT_KEY_REQUEST] ? options.body === undefined ? "api_key:read" : "api_key:reveal"
              : "usage:read";
            throw new SiteError("forbidden", `个人访问令牌缺少 ${scope} 权限。`, { status: failure.status });
          }
          if (failure.kind === "credentials") throw new SiteError("reauthorize", "个人访问令牌无效、已过期或已撤销，请重新连接 PAT；模型 Key 不受影响。", { status: failure.status });
        }
        if (path === "/api/user/self" && failure.kind === "credentials" && r.data?.code === "ACCESS_TOKEN_LEGACY_RETIRED") {
          throw new SiteError("reauthorize", "站点已停用旧版系统令牌，请改用新版个人访问令牌（PAT）。", { status: failure.status });
        }
        if (failure.kind === "credentials" && (browserToken || path === "/api/user/self" && r.data?.code === "AUTH_UNAUTHORIZED")) {
          throw new SiteError("reauthorize", "PAT 无效、已过期或已撤销，请重新连接；模型 Key 不受影响。", { status: failure.status });
        }
        throw failure;
      }
      return { data: r.data.data, cookies: r.cookies, raw: r.raw, response: r.response };
    }
    async function self() {
      if (!isConsolePat(browserToken)) throw new SiteError("reauthorize", "该分支仅支持 PAT 连接。");
      verifiedSelf = false;
      const r = await request("/api/user/self"); checkIdentity(r.data);
      verifiedSelf = true; return r.data;
    }
    async function profile() { const user = await self(); return { user, account: current(), profileVerified: true }; }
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
      if (!isConsolePat(browserToken)) throw new SiteError("inactive", "签到需要 PAT 连接。");
      const { data } = await request(MODERN_CHECKIN_PATH, { operation, [CHECKIN_REQUEST]: true });
      if (data?.enabled === false) throw new SiteError("inactive", "本站当前没有开放签到。");
      if (data?.enabled !== true || typeof data?.stats?.checked_in_today !== "boolean") {
        throw new SiteError("unavailable", "本站未返回有效的签到状态，未提交签到。");
      }
      if (data.stats.checked_in_today) {
        const recordDay = latestRecordDay(data.stats.records);
        const today = beijingDay(now());
        if (recordDay && recordDay < today) {
          throw new SiteError("unavailable", `站点当前签到日仍为 ${recordDay}（尚未跨日），请稍后重试。`);
        }
        return { success: true, message: "今天已经签到。", ...(recordDay ? { checkinDate: recordDay } : {}), status: 200 };
      }
      const r = await requestRaw(MODERN_CHECKIN_PATH, { operation, [CHECKIN_REQUEST]: true, body: {} });
      if (isConsolePat(browserToken) && r.data?.code === "ACCESS_TOKEN_SCOPE_DENIED") {
        throw new SiteError("forbidden", "个人访问令牌缺少 wallet:write 权限。", { status: r.response.status || 403 });
      }
      if (!r.response.ok || !isRecord(r.data) || typeof r.data.success !== "boolean" || isShieldChallenge(r.response, r.raw)) throw siteFailure(r.response, r.data, r.raw, operation, current());
      // A well-formed but unsuccessful POST is classified from its message (captcha,
      // already, inactive...); only a confirmed success carries a verifiable reward.
      if (!r.data.success) return { success: false, message: redactedMessage(siteMessage(r.data), current()), status: r.status };
      const { quota_awarded, checkin_date } = r.data.data ?? {};
      const checkinDate = validCalendarDay(checkin_date);
      if (!Number.isSafeInteger(quota_awarded) || quota_awarded < 0 || !checkinDate) {
        throw new SiteError("unavailable", "站点未返回可验证的签到结果，请在本站确认。");
      }
      return { success: true, message: "本站签到成功。", quotaAwarded: quota_awarded, checkinDate, status: r.status };
    }
    const externalLogPage = path => {
      if (!browserToken || account.key || !isBoundedLogPath(path, true)) throw new SiteError("inactive", "该账号不支持此站外日志查询。");
      return request(path, { [EXTERNAL_LOG_READ]: true });
    };
    return { requestRaw, request, externalLogPage, self, profile, importPatKey, signIn, snapshot: () => undefined, account: current,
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
    const confirmedDate = validCalendarDay(result.checkinDate);
    return { lastCheckinDay: beijingDay(now()), lastCheckin, ...(confirmedDate ? { confirmedDate } : {}) };
  }
  return { openSession, checkinResult, cooldownMs, wafCooldownMs,
    request: (a, p, o = {}) => run(a, o.signal, op => op.request(p, o)),
    requestRaw: (a, p, o = {}) => run(a, o.signal, op => op.requestRaw(p, o)),
    status: (_a, signal) => run({ siteURL: ANYROUTER_ORIGIN }, signal, op => op.status()),
    self: (a, signal) => run(a, signal, op => op.self()), profile: (a, signal) => run(a, signal, op => op.profile()),
    signIn: (a, signal) => run(a, signal, op => op.signIn()),
  };
}
export const _internal = { classifySiteMessage, isShieldChallenge, retryAfterMs, siteFailure, solveWafChallenge };
