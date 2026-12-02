import { createHash, randomUUID } from "node:crypto";
import { ANYROUTER_ORIGIN, browserBearerExpiryMs, isConsolePat, isRecord, positiveId, trustedURL, usableModelKey, validBrowserAccessToken, validLoginRefresh } from "./safety.mjs";

export const PROVIDER = "anyrouter";
export const SITES = Object.freeze({ top: ANYROUTER_ORIGIN });
export const PLACEHOLDER_KEY = "anyrouter";
const MODES = new Set(["api-key", "access-token", "password", "github", "linuxdo"]);
const CHECKIN_MODES = new Set(["password", "github", "linuxdo"]);
export const OWNED_SESSION_MODES = new Set(["password", "github", "linuxdo"]);
const validStoredBearer = (mode, token) => mode === "access-token" ? isConsolePat(token) :
  ["github", "linuxdo"].includes(mode) && validBrowserAccessToken(token) ||
  mode === "password" && browserBearerExpiryMs(token) !== undefined;
const text = v => typeof v === "string" || typeof v === "number" ? String(v).trim() : "";
const emailText = v => /^[^\s@]+@[^\s@]+$/.test(text(v)) ? text(v) : "";
const optedIn = v => v === true || v === "true" || v === "yes";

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
  // session/legacy-session are retired. Detect them before the generic
  // unknown-format error so users get an actionable reconnection message.
  if (isRecord(state) && state.provider === PROVIDER && state.schema === 2 &&
      (state.mode === "session" || state.mode === "legacy-session")) {
    throw new Error("该账号为已下线的旧会话类型，请通过 GitHub/LinuxDO 独立登录或 PAT 重新连接。");
  }
  if (!isRecord(state) || state.provider !== PROVIDER || state.schema !== 2 || !MODES.has(state.mode)) {
    throw new Error("无法识别的 AnyRouter 账号格式，请重新连接该账号。");
  }
  return state;
}

export function readAccount(auth, provider = {}, now = Date.now()) {
  if (!auth) return null;
  if (!["api", "oauth"].includes(auth.type)) throw new Error("不支持的 AnyRouter 认证类型");
  if (auth.type === "api" && (hasLegacyFields(auth) || hasLegacyFields(auth.metadata))) {
    throw new Error("该账号为已下线的旧格式，请通过 GitHub/LinuxDO 独立登录或 PAT 重新连接。");
  }
  const saved = savedState(auth);
  const get = key => auth.type === "oauth" ? saved[key] : undefined;
  const username = text(get("username"));
  const accessToken = text(get("accessToken"));
  if (saved.mode === "access-token" && accessToken && !isConsolePat(accessToken)) throw new Error("旧版系统令牌已停用，请改用 nap_ 开头的新版个人访问令牌（PAT）或浏览器登录。");
  const mode = saved.mode ?? "api-key";
  const site = "top";
  const siteURL = normalizeBase(text(get("siteURL") || provider.siteURL) || SITES.top);
  if (siteURL !== ANYROUTER_ORIGIN) throw new Error("AnyRouter 登录和站点接口只支持 anyrouter.top，请重新连接该账号。");
  const apiBase = get("apiBase") || provider.endpoint;
  const key = text(auth.type === "oauth" ? auth.access : auth.key);
  const browserAccessToken = saved.browserAccessToken;
  if (saved.usagePat !== undefined && (!CHECKIN_MODES.has(mode) || !isConsolePat(saved.usagePat))) {
    throw new Error("绑定的 PAT 无效，请重新连接本站账号。");
  }
  if (browserAccessToken !== undefined && !validStoredBearer(mode, browserAccessToken)) {
    throw new Error("保存的浏览器 Bearer 无效，请重新导入本站 self 请求。");
  }
  if (browserAccessToken && browserAccessToken === key) throw new Error("控制台 Bearer 不能作为模型 Key 使用。");
  const checkinEnabled = !browserAccessToken && CHECKIN_MODES.has(mode) && optedIn(get("checkinEnabled"));
  const { accessToken: _at, password: _pw, label: _lb, headers: _hd, retryAfterSeconds: _ra, siteHeaders: _sh, session: _se, cookie: _ck, cookies: _cc, sessionState: _ss, endpoint: _ep, apiEndpoint: _ae, ...savedRest } = saved;
  const account = {
    ...savedRest, schema: 2, provider: PROVIDER, mode, site, siteURL,
    apiBase: apiBase ? normalizeApiBase(apiBase) : "",
    key: key === PLACEHOLDER_KEY ? "" : key,
    hasModelKey: saved.hasModelKey !== false && usableModelKey(key),
    keyId: text(get("keyId")), userId: text(get("userId")), username,
    email: emailText(get("email")),
    session: "", sessionState: undefined,
    checkinEnabled,
    loginGeneration: text(get("loginGeneration")),
    loginRefresh: OWNED_SESSION_MODES.has(mode) && validLoginRefresh(saved.loginRefresh, browserAccessToken, get("userId")) ? saved.loginRefresh : undefined,
    lastCheckinDay: text(get("lastCheckinDay")), lastCheckin: get("lastCheckin") ?? null,
  };
  if (mode !== "api-key" && !positiveId(account.userId)) throw new Error("站点用户 ID 无效，请重新连接该账号");
  return account;
}

