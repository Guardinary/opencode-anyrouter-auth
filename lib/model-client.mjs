import { PLACEHOLDER_KEY, SITES, accountCapabilities, readAccount } from "./accounts.mjs";
import { MODEL_HINT_HEADER, inferenceHeaders } from "./headers.mjs";
import { protocolOfURL } from "./protocols.mjs";
import { prepareRequest, prepareAnthropicRequest, prepareCodexRequest, prepareGeminiRequest } from "./request.mjs";
import { loadTextFilter } from "./content-filter.mjs";
import { explainResponse, verifyTokenCountResponse } from "./response.mjs";
import { SessionRepairError } from "./session-repair.mjs";
import { throwIfAborted, trustedURL } from "./safety.mjs";
import { relayRequest } from "./inference-relay.mjs";

const MODEL_BASE = `${SITES.top}/v1`;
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
  const suffix = original.pathname.match(/\/(?:responses(?:\/compact)?|chat\/completions|messages)\/?$/)?.[0];
  return suffix ? trustedURL(root + suffix + original.search,{model:true}).href : original.href;
}

export function createModelClient({ fetchImpl, now = Date.now, getConfig = () => ({}), option = () => undefined, retryAfterSeconds, readRelays } = {}) {
  const enabled = key => option(key) !== false;
  return async function loader(getAuth,provider={}) {
    const initial=readAccount(await getAuth(),provider,now());if(!initial)return{};
    const sameInference = a => a && a.mode===initial.mode && a.hasModelKey===initial.hasModelKey &&
      a.key===initial.key && a.userId===initial.userId && a.apiBase===initial.apiBase &&
      a.browserAccessToken===initial.browserAccessToken && a.loginGeneration===initial.loginGeneration;
    let filterPromise;
    return {apiKey:initial.hasModelKey?initial.key:PLACEHOLDER_KEY,async fetch(request,init={}) {
      const signal=init.signal??(request instanceof Request?request.signal:undefined);
      throwIfAborted(signal);
      let account;try{account=readAccount(await getAuth(),provider,now());}catch{return localError("anyrouter_invalid_account","账号记录无效，请重新登录",400);}
      if(!account)return localError("anyrouter_missing_account","AnyRouter 账号已移除",401);
      if(!accountCapabilities(account).inference)return localError("anyrouter_missing_api_key","该账号没有模型 API Key，不能测试模型或对话。请在「PAT 连接」中填写已有的完整模型 Key；PAT 不能代替模型 Key。",400);
      if(!sameInference(account))return localError("anyrouter_account_changed","请求期间账号或模型 Key 已变化，请重新发起",409);
      const incoming=new Headers(request instanceof Request?request.headers:undefined);new Headers(init.headers).forEach((v,k)=>incoming.set(k,v));
      let original, url;
      try {
        original = request instanceof Request ? request.url : String(request);
        url = requestURL(original,init,incoming,account,provider,getConfig());
      } catch {return localError("anyrouter_untrusted_destination","已阻止向非受信任地址或未知接口发送模型 Key",400);}
      const protocol=protocolOfURL(url);
      const compat=protocol==="anthropic"?enabled("claude-code-compat")
        :protocol==="gemini"?enabled("send-antigravity-headers")
        :protocol==="responses"?enabled("send-codex-headers"):false;
      const nativeCc = protocol === "gemini" && /cc-format:(?:generateContent|streamGenerateContent|countTokens)$/i.test(new URL(url).pathname);
      const headers=inferenceHeaders(account,incoming,protocol,compat && !nativeCc);
      let target=request instanceof Request?new Request(url,request):url;
      let prepared={...init,headers,redirect:"manual",signal};
      try {
        if(protocol==="responses") {
          if(compat)prepared=await prepareCodexRequest(target,prepared);
          const filter=enabled("text-filter")?await (filterPromise??=loadTextFilter()):null;
          prepared=await prepareRequest(target,prepared,{portableResponses:enabled("portable-responses"),textFilter:filter,sessionRepair:option("codex-session-repair")===true});
        } else if(protocol==="anthropic"&&compat)prepared=await prepareAnthropicRequest(target,prepared);
        else if(protocol==="gemini")prepared=await prepareGeminiRequest(target,prepared);
      }catch(error){throwIfAborted(signal);if(error instanceof SessionRepairError)return localError(error.code,error.message,400);return localError("anyrouter_request_config","请求兼容或本地词表配置无效，未发送请求",400);}
      if(prepared.url){url=prepared.url;target=target instanceof Request?new Request(url,target):url;prepared={...prepared};delete prepared.url;}
      try{trustedURL(url,{model:true});}catch{return localError("anyrouter_untrusted_destination","已阻止非受信任的请求目标",400);}
      throwIfAborted(signal);
      let relay;
      if (option("inference-relay") === true) {
        try { relay = await relayRequest(original, target, prepared, account, protocol, readRelays); }
        catch {
          throwIfAborted(signal);
          return localError("anyrouter_relay_config","请检查推理代理配置、专用 Key 和查询参数，未发送请求",400);
        }
        if (relay) {
          target = relay.target;
          prepared = relay.init;
        }
      }
      throwIfAborted(signal);
      const latest = await getAuth();
      throwIfAborted(signal);
      if (!sameInference(readAccount(latest,provider,now()))) return localError("anyrouter_account_changed","准备期间账号已变化，未发送",409);
      if (relay && option("inference-relay") !== true) return localError("anyrouter_relay_config","推理代理已关闭，未发送请求",400);
      let response=await fetchImpl(target,{...prepared,redirect:"manual"});
      if (relay) {
        // Relay credentials are independent of the official account.
        const headers = new Headers(response.headers);
        headers.set("x-magpie-sign-in", "kept");
        response = new Response(response.body, {
          status: response.status, statusText: response.statusText, headers,
        });
      }
      if(response.status>=300&&response.status<400){void response.body?.cancel().catch(()=>{});return localError("anyrouter_upstream_redirect","模型接口返回重定向，已阻止转发凭据",502);}
      if (protocol === "gemini" && new URL(url).pathname.endsWith(":countTokens")) return verifyTokenCountResponse(response, { signal });
      if (!enabled("request-diagnostics")) return response;
      return explainResponse(response, {
        retryAfterSeconds: getConfig().retryAfterSeconds ?? retryAfterSeconds, signal, protocol,
        account: relay ? { ...account, relayKey: relay.key } : account,
      });
    }};
  };
}

function localError(code,message,status){return Response.json({error:{type:"invalid_request_error",code,message}},{status,headers:{"x-magpie-sign-in":"kept"}});}

export { requestURL };
