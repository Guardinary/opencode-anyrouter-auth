import { randomUUID } from "node:crypto";
import { SITES, OWNED_SESSION_MODES, saveAccount, usageAccount } from "./accounts.mjs";
import { startOAuthBrowser } from "./oauth-browser.mjs";
import { browserBearerExpiryMs, isConsolePat, positiveId, redactedMessage, throwIfAborted, usableModelKey, validLoginRefresh } from "./safety.mjs";

const SITE = SITES.top, MODEL_BASE = `${SITE}/v1`;
const required = value => typeof value === "string" && value.trim() ? undefined : "此项必填。";
const bearerValue = value => String(value ?? "").trim().replace(/^Bearer +/i, "");
const usingPat = inputs => isConsolePat(bearerValue(inputs.accessToken));
const importsPatKey = inputs => inputs.importModelKey === "yes" || inputs.importModelKey === "by-id";
function prompts(mode) {
  const out = [];
  if (mode === "password") out.push(
    {type:"text",key:"username",message:"AnyRouter 站点用户名或邮箱",validate:required},
    {type:"password",key:"password",message:"AnyRouter 站点密码（不是 GitHub/LinuxDO 密码）",validate:required});
  if (mode === "access-token") out.push(
    {type:"password",key:"accessToken",message:"控制台 PAT（nap_ 开头；签到另需 wallet:read/write）",validate:required},
    {type:"select",key:"importModelKey",message:"如何连接模型？读取已有 Key 需要 api_key:read 和 api_key:reveal。",condition:usingPat,
      options:[{label:"不自动导入（可手填模型 Key）",value:"no"},{label:"自动导入唯一可用的模型 Key",value:"yes"},{label:"高级：指定要导入的 Key ID",value:"by-id"}]});
  out.push({type:"password",key:"modelKey",message:"已有模型 API Key（可选，用于测试和对话）",
    condition:inputs=>!(mode==="access-token" && usingPat(inputs) && importsPatKey(inputs)),
    validate:v=>!v||usableModelKey(v)?undefined:"模型 Key 无效、被掩码或含空白。"});
  if (mode === "access-token") out.push({type:"text",key:"keyId",message:"目标模型 Key ID",
    condition:inputs=>!inputs.modelKey && inputs.importModelKey==="by-id",validate:v=>!v||positiveId(v)?undefined:"Key ID 必须是正整数。"});
  else out.push({type:"password",key:"usagePat",message:"绑定 PAT（可选；用于余额、用量、站外同步和签到，签到需 wallet:read/write）",
    validate:v=>!String(v??"").trim()||isConsolePat(bearerValue(v))?undefined:"请输入有效的 nap_ PAT 或留空。"});
  return out;
}
function accountFromInputs(mode, inputs = {}) {
  if (inputs.modelKey && !usableModelKey(inputs.modelKey)) throw new Error("请填写完整有效模型 API Key 或留空");
  if (inputs.keyId && !positiveId(inputs.keyId)) throw new Error("模型 Key ID 必须是正整数");
  const tokenValue = mode === "access-token" ? bearerValue(inputs.accessToken) : "";
  const pat = isConsolePat(tokenValue);
  const usagePat = bearerValue(inputs.usagePat);
  if (usagePat && (!isConsolePat(usagePat) || mode === "access-token" || mode === "api-key")) throw new Error("请为本站登录填写有效的 nap_ PAT 或留空。");
  const userId = mode === "access-token" ? positiveId(inputs.userId) : "";
  if (mode === "access-token") {
    // Only modern nap_ PATs are accepted; opaque legacy system tokens are retired.
    if (!pat) throw new Error("旧版系统令牌已停用，请改用 nap_ 开头的新版个人访问令牌（PAT）或浏览器登录。");
    if (inputs.importModelKey === "by-id" && !positiveId(inputs.keyId)) throw new Error("指定导入时必须填写目标模型 Key ID。");
  }
  return {mode,site:"top",siteURL:SITE,apiBase:MODEL_BASE,key:"",keyId:String(inputs.keyId??"").trim(),email:"",
    username:mode==="password"?String(inputs.username??"").trim():"",
    password:mode==="password"?String(inputs.password??""):"",
    accessToken:"",
    ...(pat ? { browserAccessToken: tokenValue } : {}), ...(usagePat ? { usagePat } : {}),
    userId,session:"",
    checkinEnabled:mode!=="api-key"&&mode!=="access-token"&&mode!=="password",loginGeneration:randomUUID()};
}
const failed = (error, account = {}) => ({type:"failed",error:redactedMessage(error?.name==="AbortError"||error?.name==="TimeoutError"?"登录已取消或超时":error?.message||"站点未能完成登录",account)});
async function finishLogin(op, inputs, now, site) {
  const profile = await op.profile();
  if (profile.account.usagePat) {
    const binding = site.openSession(usageAccount(profile.account), { signal: op.signal });
    try { await binding.self(); } finally { binding.close(); }
  }
  let key = String(inputs.modelKey??"").trim(), keyId = String(inputs.keyId??"").trim();
  if (!key && isConsolePat(profile.account.browserAccessToken) && importsPatKey(inputs)) {
    ({ key, keyId } = await op.importPatKey(keyId));
  }
  const state={...profile.account,...op.account(),key,keyId,hasModelKey:usableModelKey(key)};
  const time = now();
  if (OWNED_SESSION_MODES.has(state.mode) && (!validLoginRefresh(state.loginRefresh, state.browserAccessToken, state.userId) ||
      state.loginRefresh.expiresAt <= time || browserBearerExpiryMs(state.browserAccessToken) <= time)) {
    throw new Error("独立续期会话无效或已过期，登录未完成，请重新登录。");
  }
  const {type,...record}=saveAccount(state, {}, time);
  // Magpie merges new sign-ins with the same accountId and UID. A site-only
  // login must not replace the inference record just because they share a UID.
  if (state.browserAccessToken && !state.hasModelKey) {
    record.accountId = `AnyRouter ${state.userId}（${isConsolePat(state.browserAccessToken) ? "PAT 只读" : "仅站点"}）`;
  }
  return {type:"success",...record};
}

