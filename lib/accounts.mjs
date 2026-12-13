import { createHash, randomUUID } from "node:crypto";
import { ANYROUTER_ORIGIN, isConsolePat, isRecord, positiveId, trustedURL, usableModelKey } from "./safety.mjs";

export const PROVIDER = "anyrouter";
export const SITES = Object.freeze({ top: ANYROUTER_ORIGIN });
export const PLACEHOLDER_KEY = "anyrouter";
const MODES = new Set(["api-key", "access-token"]);
const text = v => typeof v === "string" || typeof v === "number" ? String(v).trim() : "";
const emailText = v => /^[^\s@]+@[^\s@]+$/.test(text(v)) ? text(v) : "";

export function normalizeBase(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("端点地址无效"); }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("端点必须是不含凭据、查询或片段的 http(s) 基础地址。");
  }
  return url.href.replace(/\/+$/, "");
}
export function protocolBase(base, protocol = "responses") {
  const normalized = normalizeBase(base);
  const version = protocol === "gemini" ? "v1beta" : "v1";
  return /\/(?:v1|v1beta)$/.test(normalized) ? normalized.replace(/\/(?:v1|v1beta)$/, `/${version}`) : `${normalized}/${version}`;
}
export function normalizeApiBase(value) {
  try { trustedURL(value, { base: true }); } catch { throw new Error("API 端点只支持不含凭据的 anyrouter.top/v1 地址"); }
  return protocolBase(normalizeBase(value));
}
// Fields that only exist on retired flat/metadata records. A native
// {type:"api", key} record carries none of them and stays supported.
const LEGACY_ACCOUNT_FIELDS = ["username", "password", "session", "cookie", "cookies", "sessionState", "accessToken", "endpoint", "apiEndpoint", "site", "siteURL", "siteHeaders", "headers", "email", "label", "retryAfterSeconds"];
const hasLegacyFields = value => isRecord(value) && LEGACY_ACCOUNT_FIELDS.some(key => value[key] !== undefined);
function savedState(auth) {
  if (auth?.type !== "oauth") return {};
  let state;
  try { state = JSON.parse(auth.refresh); } catch {}
  if (isRecord(state) && state.provider === PROVIDER && state.schema === 2 &&
      (state.mode === "session" || state.mode === "legacy-session")) {
    throw new Error("该账号属于已下线的 OAuth 会话；请使用 PAT 重新连接。");
  }
  if (!isRecord(state) || state.provider !== PROVIDER || state.schema !== 2 || !MODES.has(state.mode)) {
    throw new Error("该账号不是 PAT 账号，请使用 PAT 重新连接。");
  }
  return state;
}

export function readAccount(auth, provider = {}, now = Date.now()) {
  if (!auth) return null;
  if (!["api", "oauth"].includes(auth.type)) throw new Error("不支持的 AnyRouter 认证类型");
  if (auth.type === "api" && (hasLegacyFields(auth) || hasLegacyFields(auth.metadata))) {
    throw new Error("该账号为已下线的旧格式，请使用 PAT 重新连接。");
  }
  const saved = savedState(auth);
  const get = key => auth.type === "oauth" ? saved[key] : undefined;
  const username = text(get("username"));
  const mode = auth.type === "api" ? "api-key" : saved.mode;
  const siteURL = normalizeBase(text(get("siteURL") || provider.siteURL) || SITES.top);
  if (siteURL !== ANYROUTER_ORIGIN) throw new Error("AnyRouter 站点接口只支持 anyrouter.top，请重新连接该账号。");
  const apiBase = get("apiBase") || provider.endpoint;
  const key = text(auth.type === "oauth" ? auth.access : auth.key);
  const browserAccessToken = saved.browserAccessToken;
  if (mode === "access-token" && !isConsolePat(browserAccessToken)) throw new Error("PAT 账号缺少有效的 nap_ 令牌，请重新连接。");
  if (browserAccessToken && browserAccessToken === key) throw new Error("PAT 不能作为模型 Key 使用。");
  const { accessToken: _at, password: _pw, label: _lb, headers: _hd, retryAfterSeconds: _ra, siteHeaders: _sh, session: _se, cookie: _ck, cookies: _cc, sessionState: _ss, endpoint: _ep, apiEndpoint: _ae, ...savedRest } = saved;
  const account = {
    ...savedRest, schema: 2, provider: PROVIDER, mode, site: "top", siteURL,
    apiBase: apiBase ? normalizeApiBase(apiBase) : "",
    key: key === PLACEHOLDER_KEY ? "" : key,
    hasModelKey: saved.hasModelKey !== false && usableModelKey(key),
    keyId: text(get("keyId")), userId: text(get("userId")), username,
    email: emailText(get("email")),
    session: "", sessionState: undefined,
    loginGeneration: text(get("loginGeneration")),
    lastCheckinDay: text(get("lastCheckinDay")), lastCheckin: get("lastCheckin") ?? null,
  };
  if (mode === "access-token" && !positiveId(account.userId)) throw new Error("站点用户 ID 无效，请重新连接该账号");
  return account;
}

