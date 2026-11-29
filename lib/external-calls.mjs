import { createHash } from "node:crypto";
import { MAX_EXTERNAL_AGE_MS } from "./site-client.mjs";
import { quotaRate } from "./usage.mjs";
import { isRecord, positiveId, redactedMessage, throwIfAborted, usableModelKey } from "./safety.mjs";

const PAGE_SIZE = 100, MAX_PAGES = 20;
const MAX_CATCHUP_MS = 7 * MAX_EXTERNAL_AGE_MS, WINDOW_SECONDS = MAX_EXTERNAL_AGE_MS / 1000;
const count = value => Number.isSafeInteger(value) && value >= 0;
const modelId = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,255}$/.test(value);
const canonicalKey = value => value.trim().replace(/^sk-/, "");
const fail = message => { throw new Error(message); };

export function externalKeyIds(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 10) fail("externalUsageKeyIds 必须是最多十个外部专用 Key ID 的数组");
  const ids = value.map(positiveId);
  if (ids.some(id => !id) || new Set(ids).size !== ids.length) fail("外部专用 Key ID 必须是唯一正整数");
  return ids;
}

function modernCacheUsage(other, prompt) {
  const { usage_semantic: semantic, claude, cache_tokens: read, cache_creation_tokens: creation,
    cache_write_tokens: write, cache_creation_tokens_5m: short = 0, cache_creation_tokens_1h: long = 0 } = other;
  if (![creation, write, short, long].every(value => value === undefined || count(value)) || !count(short + long) ||
      semantic !== undefined && (semantic !== "openai" && semantic !== "anthropic" || claude !== undefined && claude !== (semantic === "anthropic"))) {
    fail("新版外部日志缓存字段无效或冲突，未估算");
  }
  const exclusive = claude === true || semantic === "anthropic";
  const split = short + long;
  if (split > 0 && !exclusive && semantic !== "openai") fail("新版外部日志缓存拆分口径不明确，未估算");
  const normalized = Math.max(creation ?? 0, split);
  if (write !== undefined && (creation !== undefined || split > 0) && write !== normalized) {
    fail("新版外部日志缓存写入字段冲突，未估算");
  }
  const cacheWrite = write ?? normalized;
  if (!exclusive && read > prompt) fail("外部日志缓存读取超过输入 token");
  // New API bills inclusive prompts net of cache read and creation. Its raw
  // prefix counts can overlap, so the ordinary input is floored at zero.
  return { in: exclusive ? prompt : Math.max(0, prompt - read - (creation ?? (split ? 0 : cacheWrite))),
    cache_read: read, cache_write: cacheWrite };
}

function legacyCacheUsage(other, prompt) {
  const read = other.cache_tokens;
  const creation = other.cache_creation_tokens !== undefined ? other.cache_creation_tokens : other.cache_write_tokens !== undefined ? other.cache_write_tokens : 0;
  if (!count(creation) || other.cache_write_tokens !== undefined && !count(other.cache_write_tokens) ||
      other.cache_creation_tokens !== undefined && other.cache_write_tokens !== undefined && other.cache_creation_tokens !== other.cache_write_tokens ||
      creation > 0 && other.claude !== true) fail("外部日志缓存写入形态不明确，未估算");
  const input = other.claude === true ? prompt : prompt - read;
  if (!count(input)) fail("外部日志缓存读取超过输入 token");
  return { in: input, cache_read: read, cache_write: creation };
}

function callFromRow(row, account, rate, modern, identity) {
  if (!modelId(row.model_name) || redactedMessage(row.model_name, account) !== row.model_name ||
      !count(row.prompt_tokens) || !count(row.completion_tokens)) fail("外部日志缺少有效模型或 token 用量");
  let other;
  try { other = typeof row.other === "string" ? JSON.parse(row.other) : row.other; } catch {}
  if (!isRecord(other) || !count(other.cache_tokens) || other.claude !== undefined && typeof other.claude !== "boolean") fail("外部日志缓存用量未知，未估算");
  const usage = (modern ? modernCacheUsage : legacyCacheUsage)(other, row.prompt_tokens);
  const t = row.created_at * 1000;
  if (!count(t) || t === 0) fail("外部日志时间无效");
  const rid = modern ? `anyrouter:${account.userId}:req:${createHash("sha256").update(identity).digest("hex")}` : `anyrouter:${account.userId}:log:${identity}`;
  const call = { rid, t, model: row.model_name, in: usage.in, out: row.completion_tokens, cache_read: usage.cache_read, cache_write: usage.cache_write };
  if (row.quota !== undefined) {
    if (!count(row.quota)) fail("外部日志缺少有效消费额度");
    call.cost = row.quota / rate;
  }
  return call;
}

