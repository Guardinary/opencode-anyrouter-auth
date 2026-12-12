import { gunzipSync } from "node:zlib";
import { isRecord, deadlineSignal, throwIfAborted } from "./safety.mjs";

export class SiteError extends Error {
  constructor(kind, message, details = {}) {
    super(message); this.name = "SiteError"; this.kind = kind;
    this.status = details.status ?? 0; this.retryAfterMs = details.retryAfterMs ?? 0;
  }
}
export function quotaNumber(value) {
  if (!(typeof value === "number" || typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value.trim()))) return null;
  const number = Number(value); return Number.isFinite(number) ? number : null;
}
export function retryAfterMs(headers, now = Date.now()) {
  let wait = 0;
  for (const name of ["retry-after-ms", "x-ms-retry-after-ms"]) {
    const raw = headers?.get?.(name); if (raw != null && /^\d+$/.test(raw)) wait = Math.max(wait, Number(raw));
  }
  const raw = headers?.get?.("retry-after");
  if (raw) { const n = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - now; if (Number.isFinite(n)) wait = Math.max(wait, n); }
  return Math.min(Math.max(0, wait), 86400000);
}
const ARG1 = /\b(?:var|let|const)\s+arg1\s*=\s*(['"])([0-9a-fA-F]{40})\1/g;
const UNSBOX = [15,35,29,24,33,16,1,38,10,9,19,31,40,27,22,23,25,13,6,11,39,18,20,8,14,21,32,26,2,30,7,4,17,5,3,28,34,37,12,36];
const XOR = Buffer.from("3000176000856006061501533003690027800375", "hex");
// Untrusted HTML is data only. No VM, eval, Function or remote-script runner.
export function solveWafChallenge(raw) {
  if (typeof raw !== "string" || Buffer.byteLength(raw) > 256 * 1024) return "";
  const matches = [...raw.matchAll(ARG1)];
  if (matches.length !== 1) return "";
  const shuffled = Buffer.from(UNSBOX.map(i => matches[0][2][i - 1]).join(""), "hex");
  for (let i = 0; i < shuffled.length; i++) shuffled[i] ^= XOR[i];
  return `acw_sc__v2=${shuffled.toString("hex")}`;
}
const CAPTCHA_RE = /captcha|turnstile|验证码|人机验证|challenge-platform|cf-chl|aliyun_waf_aa/i;
const FORBIDDEN_RE = /权限不足|封禁|banned|forbidden|permission denied|access denied/i;
const RATE_RE = /请求次数过多|请求过多|限流|too many requests|rate.?limit|负载已饱和|负载已满|系统繁忙|overloaded|server busy/i;
const INACTIVE_RE = /未开启签到|签到.*未开启|签到.*关闭|不支持.*签到|签到.*不支持|活动.*未开启|活动.*结束|not support.*checkin|checkin.*not supported|check-in feature is not enabled|inactive/i;
const ALREADY_RE = /已签到|已经签到|重复签到|(?:今日|今天)已(?:签|领)|已领取|already (?:signed|checked)|checked.?in today|no.?reward/i;
const CREDENTIAL_RE = /密码错误|用户名或密码|账号或密码|incorrect password|wrong password|未登录|登录已过期|登录失效|(?:access\s*)?token\s*无效|invalid (?:password|credential|token)|unauthorized|not logged/i;
export function isShieldChallenge(response, raw) {
  return /text\/html/i.test(response?.headers?.get?.("content-type") ?? "") || /^\s*</.test(raw ?? "") || /denied/i.test(response?.headers?.get?.("x-tengine-error") ?? "");
}
export function classifySiteMessage(message, status = 0) {
  const text = String(message || "");
  if (CAPTCHA_RE.test(text)) return "captcha";
  if (CREDENTIAL_RE.test(text) || status === 401 || FORBIDDEN_RE.test(text) || status === 403) return "ineligible";
  if (ALREADY_RE.test(text)) return "done";
  if (INACTIVE_RE.test(text) || status === 404 || status === 405) return "inactive";
  if (status === 429 || RATE_RE.test(text)) return "failed";
  return null;
}
// Known textual error fields only; never coerce objects or execute message keys.
// Keep both the key and display text so specific credential errors cannot be
// hidden by a generic message or incidental rate-limit wording.
export function siteMessage(data) {
  if (!isRecord(data)) return "";
  return [data.message_key, data.message, data.error?.message, data.msg]
    .filter(value => typeof value === "string" && value.trim()).join("\n");
}
export function siteFailure(response, data, raw, operation, account = {}) {
  const status = response?.status ?? 0;
  const message = siteMessage(data);
  const details = { status, retryAfterMs: retryAfterMs(response?.headers) };
  const tengine = response?.headers?.get?.("x-tengine-error") ?? "";
  if (status === 429 || /http_ratelimit/i.test(tengine)) return new SiteError("rate-limit", "AnyRouter 站点请求被限流，请稍后再试。", details);
  if (CAPTCHA_RE.test(message) || CAPTCHA_RE.test(raw ?? "")) return new SiteError("captcha", "站点要求验证码；PAT 不绕过验证，可在官网查看余额或在相同出口的浏览器完成验证。", details);
  if (isShieldChallenge(response, raw) && (status < 500 || /denied/i.test(tengine) || /\barg1\s*=/.test(raw ?? ""))) {
    return new SiteError("waf", "AnyRouter 返回 WAF 验证页；PAT 不绕过风控，请在官网查看余额或在相同网络出口的浏览器完成验证。", details);
  }
  if (CREDENTIAL_RE.test(message) || status === 401) return new SiteError("credentials", "站点拒绝了登录凭据，请重新连接该账号。", details);
  if (status === 403 || FORBIDDEN_RE.test(message)) return new SiteError("forbidden", "账号没有执行该站点操作的权限。", details);
  if (ALREADY_RE.test(message)) return new SiteError("already", "今天已经签到。", details);
  if (INACTIVE_RE.test(message) || status === 404 || status === 405) return new SiteError("inactive", "站点当前没有可用的签到接口。", details);
  if (status === 429 || RATE_RE.test(message)) return new SiteError("rate-limit", "站点对该操作限流，请稍后再试。", details);
  // Arbitrary upstream text is never an exception message; it may echo a secret.
  return new SiteError("unavailable", `站点未能完成${operation}（HTTP ${status}），请稍后重试。`, details);
}

export async function readBoundedText(response, limit = 2 * 1024 * 1024, { signal, timeoutMs = 30000 } = {}) {
  const budget = deadlineSignal(signal, timeoutMs);
  let reader, abort;
  try {
    throwIfAborted(budget.signal);
    reader = response.body?.getReader(); if (!reader) return "";
    const stopped = new Promise((_, reject) => { abort = () => reject(budget.signal.reason); budget.signal.addEventListener("abort", abort, { once: true }); });
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const decode = (chunk, stream = false) => {
      try { return decoder.decode(chunk, { stream }); }
      catch { throw new SiteError("unavailable", "站点响应不是有效的 UTF-8。"); }
    };
    let bytes = 0, text = "", gzip;
    // Some hosts strip Content-Encoding without inflating the body; others
    // inflate it while leaving the header. Detect the delivered bytes instead.
    const buffered = [];
    for (;;) {
      throwIfAborted(budget.signal);
      const next = await Promise.race([reader.read(), stopped]);
      if (next.done) break;
      const chunk = next.value;
      if (!chunk.byteLength) continue;
      bytes += chunk.byteLength;
      if (bytes > limit) throw new SiteError("unavailable", "站点响应超过大小上限。");
      if (gzip === false) { text += decode(chunk, true); continue; }
      buffered.push(chunk);
      if (gzip === undefined && bytes >= 2) {
        const first = buffered[0];
        gzip = first[0] === 0x1f && (first.byteLength === 1 ? buffered[1][0] : first[1]) === 0x8b;
        if (!gzip) {
          for (const part of buffered) text += decode(part, true);
          buffered.length = 0;
        }
      }
    }
    throwIfAborted(budget.signal);
    if (!gzip) return text + decode(buffered[0]);
    let inflated;
    try { inflated = gunzipSync(Buffer.concat(buffered, bytes), { maxOutputLength: limit }); }
    catch (error) {
      throw new SiteError("unavailable", error?.code === "ERR_BUFFER_TOO_LARGE"
        ? "站点 gzip 响应解压后超过大小上限。" : "站点 gzip 响应无法解压。");
    }
    if (inflated.byteLength > limit) throw new SiteError("unavailable", "站点 gzip 响应解压后超过大小上限。");
    throwIfAborted(budget.signal);
    return decode(inflated);
  } finally {
    budget.signal.removeEventListener("abort", abort); budget.close();
    if (reader) void reader.cancel().catch(() => {});
  }
}
