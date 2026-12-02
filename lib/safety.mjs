export const ANYROUTER_ORIGIN = "https://anyrouter.top";
export const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);

export function positiveId(value) {
  const id = typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
  return /^[1-9]\d{0,15}$/.test(id) && Number.isSafeInteger(Number(id)) ? id : "";
}

export function validBrowserAccessToken(value) {
  return typeof value === "string" && value.length <= 8192 && /^[A-Za-z0-9._~+/-]+=*$/.test(value) && !/^sk-/i.test(value);
}

export const BROWSER_BEARER_EXPIRED = "AnyRouter 浏览器访问令牌已过期，请通过 GitHub/LinuxDO 独立登录或 PAT 重新导入本站会话；模型 Key 不受影响。";

// A JWT's unverified exp is only a local upper bound. Neither an opaque token
// nor a future exp authorizes a request; self still verifies the credential.
export function browserBearerClaims(value) {
  if (!validBrowserAccessToken(value)) return undefined;
  const payload = /^[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/.exec(value)?.[1];
  if (!payload) return undefined;
  try {
    const claims = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(payload, "base64url")));
    if (isRecord(claims)) return claims;
  } catch { /* Let the backend decide for unknown or malformed tokens. */ }
  return undefined;
}

export function browserBearerExpiryMs(value) {
  const exp = browserBearerClaims(value)?.exp;
  return Number.isSafeInteger(exp) && exp >= 0 && Number.isSafeInteger(exp * 1000) ? exp * 1000 : undefined;
}

// JWT metadata is an additional consistency check, not proof of identity.
export function validLoginRefresh(binding, bearer, uid) {
  if (!isRecord(binding) || typeof binding.sid !== "string" || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(binding.sid) ||
      typeof binding.value !== "string" || !binding.value.startsWith(binding.sid + ".") ||
      !/^[A-Za-z0-9_-]{32,128}$/.test(binding.value.slice(binding.sid.length + 1)) || !Number.isSafeInteger(binding.expiresAt) || binding.expiresAt <= 0) return false;
  const claims = browserBearerClaims(bearer);
  return claims?.sid === binding.sid && positiveId(claims.sub) === positiveId(uid) && !!positiveId(uid);
}

export const isConsolePat = value => typeof value === "string" && /^nap_[A-Za-z0-9]{43}$/.test(value);

export function usableModelKey(value) {
  if (typeof value !== "string" || value.length > 4096) return false;
  const key = value.trim();
  return !!key && !/^nap_/i.test(key) && !/[^\x21-\x7e]|[*<>]|\.\.\./.test(key) &&
    !["anyrouter", "your_api_key", "your-api-key", "opencode2-v1-key"].includes(key.toLowerCase());
}

export function trustedURL(value, { model = false, base = false } = {}) {
  let url;
  try { url = new URL(value instanceof Request ? value.url : value); } catch { throw new Error("AnyRouter 请求地址无效"); }
  if (url.origin !== ANYROUTER_ORIGIN || url.username || url.password || url.hash ||
      /%2f|%5c|%2e/i.test(url.pathname)) throw new Error("已阻止向非受信任地址发送 AnyRouter 凭据");
  if (base && (url.search || !["/", "/v1", "/v1/", "/v1beta", "/v1beta/"].includes(url.pathname))) {
    throw new Error("AnyRouter 模型基础地址必须为官方 /v1 地址");
  }
  if (model) {
    const v1 = /^\/v1\/(?:responses(?:\/compact)?|chat\/completions|messages(?:\/count_tokens)?|models(?:\/[A-Za-z0-9][A-Za-z0-9._@+-]{0,255})?|dashboard\/billing\/(?:usage|subscription))\/?$/.test(url.pathname);
    const google = /^\/v1(?:beta)?\/models\/[A-Za-z0-9][A-Za-z0-9._-]{0,255}:(?:streamGenerateContent|generateContent|countTokens)\/?$/.test(url.pathname);
    if (!v1 && !google) throw new Error("已阻止向未知接口发送模型 API Key");
  }
  return url;
}

export function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason ?? new DOMException("请求已取消", "AbortError");
}

export function deadlineSignal(signal, timeoutMs = 30000) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600000) throw new Error("请求超时配置无效");
  throwIfAborted(signal);
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException("请求超时", "TimeoutError")), timeoutMs);
  return { signal: controller.signal, close() { clearTimeout(timer); signal?.removeEventListener("abort", abort); } };
}

export function redactedMessage(value, account = {}, extra = []) {
  let text = typeof value === "string" ? value : "请求未能完成";
  const secrets = [account.key, account.accessToken, account.browserAccessToken, account.loginRefresh?.value, account.usagePat, account.password, account.session, ...extra].filter(v => typeof v === "string" && v);
  for (const c of account.sessionState?.jar?.cookies ?? []) if (typeof c.value === "string" && c.value) secrets.push(c.value);
  for (const pair of String(account.session ?? "").split(";")) {
    const at = pair.indexOf("="); if (at > 0 && pair.slice(at + 1).trim()) secrets.push(pair.slice(at + 1).trim());
  }
  for (const secret of [...new Set(secrets)].sort((a, b) => b.length - a.length)) {
    text = text.split(secret).join("[REDACTED]");
    const encoded = encodeURIComponent(secret); if (encoded !== secret) text = text.split(encoded).join("[REDACTED]");
  }
  return text.replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|nap_[A-Za-z0-9]{43})/g, "[REDACTED]").replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 500);
}
