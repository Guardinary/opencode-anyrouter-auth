import assert from "node:assert/strict";
import test from "node:test";

import { saveAccount } from "../lib/accounts.mjs";
import { createProvider } from "../lib/provider.mjs";

const dayNow = Date.parse("2026-11-22T04:00:00Z"); // 2026-11-22 12:00 Beijing

const account = (extra = {}) => ({
  mode: "password",
  site: "top",
  siteURL: "https://anyrouter.top",
  apiBase: "https://anyrouter.top/v1",
  key: "",
  keyId: "",
  userId: "123",
  username: "alice",
  password: "",
  session: "session=original; acw_tc=waf",
  accessToken: "",
  headers: "",
  checkinEnabled: true,
  ...extra
});
const stored = extra => saveAccount(account(extra));
const savedRetired = mode => saveAccount(account({ mode }));

async function makeProvider({ auth }) {
  let calls = 0;
  const hooks = await createProvider({}, {}, {
    fetchImpl: async () => { calls++; throw new Error("site request not allowed"); },
    now: () => dayNow
  });
  return { hooks, calls: () => calls, getAuth: async () => auth };
}

// The supported rc.52 console has no /api/user/sign_in and authenticates from
// Authorization Bearer only. Old Cookie/password/opaque-token records must still
// parse but fail locally with migration guidance and no network request.
for (const [name, extra] of [
  ["saved password", { mode: "password", password: "synthetic-password", checkinEnabled: true }],
  ["opaque old system token", { mode: "access-token", session: "", accessToken: "system-token" }],
]) test(`${name} check-in fails locally with migration guidance and no request`, async () => {
  const auth = stored(extra);
  const p = await makeProvider({ auth });
  const result = await p.hooks.auth.checkin(p.getAuth, {});
  assert.equal(result.outcome, "ineligible");
  assert.match(result.message, /rc\.52|浏览器|PAT/);
  assert.equal(p.calls(), 0, "no legacy sign-in POST or preflight is allowed");
});

test("retired session and legacy-session records are rejected as unsupported", () => {
  for (const mode of ["session", "legacy-session"]) {
    assert.throws(() => savedRetired(mode), /无法识别的 AnyRouter 账号模式/);
  }
});

test("api-key-only accounts cannot check in and make no site request", async () => {
  let calls = 0;
  const hooks = await createProvider({}, {}, {
    fetchImpl: async () => { calls++; throw new Error("site request not allowed"); },
    now: () => dayNow
  });
  const auth = stored({ mode: "api-key", userId: "", session: "", key: "sk-test" });
  const result = await hooks.auth.checkin(async () => auth, {});
  assert.equal(result.outcome, "ineligible");
  assert.equal(calls, 0);
});
