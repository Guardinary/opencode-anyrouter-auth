import assert from "node:assert/strict";
import test from "node:test";
import { importCookieHeader, serializeSession } from "../lib/cookies.mjs";
import {
  PLACEHOLDER_KEY,
  accountCapabilities,
  assertSameUser,
  beijingDay,
  normalizeApiBase,
  protocolBase,
  readAccount,
  saveAccount,
  patchAccountAuth,
  withSiteIdentity
} from "../lib/accounts.mjs";

const account = (extra = {}) => ({
  schema: 2,
  provider: "anyrouter",
  mode: "password",
  site: "top",
  siteURL: "https://anyrouter.top",
  apiBase: "https://anyrouter.top/v1",
  key: "inference-secret",
  keyId: "7",
  userId: "123",
  username: "alice",
  password: "one-time-password",
  session: "session=site-secret",
  accessToken: "",
  headers: "",
  checkinEnabled: false,
  ...extra
});

test("passwords are never persisted", () => {
  for (const mode of ["password", "github", "linuxdo", "access-token"]) {
    const auth = saveAccount(account({ mode, checkinEnabled: false }));
    assert.doesNotMatch(JSON.stringify(auth), /one-time-password/);
    assert.equal(readAccount(auth).checkinEnabled, false);
    assert.equal(readAccount(auth).key, "inference-secret");
    assert.equal(readAccount(auth).password, undefined);
  }
  const auth = saveAccount(account({ checkinEnabled: true }));
  assert.equal(readAccount(auth).password, undefined);
  assert.equal(readAccount(auth).checkinEnabled, true);
  assert.equal(auth.uid, "anyrouter:123");
  assert.equal(auth.expires, 0);
});

test("site accounts may omit a model key; the placeholder is never a real key", () => {
  for (const mode of ["password", "github", "linuxdo", "access-token"]) {
    const auth = saveAccount(account({ mode, key: "" }));
    assert.equal(auth.access, PLACEHOLDER_KEY);
    const restored = readAccount(auth);
    assert.equal(restored.key, "");
    assert.equal(restored.hasModelKey, false);
    assert.equal(accountCapabilities(restored).inference, false);
  }
  const withKey = saveAccount(account({ key: "real-key" }));
  assert.equal(withKey.access, "real-key");
  assert.equal(readAccount(withKey).hasModelKey, true);
  assert.equal(accountCapabilities(readAccount(withKey)).inference, true);
});

test("API-key-only credentials require a real key and cannot acquire site capabilities", () => {
  assert.throws(() => saveAccount(account({ mode: "api-key", key: "" })), /推理 key/);
  const auth = saveAccount(account({ mode: "api-key", accessToken: "site-token", password: "p", key: "model-key", checkinEnabled: true }));
  assert.doesNotMatch(JSON.stringify(auth), /one-time-password|site-secret|site-token/);
  assert.deepEqual(accountCapabilities(readAccount(auth)), { inference: true, usage: false, checkin: false });
});

test("legacy flat/metadata records are rejected as unsupported", () => {
  // Native type:"api" + auth.key stays supported without any metadata.
  const pure = readAccount({ type: "api", key: "key" });
  assert.equal(pure.siteURL, "https://anyrouter.top");
  assert.equal(pure.apiBase, "");
  assert.deepEqual(accountCapabilities(pure), { inference: true, usage: false, checkin: false });
  for (const metadata of [
    { site: "top" },
    { username: "alice", password: "legacy-password", userId: 123, endpoint: "https://anyrouter.top/v1", siteURL: "https://anyrouter.top", site: "top" },
    { site: "top", apiEndpoint: "top" },
    { endpoint: "https://relay.example/v1" },
  ]) assert.throws(() => readAccount({ type: "api", key: "key", metadata }), /已下线的旧格式/);
});

test("corrupt versioned credentials and unsafe legacy endpoints fail visibly", () => {
  assert.throws(() => readAccount({ type: "oauth", refresh: "broken", access: "key" }), /无法识别/);
  for (const metadata of [
    { endpoint: "sk-not-a-url" }, { endpoint: "file:///tmp/key" },
    { endpoint: "https://user:secret@site.example" }, { endpoint: "https://site.example?key=secret" },
    { siteURL: "https://relay.example" }, { site: "untrusted" }
  ]) assert.throws(() => readAccount({ type: "api", key: "key", metadata }), /已下线的旧格式/);
  assert.throws(() => saveAccount(account({ mode: "api-key", key: "" })), /推理 key/);
  assert.throws(() => saveAccount(account({ userId: "" })), /账号 ID/);
});

