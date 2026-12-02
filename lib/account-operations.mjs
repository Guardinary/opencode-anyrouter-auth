import { beijingDay, credentialSnapshot, patchAccountAuth, readAccount, usageAccount } from "./accounts.mjs";
import { browserBearerExpiryMs, deadlineSignal, throwIfAborted } from "./safety.mjs";

export class AccountChangedError extends Error {
  constructor() {
    super("操作期间登录信息已更新或账号已移除；未覆盖新凭据，请重新操作。");
    this.name = "AccountChangedError";
    this.code = "anyrouter_account_changed";
  }
}

// auth.set replaces the record; it is not cross-process CAS. The queue tracks
// only this plugin's writes and preserves the latest host-owned record fields.
export function createAccountOperations({ site, client, timeoutMs = 30000, now = Date.now }) {
  const queues = new Map();
  async function run(action, getAuth, provider, signal, work, { loginAccount = false } = {}) {
    throwIfAborted(signal);
    const firstAuth = await getAuth();
    throwIfAborted(signal);
    const first = readAccount(firstAuth, provider, now());
    if (!first) throw new AccountChangedError();
    const intent = credentialSnapshot(firstAuth);
    const key = `${first.siteURL}:${first.userId || intent}`;
    let q = queues.get(key);
    if (!q) {
      q = { tail: Promise.resolve(), transitions: new Map(), active: 0 };
      queues.set(key, q);
    }
    // Each caller executes against the freshest record. Returning the same
    // claimed result to two callers would duplicate the displayed reward.
    const budget = deadlineSignal(signal, timeoutMs);
    q.active++;
    const expected = token => {
      let next = token;
      const seen = new Set();
      while (q.transitions.has(next) && !seen.has(next)) {
        seen.add(next); next = q.transitions.get(next);
      }
      return next;
    };
    const execute = async () => {
      let op;
      try {
        throwIfAborted(budget.signal);
        const initialAuth = await getAuth();
        throwIfAborted(budget.signal);
        let token = credentialSnapshot(initialAuth);
        if (token !== expected(intent)) throw new AccountChangedError();
        let storedAccount = readAccount(initialAuth, provider, now());
        let account = action === "usage" || action === "calls" || action === "checkin" && !loginAccount
          ? usageAccount(storedAccount) : storedAccount;
        const check = async () => {
          throwIfAborted(budget.signal);
          const latest = await getAuth();
          throwIfAborted(budget.signal);
          if (credentialSnapshot(latest) !== token) throw new AccountChangedError();
        };
        const save = async patch => {
          throwIfAborted(budget.signal);
          const latest = await getAuth();
          throwIfAborted(budget.signal);
          if (credentialSnapshot(latest) !== token) return false;
          if (typeof client?.auth?.set !== "function") return false;
          const updated = patchAccountAuth(latest, patch, now());
          throwIfAborted(budget.signal);
          await client.auth.set({ path: { id: "anyrouter" }, body: updated });
          const updatedToken = credentialSnapshot(updated);
          if (updatedToken !== token) q.transitions.set(token, updatedToken);
          token = updatedToken;
          return true;
        };
        const expired = browserBearerExpiryMs(account.browserAccessToken);
        const doneToday = account.lastCheckinDay === beijingDay(now()) && ["claimed", "done"].includes(account.lastCheckin?.outcome);
        if (account.loginRefresh && expired !== undefined && now() >= expired &&
            (action === "usage" || action === "checkin" && !doneToday || action === "calls" && !account.key)) {
          if (site.cooldownMs() > 0) throw new Error("AnyRouter 站点限流，请稍后再试会话续期。");
          if (account.loginRefresh.expiresAt <= now()) throw new Error("AnyRouter 可续期会话已过期，请重新登录。");
          async function saveRenewal(patch) {
            try { if (await save(patch)) { await check(); return; } }
            catch (error) { throwIfAborted(budget.signal); if (error instanceof AccountChangedError) throw error; }
            throw new Error("AnyRouter 无法保存续期状态，请检查宿主账号存储后重试。");
          }
          // A timeout/crash may occur after the server has rotated. Retire this
          // generation durably before sending it; never replay it on restart.
          const renewed = await site.refreshLoginSession(account, budget.signal, async () => {
            await check();
            await saveRenewal({ loginRefresh: undefined });
          });
          await check();
          op = site.openSession(renewed, { signal: budget.signal, beforeMutation: check });
          await op.self();
          await saveRenewal({ browserAccessToken: renewed.browserAccessToken, loginRefresh: renewed.loginRefresh });
          storedAccount = account = renewed;
        }
        op ??= site.openSession(account, { signal: budget.signal, beforeMutation: check });
        let persistenceAttempted = false;
        const persist = async (patch = {}) => {
          persistenceAttempted = true;
          if (!op.safeToPersist()) return false;
          await check();
          // A bound PAT read owns no cookies and cannot patch the login. A
          // confirmed check-in may still record its day on the login record.
          if (account !== storedAccount) {
            if (action === "checkin" && Object.keys(patch).length) return save({ ...patch });
            return !Object.keys(patch).length;
          }
          // No site Cookie/sessionState is persisted; only explicit business patches save.
          if (!Object.keys(patch).length) return true;
          return save({ ...patch });
        };
        try {
          const result = await work({ account, auth: initialAuth, op, persist, check, scope: () => token, signal: budget.signal });
          // An explicit save failure/decline must never cause a second attempt.
          // Work owns confirmed server outcomes even if local storage is broken.
          if (!persistenceAttempted) {
            try { await persist(); } catch {}
          }
          return result;
        } catch (error) {
          if (!persistenceAttempted && !budget.signal.aborted && op.safeToPersist()) {
            try { await persist(); } catch {}
          }
          throw error;
        }
      } finally { op?.close(); }
    };
    const pending = q.tail.then(execute, execute);
    q.tail = pending.catch(() => {});
    let abort;
    const cancelled = new Promise((_, reject) => {
      abort = () => { budget.close(); reject(budget.signal.reason); };
      budget.signal.addEventListener("abort", abort, { once: true });
    });
    // A cancelled waiter returns promptly, but the owned job keeps the queue
    // ordered until it settles. It cannot abort another waiter's operation.
    void pending.finally(() => {
      budget.signal.removeEventListener("abort", abort); budget.close();
      if (--q.active === 0 && queues.get(key) === q) queues.delete(key);
    }).catch(() => {});
    return Promise.race([pending, cancelled]);
  }
  return { run };
}