async function currentKeyId(op, account, signal, check) {
  if (!account.key || account.hasModelKey === false) return undefined;
  if (!usableModelKey(account.key)) fail("当前模型 Key 无法识别，未导入站外日志");
  throwIfAborted(signal); await check();
  const id = positiveId(account.keyId);
  const { data } = await op.request(id ? `/api/token/${id}` : "/api/token/?p=0&size=100");
  throwIfAborted(signal); await check();
  const items = id ? [data] : Array.isArray(data) ? data : data?.items;
  if (!Array.isArray(items) || items.length > 100) fail("无法完整读取当前 Key 身份，未导入站外日志");
  if (!id && (data.total !== undefined ? !count(data.total) || data.total !== items.length : items.length >= 100)) fail("当前 Key 列表可能被截断，未导入站外日志");
  const seen = new Set(), matches = [];
  for (const item of items) {
    if (!isRecord(item) || !positiveId(item.id) || seen.has(positiveId(item.id)) ||
        item.user_id !== undefined && positiveId(item.user_id) !== account.userId) fail("当前 Key 列表身份无效，未导入站外日志");
    seen.add(positiveId(item.id));
    if (usableModelKey(item.key) && canonicalKey(item.key) === canonicalKey(account.key)) matches.push(positiveId(item.id));
  }
  if (matches.length !== 1 || id && matches[0] !== id) fail("无法唯一确认当前模型 Key；请重新连接并选择已有 Key ID，未导入日志");
  return matches[0];
}