test("protocol base paths stay on anyrouter.top and do not accumulate versions", () => {
  assert.equal(protocolBase("https://anyrouter.top/"), "https://anyrouter.top/v1");
  assert.equal(protocolBase("https://anyrouter.top/v1", "gemini"), "https://anyrouter.top/v1beta");
  assert.equal(protocolBase("https://anyrouter.top/v1beta", "anthropic"), "https://anyrouter.top/v1");
  assert.equal(normalizeApiBase("https://anyrouter.top"), "https://anyrouter.top/v1");
  assert.equal(normalizeApiBase("https://anyrouter.top/v1beta"), "https://anyrouter.top/v1");
  assert.throws(() => normalizeApiBase("https://a-ocnfniawgw.cn-shanghai.fcapp.run/v1"), /API 端点/);
  assert.throws(() => normalizeApiBase("https://relay.example/v1"), /API 端点/);
});

test("UID validation prevents cross-account session replacement", () => {
  assert.equal(assertSameUser(account(), { id: 123 }), "123");
  assert.throws(() => assertSameUser(account(), { id: 124 }), /不一致/);
  assert.throws(() => assertSameUser(account(), {}), /缺失/);
  assert.equal(saveAccount(account()).uid, "anyrouter:123");
});

test("account names prefer real email, then site username or UID, never the display remark", () => {
  for (const mode of ["password", "github", "linuxdo", "access-token"]) {
    const state = account({ mode, label: "shared-label", email: " alice@example.test " });
    assert.equal(saveAccount(state).accountId, "alice@example.test");
    assert.equal(saveAccount({ ...state, email: "" }).accountId, "alice");
    assert.equal(saveAccount({ ...state, email: "not-an-email" }).accountId, "alice");
    assert.equal(saveAccount({ ...state, email: "", username: "" }).accountId, "AnyRouter 123");
  }
});

test("shared remarks do not create equal account names or collapse distinct UIDs", () => {
  const alice = saveAccount(account({ label: "shared-label", email: "alice@example.test" }));
  const bob = saveAccount(account({ label: "shared-label", email: "bob@example.test", userId: "456", username: "bob" }));
  assert.equal(alice.accountId, "alice@example.test");
  assert.equal(bob.accountId, "bob@example.test");
  assert.notEqual(alice.uid, bob.uid);
  assert.equal(readAccount(alice).label, undefined);
  assert.equal(readAccount(bob).label, undefined);
  const another = saveAccount(account({ email: "alice@example.test", userId: "789" }));
  assert.notEqual(another.uid, alice.uid, "a shared email cannot override distinct site identities");
});

test("session refresh preserves both corrected and legacy native names until an explicit host migration", () => {
  for (const accountId of ["alice@example.test", "old-remark"]) {
    const original = { ...saveAccount(account({ label: "old-remark", email: "alice@example.test" })), accountId };
    const before = JSON.stringify(original);
    const refreshed = saveAccount({ ...readAccount(original), email: "new@example.test", username: "new-site-name", sessionState: serializeSession(importCookieHeader("session=new")) }, original);
    assert.equal(refreshed.accountId, accountId, "do not orphan native aliases or account-name routing settings");
    assert.equal(refreshed.uid, original.uid);
    assert.equal(readAccount(refreshed).session, "", "no Cookie state is read back");
    assert.equal(JSON.parse(refreshed.refresh).sessionState, undefined, "no Cookie state is persisted");
    assert.equal(JSON.stringify(original), before);
  }
});

test("business saves cannot reintroduce retired OAuth fields from the previous record", () => {
  const original = saveAccount(account({ mode: "github" }));
  const stale = { siteHeaders: { cookie: "synthetic-retired-cookie" }, endpoint: "https://retired.example/v1", apiEndpoint: "retired", headers: "synthetic-old-headers", label: "old", retryAfterSeconds: 99 };
  original.refresh = JSON.stringify({ ...JSON.parse(original.refresh), ...stale, futureSetting: { enabled: true } });
  original.metadata = { unrelated: "host-setting" };
  original.accountId = "kept-account-name";
  const before = JSON.stringify(original);
  const patched = patchAccountAuth(original, { lastCheckinDay: "2026-12-02" });
  for (const name of Object.keys(stale)) assert.equal(Object.hasOwn(JSON.parse(patched.refresh), name), false, name);
  assert.deepEqual(JSON.parse(patched.refresh).futureSetting, { enabled: true });
  assert.deepEqual(patched.metadata, original.metadata);
  assert.equal(patched.accountId, original.accountId);
  assert.equal(patched.access, original.access);
  assert.equal(JSON.stringify(original), before);
});

