import assert from "node:assert/strict";
import test from "node:test";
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

const pat = `nap_${"SyntheticAccount".padEnd(43, "x")}`;
const account = (extra = {}) => ({
  schema: 2,
  provider: "anyrouter",
  mode: "access-token",
  site: "top",
  siteURL: "https://anyrouter.top",
  apiBase: "https://anyrouter.top/v1",
  key: "inference-secret",
  keyId: "7",
  userId: "123",
  username: "alice",
  browserAccessToken: pat,
  ...extra
});

test("PAT records keep the model key separate and never persist retired secrets", () => {
  const auth = saveAccount(account({ password: "one-time-password", session: "session=site-secret", accessToken: "old-token" }));
  assert.doesNotMatch(JSON.stringify(auth), /one-time-password|session=site-secret|old-token/);
  const restored = readAccount(auth);
  assert.equal(restored.mode, "access-token");
  assert.equal(restored.key, "inference-secret");
  assert.equal(restored.browserAccessToken, pat);
  assert.equal(restored.password, undefined);
  assert.equal(auth.uid, "anyrouter:123");
  assert.equal(auth.expires, 0);
});

test("PAT site accounts may omit a model key; the placeholder is never a real key", () => {
  const auth = saveAccount(account({ key: "" }));
  assert.equal(auth.access, PLACEHOLDER_KEY);
  const restored = readAccount(auth);
  assert.equal(restored.key, "");
  assert.equal(restored.hasModelKey, false);
  assert.deepEqual(accountCapabilities(restored), { inference: false, usage: true, checkin: true });
  const withKey = saveAccount(account({ key: "real-key" }));
  assert.equal(withKey.access, "real-key");
  assert.equal(readAccount(withKey).hasModelKey, true);
  assert.equal(accountCapabilities(readAccount(withKey)).inference, true);
});

test("API-key-only credentials require a real key and cannot acquire site capabilities", () => {
  assert.throws(() => saveAccount({ mode: "api-key", key: "" }), /推理 key/);
  const auth = saveAccount({ mode: "api-key", key: "model-keymodel-key", password: "p", session: "s" });
  assert.doesNotMatch(JSON.stringify(auth), /one-time-password|site-secret|session=s/);
  assert.deepEqual(accountCapabilities(readAccount(auth)), { inference: true, usage: false, checkin: false });
});

test("legacy flat/metadata records are rejected as unsupported", () => {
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

test("corrupt versioned credentials and unsafe endpoints fail visibly", () => {
  assert.throws(() => readAccount({ type: "oauth", refresh: "broken", access: "key" }), /不是 PAT 账号/);
  for (const metadata of [
    { endpoint: "sk-not-a-url" }, { endpoint: "file:///tmp/key" },
    { endpoint: "https://user:secret@site.example" }, { endpoint: "https://site.example?key=secret" },
    { siteURL: "https://relay.example" }, { site: "untrusted" }
  ]) assert.throws(() => readAccount({ type: "api", key: "key", metadata }), /已下线的旧格式/);
  assert.throws(() => saveAccount(account({ browserAccessToken: "" })), /nap_ 令牌/);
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

test("UID validation prevents cross-account replacement", () => {
  assert.equal(assertSameUser(account(), { id: 123 }), "123");
  assert.throws(() => assertSameUser(account(), { id: 124 }), /不一致/);
  assert.throws(() => assertSameUser(account(), {}), /缺失/);
  assert.equal(saveAccount(account()).uid, "anyrouter:123");
});

test("account names prefer real email, then site username or UID, never a remark", () => {
  const state = account({ label: "shared-label", email: " alice@example.test " });
  assert.equal(saveAccount(state).accountId, "alice@example.test");
  assert.equal(saveAccount({ ...state, email: "" }).accountId, "alice");
  assert.equal(saveAccount({ ...state, email: "not-an-email" }).accountId, "alice");
  assert.equal(saveAccount({ ...state, email: "", username: "" }).accountId, "AnyRouter 123");
  const alice = saveAccount(account({ email: "alice@example.test" }));
  const bob = saveAccount(account({ email: "bob@example.test", userId: "456", username: "bob" }));
  assert.notEqual(alice.accountId, bob.accountId);
  assert.notEqual(alice.uid, bob.uid);
  assert.equal(readAccount(alice).label, undefined);
});

test("business saves preserve host-only fields and drop retired OAuth fields", () => {
  const original = saveAccount(account());
  original.refresh = JSON.stringify({ ...JSON.parse(original.refresh), siteHeaders: { cookie: "synthetic-retired-cookie" }, futureSetting: { enabled: true } });
  original.metadata = { unrelated: "host-setting" };
  original.accountId = "kept-account-name";
  const before = JSON.stringify(original);
  const patched = patchAccountAuth(original, { lastCheckinDay: "2026-12-02" });
  assert.equal(Object.hasOwn(JSON.parse(patched.refresh), "siteHeaders"), false);
  assert.deepEqual(JSON.parse(patched.refresh).futureSetting, { enabled: true });
  assert.deepEqual(patched.metadata, original.metadata);
  assert.equal(patched.accountId, original.accountId);
  assert.equal(patched.access, original.access);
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

test("retired session and legacy-session records reject cleanly", () => {
  const oauth = mode => ({ type: "oauth", refresh: JSON.stringify({ provider: "anyrouter", schema: 2, mode, userId: "123", key: "" }) });
  for (const mode of ["session", "legacy-session"]) assert.throws(() => readAccount(oauth(mode)), /已下线|不是 PAT 账号/);
  assert.throws(() => readAccount({ type: "api", key: "sk-model", metadata: { userId: "123", session: "session=old" } }), /已下线的旧格式/);
});

test("Beijing-day boundaries are independent of the runtime timezone", () => {
  assert.equal(beijingDay(Date.parse("2026-10-28T15:59:59Z")), "2026-10-28");
  assert.equal(beijingDay(Date.parse("2026-10-28T16:00:00Z")), "2026-10-29");
});