export function createLoginMethods({ site, now = Date.now, options = {}, startBrowser = startOAuthBrowser } = {}) {
  async function authorizeOAuth(provider, inputs, { signal } = {}) {
    let account, browser;
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      throwIfAborted(signal);
      account = accountFromInputs(provider, inputs);
      const bootstrap = site.openSession(account, { signal: controller.signal });
      let grant;
      try { grant = await bootstrap.beginOAuth(provider); } finally { bootstrap.close(); }
      browser = await startBrowser(grant.url, { provider, state: grant.state, signal: controller.signal,
        browserPath: options.oauthBrowserPath, timeoutMs: Math.min(300000, grant.expiresAt - now()) });
      let used = false;
      return { url:"", method:"auto", instructions:"已打开独立登录窗口。请在窗口完成登录和授权；回调由插件接收，完成后自动关闭。不会使用主浏览器的刷新 Cookie。",
        async callback(_value, { signal: callbackSignal } = {}) {
          if (used) return failed(new Error("这次登录已经结束，请重新发起。")); used = true;
          const stop = () => controller.abort(callbackSignal.reason);
          callbackSignal?.addEventListener("abort", stop, { once:true });
          let exchange, authenticated;
          try {
            throwIfAborted(callbackSignal); throwIfAborted(controller.signal);
            const value = await browser.callback;
            await browser.close(); browser = undefined;
            throwIfAborted(controller.signal);
            exchange = site.openSession({ ...account, sessionState:grant.edgeState }, { signal:controller.signal });
            const login = await exchange.completeOAuth(value, provider, grant);
            account = login.account;
            authenticated = site.openSession(account, { signal:controller.signal });
            return await finishLogin(authenticated, inputs, now, site);
          } catch (error) { return failed(error, account); }
          finally {
            exchange?.close(); authenticated?.close();
            callbackSignal?.removeEventListener("abort", stop); signal?.removeEventListener("abort", abort);
            await browser?.close();
          }
        } };
    } catch (error) {
      signal?.removeEventListener("abort", abort); await browser?.close();
      return failed(error, account);
    }
  }

  function siteMethod(mode, label) {
    return {type:"oauth",label,prompts:prompts(mode),async authorize(inputs={}, {signal}={}) {
      throwIfAborted(signal);
      if (mode === "github" || mode === "linuxdo") return authorizeOAuth(mode, inputs, { signal });
      let account;
      try {account=accountFromInputs(mode,inputs);}catch(error){return failed(error);}
      let used=false;
      return {url:"",method:"auto",
        instructions:mode==="password"?"正在登录并校验本站账号和已有 Key；包含一次认证 POST，不会额外签到或创建/轮换令牌。":"正在只读校验本站账号和已有 Key；不会签到或创建/轮换令牌。",
        async callback(value,{signal:callbackSignal}={}) {
          if(used)return failed(new Error("这次登录已经完成，请重新发起。"));used=true;
          let op;
          try {
            throwIfAborted(signal);throwIfAborted(callbackSignal);
            const combined=signal&&callbackSignal?AbortSignal.any([signal,callbackSignal]):callbackSignal||signal;
            op=site.openSession(account,{signal:combined, allowPatKeyImport: mode === "access-token" && usingPat(inputs) && importsPatKey(inputs) && !inputs.modelKey});
            if (mode === "password") {
              const login = await op.login({ allowModern: true });
              if (login.account.browserAccessToken) {
                const loginSignal = op.signal;
                account = login.account;
                const authenticated = site.openSession(account, { signal: loginSignal });
                try { return await finishLogin(authenticated, inputs, now, site); } finally { authenticated.close(); }
              }
            }
            return await finishLogin(op,inputs,now,site);
          }catch(error){return failed(error,account);}finally{op?.close();}
        }};
    }};
  }
  const methods=[
    siteMethod("password","AnyRouter 账号密码"),
    siteMethod("linuxdo","LinuxDO 登录"),
    siteMethod("github","GitHub 登录"),
    siteMethod("access-token","PAT 连接"),
    {type:"api",label:"AnyRouter 模型 API Key（仅推理）",placeholder:"sk-…"}
  ];
  return methods;
}

export { prompts, accountFromInputs, finishLogin };
