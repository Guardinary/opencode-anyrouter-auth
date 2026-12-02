import { readFileSync } from "node:fs";
import { createLoginMethods, prompts, accountFromInputs, finishLogin } from "./login-methods.mjs";
import { PROVIDER, PLACEHOLDER_KEY, SITES, accountCapabilities, readAccount, beijingDay, credentialSnapshot, usageAccount } from "./accounts.mjs";
import { createAccountOperations } from "./account-operations.mjs";
import { createSiteClient } from "./site-client.mjs";
import { MODEL_HINT_HEADER, inferenceHeaders } from "./headers.mjs";
import { createCatalog, protocolOfURL } from "./catalog.mjs";
import { createModelRegistry } from "./model-registry.mjs";
import { declaredConfigModels } from "./declared-models.mjs";
import { readUsage, quotaRate } from "./usage.mjs";
import { createUsageReads } from "./usage-cache.mjs";
import { readExternalCalls } from "./external-calls.mjs";
import { prepareRequest, prepareAnthropicRequest, prepareCodexRequest } from "./request.mjs";
import { loadTextFilter } from "./content-filter.mjs";
import { explainResponse, verifyTokenCountResponse } from "./response.mjs";
import { SessionRepairError } from "./session-repair.mjs";
import { browserBearerExpiryMs, isConsolePat, positiveId, redactedMessage, throwIfAborted, trustedURL } from "./safety.mjs";

