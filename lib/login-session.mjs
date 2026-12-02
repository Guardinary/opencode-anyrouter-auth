import { Cookie } from "tough-cookie";
import { OWNED_SESSION_MODES } from "./accounts.mjs";
import { browserHeaders } from "./headers.mjs";
import { SiteError, isShieldChallenge, readBoundedText } from "./site-response.mjs";
import { ANYROUTER_ORIGIN, browserBearerExpiryMs, positiveId, throwIfAborted, validLoginRefresh } from "./safety.mjs";

const LOGIN_REFRESH_PATH = "/api/user/auth/refresh";
const LOGIN_REFRESH_COOKIE = "new_api_refresh";

export function loginRefreshBinding(response, data, now) {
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

export function createSessionRefresh({ fetchImpl, now, timeoutMs, readEdgeCookies, cooldownMs, rememberLimit, limited }) {
  return async function refreshLoginSession(account, signal, beforeRefresh) {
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
    const edge = await readEdgeCookies(signal);
    headers.set("cookie", [edge, `${LOGIN_REFRESH_COOKIE}=${old.value}`].filter(Boolean).join("; "));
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
  };
}
