import assert from "node:assert/strict";
import test from "node:test";
import { createProvider } from "../lib/provider.mjs";
import { readAccount } from "../lib/accounts.mjs";

const start = Date.parse("2026-12-02T00:00:00Z"), sid = "11111111-2222-4333-8444-555555555555";
const state = "synthetic-oauth-flow-12345678901234567890";
const token = expiry => `${Buffer.from('{"alg":"HS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp:expiry,sid,sub:"41" })).toString("base64url")}.synthetic`;
const rt = value => `${sid}.${value.repeat(64)}`;
const user = { id:41,quota:500000,used_quota:0 };
const bundle = expiry => ({ access_token:token(expiry),access_expires_at:expiry,token_type:"Bearer",user,session:{sid,expires_at:start/1000+86400} });
const cookie = value => `new_api_refresh=${rt(value)}; Path=/api/user/auth; HttpOnly; SameSite=Strict; Max-Age=86400`;
const json = (data,headers) => Response.json({success:true,data},{headers});

async function fixture(provider,{ callback,loginBundle,beforeCallback,selfDelayMs=0,loginCookie=cookie("a") }={}) {
  let auth,time=start,closed=0,renewed=false;
  const requests=[],browserURLs=[];
  const hooks=await createProvider({client:{auth:{set:async({body})=>{auth=body;}}}}, {}, {
    now:()=>time,
    async startOAuthBrowser(url,options){
      browserURLs.push(url);
      assert.equal(options.provider,provider);
      assert.equal(options.state,state);
      assert.equal(new URL(url).searchParams.get("state"),state);
      assert.ok(!url.includes("sk-synthetic-model"));
      return { callback:Promise.resolve(callback??`https://anyrouter.top/oauth/${provider}?code=synthetic-code&state=${state}`),close:async()=>{closed++;} };
    },
    async fetchImpl(url,init){
      const u=new URL(url);assert.equal(u.origin,"https://anyrouter.top");assert.equal(init.redirect,"manual");requests.push([init.method,u.pathname]);
      if(u.pathname==="/api/status")return json({github_oauth:true,linuxdo_oauth:true,github_client_id:"synthetic-github-client",linuxdo_client_id:"synthetic-linuxdo-client"});
      if(u.pathname==="/api/oauth/state"){assert.deepEqual(JSON.parse(init.body),{provider,intent:"login"});return json({flow_token:state,expires_at:start/1000+600});}
      if(u.pathname===`/api/oauth/${provider}`){assert.equal(init.method,"GET");assert.equal(u.searchParams.get("code"),"synthetic-code");assert.equal(u.searchParams.get("state"),state);return json(loginBundle??bundle(start/1000+900),{"set-cookie":loginCookie});}
      if(u.pathname==="/api/user/auth/refresh"){
        assert.equal(init.method,"POST");assert.equal(init.headers.get("authorization"),null);assert.equal(init.headers.get("cookie"),`new_api_refresh=${rt("a")}`);
        renewed=true;return json(bundle(time/1000+900),{"set-cookie":cookie("b")});
      }
      assert.equal(u.pathname,"/api/user/self");assert.equal(init.headers.get("cookie"),null);assert.equal(init.headers.get("authorization"),`Bearer ${token(renewed?time/1000+900:start/1000+900)}`);time+=selfDelayMs;return json(user);
    },
  });
  const flow=await hooks.auth.methods[provider === "github" ? 2 : 1].authorize({modelKey:"sk-synthetic-model"});
  beforeCallback?.(()=>{time+=601000;});
  const result=await flow.callback();if(result.type==="success")auth={...result,type:"oauth"};
  return { result,requests,browserURLs,closed:()=>closed,advance:()=>{time+=900000;},getAuth:()=>auth,usage:()=>hooks.auth.usage(async()=>auth) };
}

for(const provider of ["github","linuxdo"])test(`${provider} gets an owned RT and uses it for subsequent expiry without replacing the model Key`,async()=>{
  const h=await fixture(provider);
  assert.equal(h.result.type,"success",h.result.error);
  const a=readAccount(h.getAuth());assert.equal(a.mode,provider);assert.equal(a.loginRefresh.value,rt("a"));assert.equal(h.result.access,"sk-synthetic-model");
  assert.deepEqual(h.requests.slice(0,4),[["GET","/api/status"],["POST","/api/oauth/state"],["GET",`/api/oauth/${provider}`],["GET","/api/user/self"]]);
  assert.equal(h.closed(),1);
  h.advance();assert.equal((await h.usage()).balance,"$1.00");assert.equal(readAccount(h.getAuth()).loginRefresh.value,rt("b"));assert.equal(h.getAuth().access,"sk-synthetic-model");
});

test("callback ownership failures do not exchange or store credentials",async()=>{
  for(const callback of ["https://evil.example/oauth/linuxdo?code=synthetic-code&state="+state,`https://anyrouter.top/oauth/linuxdo?code=synthetic-code&state=other`, `https://anyrouter.top/oauth/linuxdo?code=synthetic-code&code=other&state=${state}`]){
    const h=await fixture("linuxdo",{callback});assert.equal(h.result.type,"failed");assert.equal(h.requests.some(r=>r[1]==="/api/oauth/linuxdo"),false);assert.equal(h.closed(),1);
  }
});

test("verification or incomplete auth bundle is not turned into a renewable login",async()=>{
  for(const loginBundle of [{flow_token:"synthetic-verify",require_verification:true}, {...bundle(start/1000+900),session:{sid:"different",expires_at:start/1000+86400}}, {...bundle(start/1000+900),access_expires_at:start/1000+899}]){
    const h=await fixture("github",{loginBundle});assert.equal(h.result.type,"failed");assert.equal(h.requests.at(-1)[1],"/api/oauth/github");assert.equal(h.closed(),1);assert.doesNotMatch(h.result.error,/synthetic-verify/);
  }
});

test("five login methods are exposed without a password control switch",async()=>{
  const hooks=await createProvider({}, {}, {fetchImpl:()=>assert.fail("no network")});
  assert.deepEqual(hooks.auth.methods.map(m=>m.label),["AnyRouter 账号密码","LinuxDO 登录","GitHub 登录","PAT 连接","AnyRouter 模型 API Key（仅推理）"]);
});

for (const provider of ["github", "linuxdo"]) test(`${provider} RT must still be usable after self verification`, async () => {
  const h = await fixture(provider, { selfDelayMs: 1000, loginCookie: cookie("a").replace("Max-Age=86400", "Max-Age=1") });
  assert.equal(h.result.type, "failed");
  assert.equal(h.getAuth(), undefined);
  assert.equal(h.closed(), 1);
  assert.match(h.result.error, /续期|过期/);
});

test("an expired authorization flow is not exchanged",async()=>{
  const h=await fixture("github",{beforeCallback:advance=>advance()});assert.equal(h.result.type,"failed");assert.equal(h.requests.some(r=>r[1]==="/api/oauth/github"),false);assert.equal(h.closed(),1);
});
