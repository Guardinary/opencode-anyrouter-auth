import { randomUUID } from "node:crypto";
import { SITES, saveAccount } from "./accounts.mjs";
import { isConsolePat, positiveId, redactedMessage, throwIfAborted, usableModelKey } from "./safety.mjs";

const SITE = SITES.top, MODEL_BASE = `${SITE}/v1`;
const bearerValue = value => String(value ?? "").trim().replace(/^Bearer +/i, "");
const usingPat = inputs => isConsolePat(bearerValue(inputs.accessToken));
const importsPatKey = inputs => inputs.importModelKey === "yes" || inputs.importModelKey === "by-id";

function prompts() {
  return [
    { type: "password", key: "accessToken", message: "AnyRouter PAT（nap_ 开头；签到另需 wallet:read/write）",
      validate: value => isConsolePat(bearerValue(value)) ? undefined : "请输入有效的 nap_ PAT。" },
    { type: "select", key: "importModelKey", message: "如何连接模型？读取已有 Key 需要 api_key:read 和 api_key:reveal。",
      condition: usingPat,
      options: [{ label: "不自动导入（可手填模型 Key）", value: "no" }, { label: "自动导入唯一可用的模型 Key", value: "yes" }, { label: "高级：指定要导入的 Key ID", value: "by-id" }] },
    { type: "password", key: "modelKey", message: "已有模型 API Key（可选，用于测试和对话）",
      condition: inputs => !(usingPat(inputs) && importsPatKey(inputs)),
      validate: value => !value || usableModelKey(value) ? undefined : "模型 Key 无效、被掩码或含空白。" },
    { type: "text", key: "keyId", message: "目标模型 Key ID",
      condition: inputs => !inputs.modelKey && inputs.importModelKey === "by-id",
      validate: value => !value || positiveId(value) ? undefined : "Key ID 必须是正整数。" },
  ];
}

function accountFromInputs(inputs = {}) {
  if (inputs.modelKey && !usableModelKey(inputs.modelKey)) throw new Error("请填写完整有效模型 API Key 或留空");
  if (inputs.keyId && !positiveId(inputs.keyId)) throw new Error("模型 Key ID 必须是正整数");
  const tokenValue = bearerValue(inputs.accessToken);
  if (!isConsolePat(tokenValue)) throw new Error("仅支持 nap_ 开头的 AnyRouter 个人访问令牌（PAT）。");
  if (inputs.importModelKey === "by-id" && !positiveId(inputs.keyId)) throw new Error("指定导入时必须填写目标模型 Key ID。");
  return { mode: "access-token", site: "top", siteURL: SITE, apiBase: MODEL_BASE,
    key: "", keyId: String(inputs.keyId ?? "").trim(), email: "", username: "",
    accessToken: "", browserAccessToken: tokenValue, userId: positiveId(inputs.userId), session: "",
    loginGeneration: randomUUID() };
}

const failed = (error, account = {}) => ({
  type: "failed",
  error: redactedMessage(error?.name === "AbortError" || error?.name === "TimeoutError" ? "登录已取消或超时" : error?.message || "站点未能完成登录", account),
});

async function finishLogin(op, inputs, now) {
  const profile = await op.profile();
  let key = String(inputs.modelKey ?? "").trim(), keyId = String(inputs.keyId ?? "").trim();
  if (!key && isConsolePat(profile.account.browserAccessToken) && importsPatKey(inputs)) {
    ({ key, keyId } = await op.importPatKey(keyId));
  }
  const state = { ...profile.account, ...op.account(), key, keyId, hasModelKey: usableModelKey(key) };
  const { type, ...record } = saveAccount(state, {}, now());
  // This is the host's stable account identity, not a capability label.
  // Renaming it would duplicate existing keyless PAT accounts on reconnect.
  if (!state.hasModelKey) record.accountId = `AnyRouter ${state.userId}（PAT 只读）`;
  return { type: "success", ...record };
}

export function createLoginMethods({ site, now = Date.now } = {}) {
  return [{
    type: "oauth",
    label: "PAT 连接",
    prompts: prompts(),
    async authorize(inputs = {}, { signal } = {}) {
      throwIfAborted(signal);
      let account;
      try { account = accountFromInputs(inputs); } catch (error) { return failed(error); }
      let used = false;
      return {
        url: "", method: "auto",
        instructions: "正在只读校验 AnyRouter PAT 和已有模型 Key；不会签到或创建/轮换令牌。",
        async callback(_value, { signal: callbackSignal } = {}) {
          if (used) return failed(new Error("这次登录已经完成，请重新发起。"));
          used = true;
          let op;
          try {
            throwIfAborted(signal); throwIfAborted(callbackSignal);
            const combined = signal && callbackSignal ? AbortSignal.any([signal, callbackSignal]) : callbackSignal || signal;
            op = site.openSession(account, { signal: combined, allowPatKeyImport: usingPat(inputs) && importsPatKey(inputs) && !inputs.modelKey });
            return await finishLogin(op, inputs, now);
          } catch (error) {
            return failed(error, account);
          } finally { op?.close(); }
        },
      };
    },
  }];
}

export { prompts, accountFromInputs, finishLogin };
