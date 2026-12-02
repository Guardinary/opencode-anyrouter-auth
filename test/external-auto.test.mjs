import assert from "node:assert/strict";
import test from "node:test";
import { saveAccount } from "../lib/accounts.mjs";
import { createProvider } from "../lib/provider.mjs";

const time = Date.parse("2026-11-26T04:00:00Z");
const pat = `nap_${"SyntheticAuto".padEnd(43, "x")}`;
const base = { mode: "access-token", site: "top", siteURL: "https://anyrouter.top", userId: "123", browserAccessToken: pat, key: "sk-synthetic-current", loginGeneration: "synthetic-auto-login" };

test("GUI external sync is default-off with an explicit shared-key/device provenance warning", async () => {
  let auth = saveAccount({ ...base }, {}, time);
  const paths = [];
  const hooks = await createProvider({ magpie: { option: (_id, key) => key === "site-external-usage" ? false : undefined }, client: { auth: { set: async ({ body }) => { auth = body; } } } }, {}, { now: () => time, fetchImpl: async url => { paths.push(new URL(url).pathname); return Response.json({ success: true, data: { id: 123 } }); } });
  await hooks.config({ provider: { anyrouter: {} } });
  const option = hooks.auth.options.find(item => item.key === "site-external-usage");
  assert.ok(option); assert.equal(option.default, false); assert.match(option.confirm, /重复|其他.*设备|来源/);
  assert.deepEqual(await hooks.auth.calls(async () => auth), { calls: [] }); assert.deepEqual(paths, []);
});