test("legacy API metadata records are rejected and never leak remark fields", () => {
  const original = { type: "api", key: "model-secret", metadata: {
    email: "old-remark", username: "alice", password: "site-secret", userId: "123", session: "session=original", checkinEnabled: true
  } };
  const before = JSON.stringify(original);
  assert.throws(() => readAccount(original), /已下线的旧格式/);
  assert.equal(JSON.stringify(original), before);
});

test("site identity enrichment verifies UID and never promotes a remark into an email", () => {
  const source = account({ email: "" });
  const enriched = withSiteIdentity(source, { id: 123, username: " site-alice ", email: " alice@example.test " });
  assert.equal(enriched.email, "alice@example.test");
  assert.equal(enriched.username, "site-alice");
  assert.equal(source.email, "");
  assert.equal(withSiteIdentity(source, { id: 123 }).email, "");
  assert.equal(withSiteIdentity(enriched, { id: 123 }).email, "alice@example.test");
  assert.equal(withSiteIdentity(enriched, { id: 123, email: "" }).email, "");
  assert.equal(withSiteIdentity(enriched, { id: 123, email: "not-an-email" }).email, "");
  assert.throws(() => withSiteIdentity(source, { id: 456, email: "other@example.test" }), /不一致/);
});

test("account capabilities separate inference, usage and check-in", () => {
  const jwt = `${Buffer.from('{"alg":"HS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 900 })).toString("base64url")}.sig`;
  const pat = `nap_${"SyntheticCap".padEnd(43, "x")}`;
  // rc.52 accepts Authorization Bearer only; Cookie/password/opaque token records
  // still parse but have no console capability.
  const password = readAccount(saveAccount(account({ key: "", checkinEnabled: false })));
  assert.deepEqual(accountCapabilities(password), { inference: false, usage: false, checkin: false });
  const token = readAccount(saveAccount(account({ mode: "access-token", key: "", password: "", session: "", accessToken: "system-token" })));
  assert.deepEqual(accountCapabilities(token), { inference: false, usage: false, checkin: false });
  const bearer = readAccount(saveAccount(account({ mode: "github", key: "", password: "", checkinEnabled: false, browserAccessToken: jwt })));
  assert.deepEqual(accountCapabilities(bearer), { inference: false, usage: true, checkin: true });
  const patAccount = readAccount(saveAccount(account({ mode: "access-token", key: "", password: "", session: "", browserAccessToken: pat })));
  assert.deepEqual(accountCapabilities(patAccount), { inference: false, usage: true, checkin: false });
});

test("retired session and legacy-session records reject cleanly and never become empty accounts", () => {
  const oauth = mode => ({ type: "oauth", refresh: JSON.stringify({ provider: "anyrouter", schema: 2, mode, userId: "123", key: "" }) });
  for (const mode of ["session", "legacy-session"]) {
    assert.throws(() => readAccount(oauth(mode)), /已下线/);
    assert.throws(() => saveAccount(account({ mode })), /无法识别的 AnyRouter 账号模式/);
  }
  // A flat legacy record with only session/cookie state is also unsupported.
  assert.throws(() => readAccount({ type: "api", key: "sk-model", metadata: { userId: "123", session: "session=old" } }), /已下线/);
  // A supported password record with a leftover legacy session field still reads, dropping the cookie.
  const passwordLegacy = readAccount(saveAccount(account({ mode: "password", session: "session=old" })));
  assert.equal(passwordLegacy.mode, "password");
  assert.equal(passwordLegacy.session, "");
});

test("Beijing-day boundaries are independent of the runtime timezone", () => {
  assert.equal(beijingDay(Date.parse("2026-10-28T15:59:59Z")), "2026-10-28");
  assert.equal(beijingDay(Date.parse("2026-10-28T16:00:00Z")), "2026-10-29");
});
