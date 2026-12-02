import assert from "node:assert/strict";
import test from "node:test";
import { createLoginMethods } from "../lib/login-methods.mjs";

test("login methods can be constructed independently without starting network or browsers", async () => {
  let requests = 0;
  const site = { openSession: () => { requests++; assert.fail("not authorizing"); } };
  const methods = createLoginMethods({ site });
  assert.deepEqual(methods.map(m => m.label), ["AnyRouter 账号密码", "LinuxDO 登录", "GitHub 登录", "PAT 连接", "AnyRouter 模型 API Key（仅推理）"]);
  assert.deepEqual(methods.map(m => m.type), ["oauth", "oauth", "oauth", "oauth", "api"]);
  const pat = await methods[3].authorize({ accessToken: `nap_${"SyntheticBoundary".padEnd(43, "x")}` });
  assert.equal(pat.method, "auto");
  assert.equal(requests, 0, "actual authentication belongs to callback, not factory construction");
  assert.equal(methods[4].authorize, undefined);
});