export function accountCapabilities(account) {
  const pat = account?.mode === "access-token" && isConsolePat(account?.browserAccessToken) && positiveId(account?.userId);
  return {
    inference: !!(account?.hasModelKey && usableModelKey(account.key)),
    usage: !!pat,
    checkin: !!pat,
  };
}

export function saveAccount(account, previous = {}, now = Date.now()) {
  if (!MODES.has(account.mode)) throw new Error("无法识别的 AnyRouter 账号模式。");
  const hasModelKey = usableModelKey(account.key);
  if (account.mode === "api-key" && !hasModelKey) throw new Error("模型 API Key 账号必须有推理 key。");
  if (account.mode === "access-token") {
    if (!positiveId(account.userId)) throw new Error("站点没有提供有效账号 ID。");
    if (!isConsolePat(account.browserAccessToken)) throw new Error("PAT 账号必须提供有效的 nap_ 令牌。");
  }
  const old = previous.type === "oauth" ? savedState(previous) : {};
  const state = { ...old, ...account, schema: 2, provider: PROVIDER, hasModelKey,
    loginGeneration: account.loginGeneration || old.loginGeneration || randomUUID() };
  delete state.key;
  delete state.loginRefresh;
  delete state.usagePat;
  delete state.checkinEnabled;
  delete state.sessionState;
  delete state.accessToken;
  for (const name of ["session", "cookie", "cookies", "label", "headers", "retryAfterSeconds", "siteHeaders", "endpoint", "apiEndpoint", "password"]) delete state[name];
  const result = { ...previous, type: "oauth", access: hasModelKey ? account.key : PLACEHOLDER_KEY,
    refresh: JSON.stringify(state), expires: 0,
    accountId: text(previous.accountId) || emailText(account.email) || text(account.username) || `AnyRouter ${account.userId || "model"}`,
    ...(account.userId ? { uid: `${PROVIDER}:${account.userId}` } : {}) };
  for (const name of ["key", "session", "cookie", "cookies", "sessionState", "accessToken", "password", "loginGeneration"]) delete result[name];
  if (isRecord(result.metadata)) {
    result.metadata = { ...result.metadata };
    for (const name of ["session", "cookie", "cookies", "sessionState", "accessToken", "password", "loginGeneration"]) delete result.metadata[name];
  }
  return result;
}

export function patchAccountAuth(latest, patch, now = Date.now()) {
  const account = readAccount(latest, {}, now);
  if (!account) throw new Error("账号已移除");
  const allowed = new Set(["lastCheckinDay", "lastCheckin", "username", "email"]);
  for (const name of Object.keys(patch)) if (!allowed.has(name)) throw new Error("不允许的账号状态修改");
  return saveAccount({ ...account, ...patch }, latest, now);
}

export function credentialSnapshot(auth) {
  if (!auth) return "logged-out";
  return createHash("sha256").update(JSON.stringify([auth.type, auth.key, auth.access, auth.refresh])).digest("hex");
}
export function withSiteIdentity(account, user) {
  const userId = assertSameUser(account, user);
  return { ...account, userId, username: text(user.username ?? account.username), email: emailText(user.email ?? account.email) };
}
export function assertSameUser(account, user) {
  const id = positiveId(user?.id);
  if (!id || account?.userId && id !== account.userId) throw new Error("站点返回的用户 ID 不一致或缺失，未替换账号凭据。");
  return id;
}
export function beijingDay(now = Date.now()) { return new Date(now + 8 * 3600000).toISOString().slice(0, 10); }
export function validCalendarDay(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return "";
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : "";
}