// Automatic mode excludes the verified current Key; it is not client-source
// proof. Advanced IDs retain the caller's external-only declaration and checks.
// Read all rows in a fixed time range before publishing any filtered calls.
export async function readExternalCalls(op, account, { keyIds, since = 0, now = Date.now,
  quotaPerUnit = 500000, signal = op.signal, check = async () => {}, automatic = false, filterSameKey } = {}) {
  throwIfAborted(signal);
  const ids = externalKeyIds(keyIds), rate = quotaRate(quotaPerUnit), end = now();
  if (!count(since) || !count(end)) fail("站外用量游标必须是非负安全整数毫秒时间");
  if (!ids.length && !automatic || since > end) return [];
  const modern = Boolean(account.browserAccessToken);
  if (modern && (account.key || !automatic || ids.length)) fail("新版仅支持无模型 Key 的账号自动同步，暂不支持带 Key 账号或高级白名单。");
  if (modern && since === 0) since = Math.max(0, end - MAX_EXTERNAL_AGE_MS);
  if (modern && end - since > MAX_CATCHUP_MS) fail("站外用量游标超过 7 天的补查上限；未跳过历史，请检查 Magpie 同步游标。");
  if (automatic && ids.length) fail("自动站外同步不能与外部专用白名单混用");
  if (!positiveId(account.userId)) fail("站外用量需要有效站点账号 UID");
  if (ids.includes(account.keyId)) fail("外部专用 Key ID 不能是当前 Magpie 模型 Key");
  await check();
  const user = await op.self();
  if (positiveId(user?.id) !== account.userId) fail("站外用量账号身份不一致");
  const excluded = automatic ? await currentKeyId(op, account, signal, check) : undefined;
  const credentials = new Set();
  for (const id of ids) {
    throwIfAborted(signal); await check();
    const { data } = await op.request(`/api/token/${id}`);
    if (!isRecord(data) || positiveId(data.id) !== id || data.user_id !== undefined && positiveId(data.user_id) !== account.userId || !usableModelKey(data.key)) fail("无法只读确认外部专用 Key 的身份");
    const key = canonicalKey(data.key);
    if (account.key && key === canonicalKey(account.key) || credentials.has(key)) fail("外部专用 Key 与 Magpie Key 或另一指定 Key 重复");
    credentials.add(key);
  }
  const first = Math.floor(since / 1000), last = Math.floor(end / 1000);
  const allowed = new Set(ids), seen = new Set(), calls = [], currentCalls = [];
  const includeCurrent = !modern && automatic && typeof filterSameKey === "function";
  const windows = [];
  // The site's second-resolution boundaries are inclusive. Keep windows
  // disjoint, and do not publish even newer rows until every window is read.
  for (let upper = last; upper >= first;) {
    const lower = modern && upper - first > WINDOW_SECONDS ? upper - WINDOW_SECONDS + 1 : first;
    windows.push([lower, upper]);
    upper = lower - 1;
  }
  let pagesRead = 0;
  for (const [index, [lower, upper]] of windows.entries()) {
    await readWindow(lower, upper, windows.length - index - 1);
  }
  await check(); throwIfAborted(signal);
  if (!includeCurrent) return calls;
  const currentIds = new Set(currentCalls.map(call => call.rid));
  const keep = new Set(filterSameKey(currentCalls).map(call => call.rid));
  return calls.filter(call => !currentIds.has(call.rid) || keep.has(call.rid));

  function pageBudgetExceeded() { fail("站外消费日志超过 20 页预算，未返回部分用量"); }

  async function readWindow(startTimestamp, endTimestamp, windowsAfter) {
    let expected, received = 0;
    for (let page = 1; pagesRead < MAX_PAGES; page++) {
      pagesRead++;
      throwIfAborted(signal); await check();
      const path = `/api/log/self?p=${page}&page_size=${PAGE_SIZE}&type=2&start_timestamp=${startTimestamp}&end_timestamp=${endTimestamp}`;
      const { data } = await (modern ? op.externalLogPage(path) : op.request(path));
      throwIfAborted(signal); await check();
      if (!isRecord(data) || !Array.isArray(data.items) || !count(data.total) || data.total > PAGE_SIZE * MAX_PAGES || data.items.length > PAGE_SIZE ||
          data.page !== undefined && data.page !== page || data.page_size !== undefined && data.page_size !== PAGE_SIZE) fail("站外消费日志分页无效或超过 2000 条，未返回部分用量");
      expected ??= data.total;
      if (data.total !== expected || received + data.items.length > expected || !data.items.length && received < expected ||
          modern && (data.page !== page || data.page_size !== PAGE_SIZE || data.items.length !== Math.min(PAGE_SIZE, expected - received))) fail("站外消费日志总数变化或提前结束");
      // Every later window needs at least one page, even when it is empty.
      if (modern && page === 1 && Math.max(1, Math.ceil(expected / PAGE_SIZE)) + windowsAfter > MAX_PAGES - pagesRead + 1) pageBudgetExceeded();
      if (!modern && data.items.length && data.items.every((row, i) => positiveId(row?.id) === String(received + i + 1) && typeof row?.request_id === "string" && row.request_id.length > 0)) {
        fail("检测到可能是新版展示序号的日志 ID，请用新版认证重新连接；未返回部分用量。");
      }
      for (const row of data.items) {
        if (!isRecord(row) || !positiveId(row.id) || row.type !== 2 || positiveId(row.user_id) !== account.userId ||
            !positiveId(row.token_id) || !count(row.created_at) || row.created_at < startTimestamp || row.created_at > endTimestamp) fail("站外消费日志身份、ID、类型或时间无效，未返回部分用量");
        // Modern New API rewrites id to display order; request_id survives paging.
        const identity = modern ? row.request_id : positiveId(row.id);
        if (modern && (typeof identity !== "string" || !/^[A-Za-z0-9_.:-]{8,160}$/.test(identity) || redactedMessage(identity, account) !== identity)) fail("新版站外日志缺少有效 request_id，未返回部分用量");
        if (seen.has(identity)) fail("站外消费日志 ID 重复，未返回部分用量");
        seen.add(identity);
        if (automatic ? positiveId(row.token_id) !== excluded || includeCurrent : allowed.has(positiveId(row.token_id))) {
          const call = callFromRow(row, account, rate, modern, identity);
          if (call.t >= since) {
            calls.push(call);
            if (includeCurrent && positiveId(row.token_id) === excluded) currentCalls.push(call);
          }
        }
      }
      received += data.items.length;
      if (received === expected) return;
    }
    pageBudgetExceeded();
  }
}
