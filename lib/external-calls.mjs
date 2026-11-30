import { createHash } from "node:crypto";
import { MAX_EXTERNAL_AGE_MS } from "./site-client.mjs";
import { quotaRate } from "./usage.mjs";
import { isRecord, positiveId, redactedMessage, throwIfAborted } from "./safety.mjs";

const PAGE_SIZE = 100, MAX_PAGES = 20;
const MAX_CATCHUP_MS = 7 * MAX_EXTERNAL_AGE_MS, WINDOW_SECONDS = MAX_EXTERNAL_AGE_MS / 1000;
const count = value => Number.isSafeInteger(value) && value >= 0;
const modelId = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,255}$/.test(value);
const fail = message => { throw new Error(message); };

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

function callFromRow(row, account, rate, identity) {
  if (!modelId(row.model_name) || redactedMessage(row.model_name, account) !== row.model_name ||
      !count(row.prompt_tokens) || !count(row.completion_tokens)) fail("外部日志缺少有效模型或 token 用量");
  let other;
  try { other = typeof row.other === "string" ? JSON.parse(row.other) : row.other; } catch {}
  if (!isRecord(other) || !count(other.cache_tokens) || other.claude !== undefined && typeof other.claude !== "boolean") fail("外部日志缓存用量未知，未估算");
  const usage = modernCacheUsage(other, row.prompt_tokens);
  const t = row.created_at * 1000;
  if (!count(t) || t === 0) fail("外部日志时间无效");
  const rid = `anyrouter:${account.userId}:req:${createHash("sha256").update(identity).digest("hex")}`;
  const call = { rid, t, model: row.model_name, in: usage.in, out: row.completion_tokens, cache_read: usage.cache_read, cache_write: usage.cache_write };
  if (row.quota !== undefined) {
    if (!count(row.quota)) fail("外部日志缺少有效消费额度");
    call.cost = row.quota / rate;
  }
  return call;
}

// rc.52 exposes no reliable client provenance and authenticates console routes
// from Authorization Bearer only. External usage is therefore the modern
// keyless automatic sync: verify self, then read bounded consume logs.
export async function readExternalCalls(op, account, { since = 0, now = Date.now,
  quotaPerUnit = 500000, signal = op.signal, check = async () => {} } = {}) {
  throwIfAborted(signal);
  const rate = quotaRate(quotaPerUnit), end = now();
  if (!count(since) || !count(end)) fail("站外用量游标必须是非负安全整数毫秒时间");
  if (since > end) return [];
  if (!account?.browserAccessToken) fail("站外用量需要有效的浏览器登录 Bearer 或 PAT");
  if (account.key || !positiveId(account.userId)) fail("新版仅支持无模型 Key 的账号自动同步");
  if (since === 0) since = Math.max(0, end - MAX_EXTERNAL_AGE_MS);
  if (end - since > MAX_CATCHUP_MS) fail("站外用量游标超过 7 天的补查上限；未跳过历史，请检查 Magpie 同步游标。");
  await check();
  const user = await op.self();
  if (positiveId(user?.id) !== account.userId) fail("站外用量账号身份不一致");
  const first = Math.floor(since / 1000), last = Math.floor(end / 1000);
  const seen = new Set(), calls = [], windows = [];
  // The site's second-resolution boundaries are inclusive. Keep windows
  // disjoint, and do not publish even newer rows until every window is read.
  for (let upper = last; upper >= first;) {
    const lower = upper - first > WINDOW_SECONDS ? upper - WINDOW_SECONDS + 1 : first;
    windows.push([lower, upper]);
    upper = lower - 1;
  }
  let pagesRead = 0;
  for (const [index, [lower, upper]] of windows.entries()) {
    await readWindow(lower, upper, windows.length - index - 1);
  }
  await check(); throwIfAborted(signal);
  return calls;

  function pageBudgetExceeded() { fail("站外消费日志超过 20 页预算，未返回部分用量"); }

  async function readWindow(startTimestamp, endTimestamp, windowsAfter) {
    let expected, received = 0;
    for (let page = 1; pagesRead < MAX_PAGES; page++) {
      pagesRead++;
      throwIfAborted(signal); await check();
      const path = `/api/log/self?p=${page}&page_size=${PAGE_SIZE}&type=2&start_timestamp=${startTimestamp}&end_timestamp=${endTimestamp}`;
      const { data } = await op.externalLogPage(path);
      throwIfAborted(signal); await check();
      if (!isRecord(data) || !Array.isArray(data.items) || !count(data.total) || data.total > PAGE_SIZE * MAX_PAGES || data.items.length > PAGE_SIZE ||
          data.page !== undefined && data.page !== page || data.page_size !== undefined && data.page_size !== PAGE_SIZE) fail("站外消费日志分页无效或超过 2000 条，未返回部分用量");
      expected ??= data.total;
      if (data.total !== expected || received + data.items.length > expected || !data.items.length && received < expected ||
          data.page !== page || data.page_size !== PAGE_SIZE || data.items.length !== Math.min(PAGE_SIZE, expected - received)) fail("站外消费日志总数变化或提前结束");
      // Every later window needs at least one page, even when it is empty.
      if (page === 1 && Math.max(1, Math.ceil(expected / PAGE_SIZE)) + windowsAfter > MAX_PAGES - pagesRead + 1) pageBudgetExceeded();
      for (const row of data.items) {
        if (!isRecord(row) || !positiveId(row.id) || row.type !== 2 || positiveId(row.user_id) !== account.userId ||
            !positiveId(row.token_id) || !count(row.created_at) || row.created_at < startTimestamp || row.created_at > endTimestamp) fail("站外消费日志身份、ID、类型或时间无效，未返回部分用量");
        // Modern New API rewrites id to display order; request_id survives paging.
        const identity = row.request_id;
        if (typeof identity !== "string" || !/^[A-Za-z0-9_.:-]{8,160}$/.test(identity) || redactedMessage(identity, account) !== identity) fail("新版站外日志缺少有效 request_id，未返回部分用量");
        if (seen.has(identity)) fail("站外消费日志 ID 重复，未返回部分用量");
        seen.add(identity);
        const call = callFromRow(row, account, rate, identity);
        if (call.t >= since) calls.push(call);
      }
      received += data.items.length;
      if (received === expected) return;
    }
    pageBudgetExceeded();
  }
}
