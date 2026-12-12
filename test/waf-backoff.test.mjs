import assert from "node:assert/strict";
import test from "node:test";
import { createSiteClient } from "../lib/site-client.mjs";
import { createProvider } from "../lib/provider.mjs";
import { saveAccount } from "../lib/accounts.mjs";
const start = Date.parse("2026-12-12T12:00:00+08:00");
const pat = `nap_${"SyntheticBackoff".padEnd(43, "x")}`;
const account = (token = pat) => ({ mode: "access-token", siteURL: "https://anyrouter.top", userId: "41", browserAccessToken: token, key: "" });
const captcha = () => new Response('<html><meta name="aliyun_waf_aa" content="synthetic">slider</html>', { headers: { "content-type": "text/html" } });
const profile = () => Response.json({ success: true, data: { id: 41, quota: 500000, used_quota: 0 } });

test("WAF backoff avoids repeated self reads, expires after ten minutes and isolates credentials", async () => {
  let time = start, calls = 0;
  const site = createSiteClient({ now: () => time, fetchImpl: async () => { calls++; return captcha(); } });
  await assert.rejects(site.self(account()), error => {
    assert.equal(error.kind, "captcha");
    assert.match(error.message, /官网|PAT/);
    assert.doesNotMatch(error.message, /更新会话/);
    return true;
  });
  await assert.rejects(site.self(account()), /冷却|退避/);
  assert.equal(calls, 1);
  await assert.rejects(site.self(account(`nap_${"OtherSynthetic".padEnd(43, "y")}`)));
  assert.equal(calls, 2);
  time = start + 300000;
  await assert.rejects(site.self(account()), /冷却|退避/);
  assert.equal(site.wafCooldownMs(account()), 300000, "a blocked read must not extend the first challenge deadline");
  time = start + 600000;
  await assert.rejects(site.self(account()));
  assert.equal(calls, 3);
});

test("a log challenge does not block verified check-in and normal credential failures never back off", async () => {
  let calls = 0, mode = "log";
  const site = createSiteClient({ now: () => start, fetchImpl: async url => {
    calls++;
    if (mode === "auth") return Response.json({ success: false, code: "AUTH_UNAUTHORIZED" }, { status: 401 });
    if (new URL(url).pathname === "/api/log/self") return captcha();
    if (new URL(url).pathname === "/api/user/checkin") return Response.json({ success: true, data: { enabled: true, stats: { checked_in_today: true } } });
    return profile();
  } });
  const op = site.openSession(account());
  try {
    await op.self();
    const path = `/api/log/self?p=1&page_size=100&type=2&start_timestamp=${start / 1000}&end_timestamp=${start / 1000}`;
    await assert.rejects(op.request(path));
    assert.equal((await op.signIn()).success, true);
  } finally { op.close(); }
  mode = "auth";
  const before = calls;
  await assert.rejects(site.self(account())); await assert.rejects(site.self(account()));
  assert.equal(calls - before, 2);
});

test("WAF displays only labeled history and cannot block model inference", async () => {
  let time = start, calls = 0;
  const auth = saveAccount({ ...account(), key: "sk-synthetic-backoff-model" });
  const hooks = await createProvider({ magpie: { option: (_id, key) => key === "site-pat-today-spend" ? false : undefined } }, {}, {
    now: () => time, fetchImpl: async url => {
      calls++;
      if (new URL(url).pathname === "/v1/responses") return Response.json({ output: [] });
      return calls === 1 ? profile() : captcha();
    },
  });
  const getAuth = async () => auth;
  assert.equal((await hooks.auth.usage(getAuth)).balance, "$1.00");
  time += 15000;
  const failed = await hooks.auth.usage(getAuth);
  assert.equal(failed.balance, undefined);
  assert.ok(failed.windows.every(window => window.aside === true && window.balance === undefined));
  assert.match(failed.windows[1].display, /历史.*采样/);
  await hooks.auth.usage(getAuth);
  assert.equal(calls, 2);
  const loader = await hooks.auth.loader(getAuth);
  assert.equal((await loader.fetch("https://anyrouter.top/v1/responses", { method: "POST", body: '{"input":"hello"}' })).status, 200);
  assert.equal(calls, 3);
  time = start + 300000;
  assert.deepEqual((await hooks.auth.usage(getAuth)).windows, []);
});