// A bound PAT is preferred for billing reads and check-in. Transport-only
// substitution never replaces the underlying login or persists PAT cookies.
export function usageAccount(account) {
  return account.usagePat
    ? { ...account, browserAccessToken: account.usagePat, loginRefresh: undefined, session: "", sessionState: undefined, accessToken: "", password: "" }
    : account;
}

export function accountCapabilities(account, now = Date.now()) {
  const mode = account?.mode;
  return {
    inference: !!(account?.hasModelKey && usableModelKey(account.key)),
    // rc.52 accepts Authorization Bearer only: a stored PAT or browser Bearer,
    // never a Cookie session or an opaque legacy system token.
    usage: !!(account && mode !== "api-key" && positiveId(account.userId) && (isConsolePat(account.usagePat) || (account.browserAccessToken !== undefined && validBrowserAccessToken(account.browserAccessToken)))),
    checkin: !!(positiveId(account?.userId) &&
      (mode === "access-token" && isConsolePat(account?.browserAccessToken) ||
        CHECKIN_MODES.has(mode) && (isConsolePat(account?.usagePat) ||
          (browserBearerExpiryMs(account?.browserAccessToken) ?? 0) > now ||
          validLoginRefresh(account?.loginRefresh, account?.browserAccessToken, account?.userId)))),
  };
}

export function saveAccount(account, previous = {}, now = Date.now()) {
  if (!MODES.has(account.mode)) throw new Error("无法识别的 AnyRouter 账号模式。");
  const hasModelKey = usableModelKey(account.key);
  if (account.mode === "api-key" && !hasModelKey) throw new Error("模型 API Key 账号必须有推理 key。");
  if (account.mode !== "api-key" && !positiveId(account.userId)) throw new Error("站点没有提供有效账号 ID。");
  if (account.usagePat !== undefined && (!CHECKIN_MODES.has(account.mode) || !isConsolePat(account.usagePat))) throw new Error("绑定的 PAT 无效。");
  const old = previous.type === "oauth" ? savedState(previous) : {};
  const state = { ...old, ...account, schema: 2, provider: PROVIDER, hasModelKey,
    loginGeneration: account.loginGeneration || old.loginGeneration || randomUUID(),
    checkinEnabled: account.browserAccessToken === undefined && CHECKIN_MODES.has(account.mode) && account.checkinEnabled === true };
  delete state.key;
  delete state.loginRefresh;
  if (OWNED_SESSION_MODES.has(account.mode) && validLoginRefresh(account.loginRefresh, account.browserAccessToken, account.userId)) {
    const { sid, value, expiresAt } = account.loginRefresh;
    state.loginRefresh = { sid, value, expiresAt };
  }
  if (account.browserAccessToken !== undefined) {
    if (!validStoredBearer(account.mode, account.browserAccessToken)) throw new Error("无效的控制台 Bearer。");
    if (account.browserAccessToken === text(account.key)) throw new Error("控制台 Bearer 不能作为模型 Key 使用。");
  }
  // No site Cookie/sessionState, opaque system token, account label, custom
  // headers or per-account retry hint is persisted; OAuth uses an in-memory jar.
  delete state.sessionState; delete state.accessToken;
  for (const name of ["session", "cookie", "cookies", "label", "headers", "retryAfterSeconds", "siteHeaders", "endpoint", "apiEndpoint"]) delete state[name];
  // Passwords are never persisted; they are only used for the single login POST.
  delete state.password;
  const result = { ...previous, type: "oauth", access: hasModelKey ? account.key : PLACEHOLDER_KEY,
    refresh: JSON.stringify(state), expires: 0,
    accountId: text(previous.accountId) || emailText(account.email) || text(account.username) || `AnyRouter ${account.userId}`,
    ...(account.userId ? { uid: `${PROVIDER}:${account.userId}` } : {}) };
  // Known legacy credential aliases must not leave duplicate secrets outside refresh.
  for (const name of ["key", "session", "cookie", "cookies", "sessionState", "accessToken", "password", "loginGeneration"]) delete result[name];
  if (isRecord(result.metadata)) {
    result.metadata = { ...result.metadata };
    for (const name of ["session", "cookie", "cookies", "sessionState", "accessToken", "password", "loginGeneration"]) delete result.metadata[name];
  }
  return result;
}

// Updates only fields owned by the site operation; unrelated host and refresh
// fields always come from the latest raw auth, never from the old operation.
export function patchAccountAuth(latest, patch, now = Date.now()) {
  const account = readAccount(latest, {}, now);
  if (!account) throw new Error("账号已移除");
  const allowed = new Set(["lastCheckinDay", "lastCheckin", "username", "email", "loginRefresh", "browserAccessToken"]);
  for (const name of Object.keys(patch)) if (!allowed.has(name)) throw new Error("不允许的账号状态修改");
  return saveAccount({ ...account, ...patch }, latest, now);
}

export function credentialSnapshot(auth) {
  if (!auth) return "logged-out";
  // Full refresh already captures every persisted setting; outer host-only
  // changes remain preservable by patchAccountAuth. Hashes never contain secrets.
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