const SITE = SITES.top, MODEL_BASE = `${SITE}/v1`;
function requestURL(request, init, headers, account, provider, explicit) {
  const original = trustedURL(request, { model:true });
  const protocol = protocolOfURL(original.href);
  if (protocol === "gemini") {
    // Authenticate from the selected account header, never a gateway key in a
    // query string. Native payloads/paths otherwise remain intact.
    original.pathname = original.pathname.replace(/^\/v1(?:beta)?\//, "/v1beta/").replace(/\/$/, "");
    original.searchParams.delete("key");
    return original.href;
  }
  if (!protocol) return original.href;
  let id = headers.get(MODEL_HINT_HEADER);
  if (!id && typeof init.body === "string" && init.body.length <= 4*1024*1024) {try{id=JSON.parse(init.body).model;}catch{}}
  const entry = Object.entries(explicit.models??{}).find(([name,m])=>name===id||(m.id||name)===id)?.[1];
  const base = entry?.provider?.api || account.apiBase || explicit.api || MODEL_BASE;
  const validBase = trustedURL(base, {base:true});
  const normalized = validBase.href.replace(/\/+$/, "").replace(/\/(?:v1beta)$/, "/v1");
  const root = /\/v1$/.test(normalized)?normalized:`${normalized}/v1`;
  const suffix = original.pathname.match(/\/(?:responses|chat\/completions|messages)\/?$/)?.[0];
  return suffix ? trustedURL(root + suffix + original.search,{model:true}).href : original.href;
}
function checkinFailure(error, account = {}) {
  const kind=error?.kind;
  return {outcome:kind==="captcha"||kind==="waf"?"captcha":["credentials","forbidden","identity","reauthorize"].includes(kind)?"ineligible":kind==="inactive"?"inactive":kind==="already"?"done":"failed",
    message:redactedMessage(error?.message||"AnyRouter 签到未确认成功",account)};
}
const authOptions = [
  {key:"site-today-spend",label:"查询站点今日消耗（非 PAT 账号）",description:"非 PAT 账号默认只查询余额和累计消耗；开启后额外读取今日统计。限流时立即停止。",default:false},
  {key:"site-pat-today-spend",label:"查询站点今日消耗（PAT 账号）",description:"仅对使用 PAT 的本站账号生效，默认开启；需要 usage:read。关闭后仅查询余额和累计消耗。限流时仍立即停止。",default:true},
  {key:"site-external-usage",label:"同步站外用量",description:"默认关闭。现代控制台仅支持无模型 Key 的账号：验证 UID 后在 20 页预算内读取完整有界消费日志；带模型 Key 的账号不支持。",confirm:"站点没有可靠客户端来源字段；其他 Key 也可能被另一 Magpie 账号或设备使用，自动同步仍可能重复计账。确认开启？",default:false},
  {key:"send-codex-headers",label:"发送 Codex 客户端请求头",description:"仅控制 Responses 的客户端请求头和兼容字段；不影响 Claude。",default:true},
  {key:"claude-code-compat",label:"Claude Code 请求兼容",description:"仅控制 Messages 的请求头、beta 参数和 system/metadata；关闭后不注入。",default:true},
  {key:"portable-responses",label:"内联发送完整的 Responses 历史",description:"只内联已知且完整的消息和工具，不处理不透明历史。",default:true},
  {key:"text-filter",label:"发送前替换本地词表中的文字",description:"仅处理 Responses 可见正文；无词表不替换。",default:true},
  {key:"codex-session-repair",label:"清理 Codex 会话的旧资源绑定（有损）",description:"默认关闭，清理后的工具关联必须完整；可能丢失历史上下文。",confirm:"会丢弃发送副本中的加密、压缩或仅引用历史，可能丢失上下文。确认开启？",default:false},
  {key:"request-diagnostics",label:"响应错误诊断",description:"只改写尚未产生内容的明确错误；保留部分输出，绝不重试。",default:true},
];

export async function createProvider(input = {}, options = {}, dependencies = {}) {
  const fetchImpl=dependencies.fetchImpl||((...args)=>fetch(...args)), now=dependencies.now||Date.now;
  const timeoutMs=options.siteTimeoutMs??30000, rate=quotaRate(options.quotaPerUnit??500000);
  const site=createSiteClient({fetchImpl,now,timeoutMs});
  const operations=createAccountOperations({site,client:input.client,timeoutMs,now});
  const usageReads=createUsageReads({now,timeoutMs,cooldownMs:site.cooldownMs});
  const completed = new Map();
  const automaticExternal = () => input.magpie?.option?.(PROVIDER, "site-external-usage") === true;
  let explicit={}, lastConfig;
  const enabled = key => input.magpie?.option?.(PROVIDER,key) !== false;
  const loadRegistry=dependencies.loadRegistry||createModelRegistry({fetchImpl,...(options.modelsRegistryPath?{paths:[options.modelsRegistryPath]}:{})});
  const catalog=createCatalog({site,explicit:()=>explicit,compatibility:()=>enabled("send-codex-headers"),fetchImpl,loadRegistry,now});

  const methods = createLoginMethods({ site, now, options, startBrowser: dependencies.startOAuthBrowser });
  return {
    async config(cfg) {
      cfg.provider??={};
      // A host may call config twice on the object already modified by us. Do
      // not reinterpret plugin defaults as fresh user override declarations.
      if(cfg.provider[PROVIDER]!==lastConfig)explicit=structuredClone(cfg.provider[PROVIDER]??{});
      const p=cfg.provider[PROVIDER]??={name:"AnyRouter",npm:"@ai-sdk/anthropic",api:MODEL_BASE,models:declaredConfigModels()};
      p.api??=MODEL_BASE;p.npm??="@ai-sdk/anthropic";p.models??=declaredConfigModels();lastConfig=p;
    },
    auth:{provider:PROVIDER,methods,icon:`data:image/png;base64,${readFileSync(new URL("../icon.png",import.meta.url)).toString("base64")}`,options:authOptions.map(o=>({...o})),
      async loader(getAuth,provider={}) {
        const initial=readAccount(await getAuth(),provider,now());if(!initial)return{};
        const sameInference = a => a && a.key===initial.key && a.userId===initial.userId && a.apiBase===initial.apiBase && a.loginGeneration===initial.loginGeneration;
        let filterPromise;
        return {apiKey:initial.hasModelKey?initial.key:PLACEHOLDER_KEY,async fetch(request,init={}) {
          const signal=init.signal??(request instanceof Request?request.signal:undefined);
          throwIfAborted(signal);
          let account;try{account=readAccount(await getAuth(),provider,now());}catch{return localError("anyrouter_invalid_account","账号记录无效，请重新登录",400);}
          if(!account)return localError("anyrouter_missing_account","AnyRouter 账号已移除",401);
          if(!accountCapabilities(account,now()).inference)return localError("anyrouter_missing_api_key","该账号没有模型 API Key，不能测试模型或对话。请填写已有的完整模型 Key，或使用「模型 API Key」入口；PAT 不能代替模型 Key。",400);
          if(!sameInference(account))return localError("anyrouter_account_changed","请求期间账号或模型 Key 已变化，请重新发起",409);
          const incoming=new Headers(request instanceof Request?request.headers:undefined);new Headers(init.headers).forEach((v,k)=>incoming.set(k,v));
          let url;try{url=requestURL(request,init,incoming,account,provider,explicit);}catch{return localError("anyrouter_untrusted_destination","已阻止向非受信任地址或未知接口发送模型 Key",400);}
          const protocol=protocolOfURL(url), compat=protocol==="anthropic"?enabled("claude-code-compat"):enabled("send-codex-headers");
          const headers=inferenceHeaders(account,incoming,protocol,compat);
          let target=request instanceof Request?new Request(url,request):url;
          let prepared={...init,headers,redirect:"manual",signal};
          try {
            if(protocol==="responses") {
              if(compat)prepared=await prepareCodexRequest(target,prepared);
              const filter=enabled("text-filter")?await (filterPromise??=loadTextFilter()):null;
              prepared=await prepareRequest(target,prepared,{portableResponses:enabled("portable-responses"),textFilter:filter,sessionRepair:input.magpie?.option?.(PROVIDER,"codex-session-repair")===true});
            } else if(protocol==="anthropic"&&compat)prepared=await prepareAnthropicRequest(target,prepared);
          }catch(error){throwIfAborted(signal);if(error instanceof SessionRepairError)return localError(error.code,error.message,400);return localError("anyrouter_request_config","请求兼容或本地词表配置无效，未发送请求",400);}
          if(prepared.url){url=prepared.url;target=target instanceof Request?new Request(url,target):url;prepared={...prepared};delete prepared.url;}
          try{trustedURL(url,{model:true});}catch{return localError("anyrouter_untrusted_destination","已阻止非受信任的请求目标",400);}
          throwIfAborted(signal);if(!sameInference(readAccount(await getAuth(),provider,now())))return localError("anyrouter_account_changed","准备期间账号已变化，未发送",409);
          const response=await fetchImpl(target,{...prepared,redirect:"manual"});
          if(response.status>=300&&response.status<400){void response.body?.cancel().catch(()=>{});return localError("anyrouter_upstream_redirect","模型接口返回重定向，已阻止转发凭据",502);}
          if (protocol === "gemini" && new URL(url).pathname.endsWith(":countTokens")) return verifyTokenCountResponse(response, { signal });
          return enabled("request-diagnostics")?explainResponse(response,{retryAfterSeconds:explicit.retryAfterSeconds??options.retryAfterSeconds,signal,account,protocol}):response;
        }};
      },
      async usage(getAuth,provider={}, {signal}={}) {
        try {
          throwIfAborted(signal);
          const auth=await getAuth(), storedAccount=readAccount(auth,provider,now());
          if(!storedAccount)return{error:"未连接 AnyRouter 账号",windows:[],signIn:"kept"};
          const account = usageAccount(storedAccount);
          const todaySpend = isConsolePat(account.browserAccessToken)
            ? enabled("site-pat-today-spend")
            : input.magpie?.option?.(PROVIDER, "site-today-spend") === true;
          return await usageReads({auth,account,getAuth,signal,todaySpend},async(signal,onSample)=>{
            if(account.mode==="api-key")return {result:await readUsage(site,account,{quotaPerUnit:rate,now,fetchImpl,signal,todaySpend,onSample}),token:credentialSnapshot(auth)};
            return operations.run("usage",getAuth,provider,signal,async({account,op,persist,check,scope,signal})=>{
              let result=await readUsage(op,account,{quotaPerUnit:rate,now,fetchImpl,signal,todaySpend,onSample});await check();
              try{if(!await persist())result={...result,error:"读取完成，但账号凭据存储不可用或登录已变化，请重新检查",signIn:"kept"};}catch{throwIfAborted(signal);result={...result,error:"读取完成，但账号状态保存失败",signIn:"kept"};}
              return {result,token:scope(),expires:browserBearerExpiryMs(account.browserAccessToken)};
            });
          });
        }catch(error){throwIfAborted(signal);return{error:redactedMessage(error?.message||"读取账号失败"),windows:[],signIn:"kept"};}
      },
      async calls(getAuth, provider = {}, { since = 0, signal } = {}) {
        throwIfAborted(signal);
        if (!automaticExternal()) return { calls: [] };
        return operations.run("calls", getAuth, provider, signal, async ({ account, op, persist, check, signal }) => {
          if (!accountCapabilities(account, now()).usage) throw new Error("站外用量需要有效的浏览器登录 Bearer 或 PAT；模型 Key 不会被判定失效");
          const calls = await readExternalCalls(op, account, { since, signal, check, now, quotaPerUnit: rate });
          await check();
          // A failed read must throw: Magpie retries the same cursor. Returning
          // an empty success after partial paging or a failed save loses calls.
          let saved;
          try { saved = await persist(); } catch { throw new Error("站外用量读取完成，但 Cookie 保存失败，未返回部分用量"); }
          if (!saved) throw new Error("站外用量读取完成，但账号变化或凭据存储不可用，未返回部分用量");
          return { calls };
        });
      },
      async checkin(getAuth, provider = {}, { signal } = {}) {
        try {
          return await operations.run("checkin", getAuth, provider, signal, async ({ account, op, persist, check, signal }) => {
            if (!accountCapabilities(account, now()).checkin) {
              return { outcome: "ineligible", message: "该账号没有浏览器登录会话，无法签到；请通过 GitHub/LinuxDO 独立登录或使用 PAT 读取用量。" };
            }
            let day = beijingDay(now());
            const key = `${account.siteURL}:${account.userId}:${account.loginGeneration}`;
            for (const [k, v] of completed) if (v.day !== day) completed.delete(k);
            if (account.lastCheckinDay === day && ["claimed", "done"].includes(account.lastCheckin?.outcome) || completed.get(key)?.day === day) {
              return { outcome: "done", message: "该账号今天的签到已确认完成" };
            }
            let result;
            try {
              // rc.52 check-in verifies the Bearer identity first; there is no
              // saved-password re-login or legacy /api/user/sign_in fallback.
              await op.self();
              await check();
              const confirmed = site.checkinResult(await op.signIn(), rate);
              result = confirmed.lastCheckin;
              // Preflight or queue waits may cross Beijing midnight. Record the
              // confirmation day rather than the day captured before the GET.
              day = confirmed.lastCheckinDay;
            } catch (error) {
              throwIfAborted(signal);
              result = checkinFailure(error, account);
            }
            const success = ["claimed", "done"].includes(result.outcome);
            if (success) completed.set(key, { day });
            try {
              const patch = success ? { lastCheckinDay: day, lastCheckin: result } : {};
              if (!await persist(patch)) {
                return { ...result, message: `${result.message}；登录已变化或本地存储不可用，旧登录状态未保存` };
              }
            } catch { return { ...result, message: `${result.message}；本地登录状态保存失败` }; }
            return result;
          });
        } catch (error) {
          throwIfAborted(signal);
          return checkinFailure(error);
        }
      }
    },
    provider:{id:PROVIDER,models:(provider,{auth,signal}={})=>catalog(provider,readAccount(auth,provider,now()),{signal})},
    "chat.headers":async(context,output)=>{
      if(context.model?.providerID!==PROVIDER&&context.provider?.info?.id!==PROVIDER)return;
      output.headers??={};const h=new Headers(output.headers), supplied=new Headers(context.model?.headers);
      const modelId=context.model?.id||context.model?.api?.id;if(modelId)output.headers[MODEL_HINT_HEADER]=modelId;
      if(context.sessionID&&!supplied.has("x-session-id")&&!h.has("x-session-id"))output.headers["x-session-id"]=context.sessionID;
      if(context.sessionID&&context.model?.api?.npm==="@ai-sdk/anthropic"&&!supplied.has("x-claude-code-session-id")&&!h.has("x-claude-code-session-id"))output.headers["x-claude-code-session-id"]=context.sessionID;
    }
  };
}
function localError(code,message,status){return Response.json({error:{type:"invalid_request_error",code,message}},{status,headers:{"x-magpie-sign-in":"kept"}});}
export const _internal={prompts,accountFromInputs,finishLogin,requestURL,checkinFailure};
