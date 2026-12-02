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

test("retired session and legacy-session records are rejected as unsupported", () => {
  for (const mode of ["session", "legacy-session"]) {
    assert.throws(() => savedRetired(mode), /无法识别的 AnyRouter 账号模式|不是 PAT 账号/);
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
