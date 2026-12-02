# AnyRouter「原有会话交接」拆除审计（handoff-removal-audit）

- 审计日期：2026-12-02
- 审计对象：`D:\Repo\opencode-anyrouter-auth`（HEAD `6fcffd6`）
- 审计性质：**只读**。除本文件外未修改任何源码、测试或文档；`git diff --stat` 对已跟踪文件为空。
- 前提：产品决定删除「原有会话交接」——即在登录时复制已有浏览器 `cURL`/`Bearer`（或旧 `{cookie,userId}`）的短期、不可续期导入方式（`loginFlow=handoff`，`method:"code"` 手工粘贴）。本文只回答：删除后哪些代码变为不可达、精确删除清单、必须保留的迁移解析、测试/文档影响与风险。
- 名称澄清：`lib/session-repair.mjs` 是 Codex 对话会话（conversation）修复，与本文的「本站登录会话 / handoff」无关，不受影响；账号模型里的 `mode:"session"` 指旧登录方式保存的账号，不等于 `sessionState`/`session-repair`。

---

## 1. 判定口径

| 分类 | 含义 |
| --- | --- |
| **SAFE_DELETE** | 在本次删除（含下述 guard）后运行时不可达，且无迁移价值；删除不改变任何可观察行为。 |
| **KEEP_DATA_MIGRATION** | 运行时不再新建/不再使用，但旧持久化记录仍要能解析、反序列化、做 CAS 或返回迁移提示，删除会让旧账号无法读取或误报。 |
| **KEEP_STILL_REACHABLE** | 被 OAuth 独立登录、WAF 边缘 Cookie、PAT/模型 Key、现代 Bearer 只读守卫等现行路径使用，必须保留。 |
| **AMBIGUOUS** | 结构性共享或仅测试/维护者使用，不能仅凭「handoff 删除」判定；需 Lead 决策或加 guard 后才能降级为 SAFE_DELETE。 |

> 关键区分：**旧记录解析 ≠ parseSessionHandoff**。旧账号记录（宿主 `refresh`/`metadata` 里的 `session`/`cookie`/`sessionState`/`browserAccessToken`/`password`）由 `lib/accounts.mjs` 的 `readAccount`/`legacyValue`/`sessionState` 解析；`parseSessionHandoff` 只解析**用户当下粘贴的一段 cURL/JSON 文本**。因此删除 handoff 不会让任何已保存记录无法读取。

---

## 2. 证据来源与调用链

- 源码逐行阅读：`lib/site-client.mjs`、`lib/provider.mjs`、`lib/cookies.mjs`、`lib/accounts.mjs`、`lib/account-operations.mjs`、`lib/usage.mjs`、`lib/external-calls.mjs`、`lib/headers.mjs`、`lib/safety.mjs`、`lib/oauth-browser.mjs`。
- 交叉检索（`lib/ test/ scripts/ dist/ .github/`，排除 `node_modules`）确认以下符号的唯一/全部引用点；无动态 `import()`、无 `dist/` 产物、无 `scripts/` 引用。
- 基线（本次运行）：`node scripts/test.mjs` → **609 tests / 606 pass / 0 fail / 3 skipped**，exit 0。基线说明：当前 handoff 相关测试全部通过，删除会按第 8 节触碰它们，属预期。
- 包出口（`package.json` `exports` 仅 `"."`、`"./server"`）：`lib/*.mjs` 不是可外部导入的公共子路径，因此 `parseSessionHandoff`/`importSession`/`mergeCookies` 无外部消费者风险。

### 2.1 核心调用链（handoff 入口）

```
host auth method[0]=siteMethod("session")
  → authorize(inputs)
      ├─ inputs.loginFlow ∈ {github,linuxdo} ──► authorizeOAuth()  (OAuth，保留)
      └─ 否则自动进入 !automatic 分支（仅 handoff）
            → flow.callback(value)
                → parseSessionHandoff(value)        [site-client.mjs:138-190]
                → account = {…handoff}
                → op = site.openSession(account) → op.profile()
                → self() → request("/api/user/self")
```

第二条生产内调用点：

```
createSiteClient(...).importSession(a, value)     [site-client.mjs:539-543]
  → parseSessionHandoff(value) → run(profile)
```

除上述两处（以及测试），`parseSessionHandoff` 无其它调用者。`importSession` 除测试 `test/site-client.test.mjs:235,258` 外无调用者。`hasSession` 仅被 `parseSessionHandoff`（`site-client.mjs:188`）调用。

---

## 3. 分类总表

### 3.1 lib/site-client.mjs

| ID | 符号 / 位置 | 调用链证据 | 分类 |
| --- | --- | --- | --- |
| SC1 | `parseSessionHandoff` `lib/site-client.mjs:138-190`（`export`） | 调用者仅 `provider.mjs:199`（`!automatic` 回调）与 `site-client.mjs:540`（`importSession`）；无其它生产/脚本引用 | **SAFE_DELETE** |
| SC1a | 内联 cURL 解析块 `:147-171`（仓库无独立 `parseCurl`，即此块） | 仅被 SC1 使用 | **SAFE_DELETE** |
| SC1b | Cookie / 旧 `{cookie,userId}` 分支 `:186-189` | 仅被 SC1 使用；旧记录解析走 `accounts.readAccount`，不经此 | **SAFE_DELETE** |
| SC2 | `importSession` `:539-543` | 生产无调用；仅 `test/site-client.test.mjs:235,258` | **SAFE_DELETE** |
| SC3 | `hasSession` 导入 `:6` 与调用 `:188`；定义 `cookies.mjs:79-86` | 调用者仅 `:188`（SC1 内）；无测试直接引用 | **SAFE_DELETE** |
| SC4 | `safeSiteHeaders` `:131-137` | 仍被 `:330`（把 `account.siteHeaders` 应用到站点请求）使用 | **KEEP_STILL_REACHABLE** |
| SC5 | `SITE_HEADER_NAMES` `:48` | 被 `safeSiteHeaders:135` 与 SC1:163 使用；SC1 删除后仍由 SC4 使用 | **KEEP_STILL_REACHABLE** |
| SC6 | `siteHeaders` 字段应用 `:297,330` | 旧记录自定义站点头仍应用；`accounts.mjs:87` 读取 | **KEEP_DATA_MIGRATION**（字段）/ **KEEP_STILL_REACHABLE**（应用） |
| SC7 | `beginOAuth`/`completeOAuth` `:429-459` | OAuth：`provider.mjs:147-168`；`test/oauth-login.test.mjs` | **KEEP_STILL_REACHABLE** |
| SC8 | `snapshot`/`serializeSession`（含 `edgeState`）`:296,443-445` | OAuth 临时 `edgeState`；`account-operations.mjs:102` `persist` | **KEEP_STILL_REACHABLE** |
| SC9 | `requestRaw` 现代 Bearer 只读守卫 `:306-320` | OAuth/PAT `browserAccessToken` 运行时；WAF 挑战与有界日志 | **KEEP_STILL_REACHABLE** |
| SC10 | `refreshLoginSession` WAF 边缘 bootstrap `:238-282` | `account-operations.mjs:84` 续期 | **KEEP_STILL_REACHABLE** |
| SC11 | `EDGE_COOKIE_NAMES` 与 `applySetCookies` 边缘过滤 `:47,257,342,444` | WAF/edge 运行时 | **KEEP_STILL_REACHABLE** |
| SC12 | 迁移提示文案 `self():388-389`、`requestRaw():309` | 旧无 Bearer 记录（legacy-session / 旧 opaque）本地提示 | **KEEP_DATA_MIGRATION**（文案，建议改「重新登录」） |
| SC13 | `mergeCookies` 再导出 `:6,9`；定义 `cookies.mjs:114-118` | 生产无调用；仅 `test/site-client.test.mjs:5,269`；`exports` 无子路径故无外部消费者 | **AMBIGUOUS**（可降为 SAFE_DELETE） |

### 3.2 lib/provider.mjs

| ID | 符号 / 位置 | 调用链证据 | 分类 |
| --- | --- | --- | --- |
| PD1 | `import { …, parseSessionHandoff }` `:6` | 唯一使用在 `:199` | **SAFE_DELETE** |
| PD2 | `prompts()` 的 handoff 选项 `:27-28`（`{label:"复制已有浏览器会话…",value:"handoff"}`） | `prompts("session")`；`test/provider.test.mjs:65-66` | **SAFE_DELETE** |
| PD3 | `accountFromInputs` 允许 `"handoff"` `:46` | 校验 `loginFlow`；`test/oauth-login.test.mjs:67-70`（`"unknown"` 仍应失败） | **SAFE_DELETE**（收窄为 `github`/`linuxdo`） |
| PD4 | `!automatic` 的 `parseSessionHandoff` 块 `:198-202` | 仅 handoff；`test/provider.test.mjs:179-217` | **SAFE_DELETE** |
| PD5 | 非自动分支 `method:"code"` / `${SITE}/sign-in` / handoff 说明文案 `:190-191` | 选项删除后仅能经畸形输入 `authorize({})` 触达（`test/provider.test.mjs:94-99` 依赖它） | **AMBIGUOUS**（加 guard 后 SAFE_DELETE） |
| PD6 | `authorizeOAuth` `:139-180` | github/linuxdo；`test/oauth-login.test.mjs` | **KEEP_STILL_REACHABLE** |
| PD7 | `siteMethod("session")` / `methods[0]` `:219` | 收窄后仅 OAuth 入口 | **KEEP_STILL_REACHABLE** |
| PD8 | checkin 迁移文案 `:305`“旧版 Cookie／密码签到在 rc.52 不可用…” | 无 `browserAccessToken` 的旧记录 | **KEEP_DATA_MIGRATION**（文案） |
| PD9 | `finishLogin` `:69-87` | OAuth 独立登录 / 密码登录 / PAT 共用 | **KEEP_STILL_REACHABLE** |
| PD10 | `usagePat` 绑定 `:41-42,52-53,64` | 现行 PAT 绑定 | **KEEP_STILL_REACHABLE** |

### 3.3 lib/cookies.mjs

| ID | 符号 / 位置 | 拆除 handoff 后是否仍被使用 | 分类 |
| --- | --- | --- | --- |
| CK1 | `importCookieHeader` `:22-38` | 是：`site-client.mjs:293`（`browserToken ? importCookieHeader("")` 造空 jar）、`restoreSession:70` 回退、`mergeCookies:115` | **KEEP_STILL_REACHABLE** |
| CK2 | `restoreSession` `:40-71` | 是：`site-client.mjs:293`（非 browserToken 路径，即 OAuth 起始/旧记录）、`accounts.mjs:97,142`（`sessionState` 解析/保存） | **KEEP_STILL_REACHABLE** + **KEEP_DATA_MIGRATION**（旧 `sessionState`） |
| CK3 | `cookieHeader` `:73-77` | 是：`accounts.mjs:97`、`site-client.mjs:297,332,347`（边缘 cookie → 请求头） | **KEEP_STILL_REACHABLE** |
| CK4 | `hasSession` `:79-86` | 否：唯一调用 `site-client.mjs:188`（SC1 内） | **SAFE_DELETE** |
| CK5 | `applySetCookies` `:88-101` | 是：`site-client.mjs:342,351`（响应 Set-Cookie / WAF 解），`mergeCookies:116` | **KEEP_STILL_REACHABLE** |
| CK6 | `serializeSession` `:103-110` | 是：`site-client.mjs:296`（`snapshot` OAuth `edgeState`）、`accounts.mjs:142` | **KEEP_STILL_REACHABLE** + **KEEP_DATA_MIGRATION** |
| CK7 | `mergeCookies` `:114-118` | 仅测试 | **AMBIGUOUS** |

> 结论：拆除 handoff 后，`cookies.mjs` **只有 `hasSession` 变成死代码**；`restoreSession`/`importCookieHeader`/`cookieHeader`/`serializeSession`/`applySetCookies` 全部由 OAuth `edgeState`、WAF 边缘 cookie、旧 `sessionState` 记录解析/持久化继续使用，不能删。

### 3.4 lib/accounts.mjs

| ID | 符号 / 位置 | 理由 | 分类 |
| --- | --- | --- | --- |
| AC1 | `MODES` 含 `"session"`/`"legacy-session"` `:9` | 旧 handoff 账号保存为 `mode:"session"`；旧 Cookie 账号为 `legacy-session`。删除会令 `savedState`/`readAccount` 对旧记录直接抛「无法识别」 | **KEEP_DATA_MIGRATION（关键）** |
| AC2 | `CHECKIN_MODES` 含 `"session"`/`"legacy-session"` `:10` | 旧记录能力判定；`test/accounts.test.mjs:123` 遍历 | **KEEP_DATA_MIGRATION** |
| AC3 | `validStoredBearer` 的 `"session"` 分支 `:12-14` | `readAccount:72` 校验旧 `session` 账号的 `browserAccessToken`；`validBrowserAccessToken` 仅结构校验、不查过期，故过期旧 Bearer 仍可读（不抛） | **KEEP_DATA_MIGRATION（关键）** |
| AC4 | mode 推断 `saved.mode ?? … : "legacy-session"` `:61` | 旧扁平 `metadata` 的 `session`/`cookie`/`sessionState` 记录唯一读取入口 | **KEEP_DATA_MIGRATION** |
| AC5 | `session`/`sessionState` 读取 `:59,84-85,94-98` | 旧记录读取；OAuth `edgeState` 也经此 | **KEEP_DATA_MIGRATION / KEEP_STILL_REACHABLE** |
| AC6 | `saveAccount` 非 Bearer 的 `sessionState` 持久化 `:142` | 非 api-key 且非 `browserAccessToken` 的旧记录再保存路径 | **KEEP_DATA_MIGRATION** |
| AC7 | `saveAccount` 旧别名字段清理 `:144,151,154` | 去重旧 `session/cookie/sessionState/accessToken/password` | **KEEP_DATA_MIGRATION** |
| AC8 | `credentialSnapshot` 旧字段列表 `:173` | 旧字段的 CAS 指纹 | **KEEP_DATA_MIGRATION** |
| AC9 | `usageAccount` `:105-109` | provider `usage`/`calls`、`account-operations` | **KEEP_STILL_REACHABLE** |
| AC10 | `accountCapabilities` `:111-120` | 现行能力判定 | **KEEP_STILL_REACHABLE** |
| AC11 | `password` 读/存 `:89,145` | 仅解析/持久化；无运行期重登消费（见 §5） | **KEEP_DATA_MIGRATION**（解析） |

> 重点：**不能因为删除 handoff 就把 `"session"` 从 `MODES`/`validStoredBearer` 里删掉**。旧 handoff 生成的账号正是 `mode:"session"` + `browserAccessToken`；删掉这两个分支会让这些旧记录在 `readAccount` 阶段抛错、连「重新登录」提示都看不到。

### 3.5 其它模块

| ID | 符号 / 位置 | 结论 | 分类 |
| --- | --- | --- | --- |
| HD1 | `browserHeaders` `lib/headers.mjs:21-23` | 所有站点请求（OAuth/WAF/PAT/日志）都用 | **KEEP_STILL_REACHABLE** |
| HD2 | `siteHeaders` 应用 `site-client.mjs:330` + `accounts.mjs:87` | 旧自定义站点头 | **KEEP_DATA_MIGRATION** |
| US1 | usage 迁移文案 `lib/usage.mjs:81,115` | 旧记录 | **KEEP_DATA_MIGRATION**（文案） |
| OB1 | `parseOAuthCallback`/`startOAuthBrowser` `lib/oauth-browser.mjs` | OAuth 回调解析，独立 | **KEEP_STILL_REACHABLE** |
| SR1 | `lib/session-repair.mjs` | Codex 对话会话修复，非本站登录 | **无关，不受影响** |
| CF1 | `site-client.mjs` `requestRaw` 只读守卫 / `self()` 现代 Bearer 分支 `:384-394` | OAuth/PAT 现行运行时 | **KEEP_STILL_REACHABLE** |

---

## 4. SAFE_DELETE 精确清单（含删除步骤）

> 执行顺序建议：先加 §4.1 的 guard，再删功能块，再删测试，最后改文档；每步后跑 `node scripts/test.mjs`。

### 4.1 需先加的 guard（把 PD5/PD4 变为确定不可达）

在 `lib/provider.mjs` `siteMethod()` 的 `authorize` 内、`:186` 的 OAuth 提前返回之后补一条：

```js
if (mode === "session") return failed(new Error("请选择 GitHub 或 LinuxDO 独立登录。"));
```

理由：删除 handoff 选项后，`session` 方法只应走 OAuth；否则 `authorize({})`（无 `loginFlow`）会落入 `method:"code"` + `sign-in` 的 handoff 残支。加此 guard 后，PD5/PD4 才成为确定性死代码。

### 4.2 代码删除项

| # | 文件:行 | 删除内容 | 同步处理 |
| --- | --- | --- | --- |
| D1 | `lib/site-client.mjs:138-190` | 整个 `export function parseSessionHandoff(...)` | 见 D5 导入清理 |
| D2 | `lib/site-client.mjs:539-543` | `importSession` 属性 | — |
| D3 | `lib/cookies.mjs:79-86` | `hasSession` 函数 | D5 从 site-client 导入移除 |
| D4 | `lib/provider.mjs:6` | `parseSessionHandoff` 导入 | — |
| D5 | `lib/site-client.mjs:6` | 从 `cookies.mjs` 导入中移除 `hasSession`（`serializeSession`/`importCookieHeader` 仍被使用，保留） | — |
| D6 | `lib/provider.mjs:27-28` | `loginFlow` select 的 `handoff` 选项（保留 `github`/`linuxdo`；文案可改为「如何登录 AnyRouter？」） | 改测试 PD2 |
| D7 | `lib/provider.mjs:46` | 允许列表收窄为 `["github","linuxdo"]` | — |
| D8 | `lib/provider.mjs:198-202` | `if (!automatic) { const handoff = parseSessionHandoff(value); … }` 整块 | 依赖 D4、§4.1 guard |
| D9 | `lib/provider.mjs:190-191` | 非自动臂 `method:"code"` / `${SITE}/sign-in` / handoff 说明字符串；在 §4.1 guard 后可将三目简化为 `url:""`、`method:"auto"`（仅 access-token/password 走此） | 改测试 PD5 |

**可选（低风险）**：`mergeCookies`（`lib/cookies.mjs:114-118`、`site-client.mjs:6,9` 再导出）无生产调用，`package.json exports` 不导出子路径。若确认无外部集成，可一并删除并删 `test/site-client.test.mjs:5,263-270`；否则保留（AMBIGUOUS）。

### 4.3 删除后不得顺带删除的「看似 handoff」符号（防止误删）

- `safeSiteHeaders` / `SITE_HEADER_NAMES`（`site-client.mjs:131-137,48`）——`:330` 仍在用。
- `serializeSession`/`importCookieHeader`/`restoreSession`/`cookieHeader`/`applySetCookies`——OAuth/WAF/旧记录仍在用（§3.3）。
- `startOAuthBrowser`/`beginOAuth`/`completeOAuth`/`EDGE_COOKIE_NAMES`/`solveWafChallenge`——OAuth/WAF 现行。
- `MODES`/`validStoredBearer` 的 `"session"`——旧记录解析必需（§3.4）。
- `requestRaw` 的只读守卫、`self()` 现代 Bearer 分支——OAuth/PAT 现行。

---

## 5. KEEP_DATA_MIGRATION：删除后必须保留的最小迁移行为

1. **旧 handoff 记录（`mode:"session"` + `browserAccessToken`）仍可解析**
   - `readAccount` 不得抛错：需保留 `MODES` 的 `"session"`、`validStoredBearer` 的 `"session"` 分支。`validBrowserAccessToken` 仅结构校验，过期 JWT 也能读出。
   - 运行期：`browserAccessToken` 已过期且无 `loginRefresh` → `openSession` 的 `requireFreshBearer`（`site-client.mjs:290-292`）会在联网前抛 `reauthorize`（`BROWSER_BEARER_EXPIRED`），`self`/`usage`/`checkin` 均返回该提示，**不联网伪造、不自动转换**。能力判定上 `usage` 仍为 true（`validBrowserAccessToken` 仅结构校验），`checkin` 仅在旧 JWT 带 `exp` 时也为 true（`browserBearerExpiryMs` 非 `undefined`），但两者都会因 `requireFreshBearer` 在请求前失败；若旧 Bearer 是不带 `exp` 的 opaque 串则 `checkin` 为 false。
2. **旧 Cookie 记录（`mode:"session"`/`"legacy-session"` + `session`/`sessionState`/`cookie`）仍可解析**
   - `readAccount:59,61,84-85,94-98` 继续读；`self()` 无 `browserToken` 时抛 `reauthorize`「本站（rc.52）仅接受浏览器登录 Bearer 或 PAT；旧 Cookie／密码账号请重新用浏览器登录」——迁移提示，不联网。
3. **旧 `password` 记录仍可解析，但不再用于重登**
   - `readAccount:89`/`saveAccount:145` 保留 `password` 解析/清理；`provider/auth.checkin` 已无「保存密码重登」恢复（`:315-327` 注释即此），旧密码账号统一返回 `ineligible` 迁移文案（`:305`），不联网。新密码登录 `checkinEnabled=false`，不会写回密码。
4. **旧 opaque 系统令牌（`mode:"access-token"`，非 `nap_`）仍可解析**
   - `readAccount:60,85` 读出；`self()`/`requestRaw` 本地 `reauthorize`「站点已停用旧版系统令牌，请改用 nap_ PAT 或浏览器登录」，不联网。
5. **迁移提示文案统一指向新入口**
   - 删除 handoff 后，把「重新导入 /api/user/self 的 JWT / 从浏览器复制 self 请求」类提示改为「通过 GitHub/LinuxDO 独立登录或 PAT 重新连接」。涉及：`safety.mjs:13` `BROWSER_BEARER_EXPIRED`、`site-client.mjs:309,388-389`、`provider.mjs:305`。
6. **不迁移用户已有凭据、不自动改写/删除旧字段**
   - 保留 `saveAccount:144,151,154` 的旧别名清理语义与 `credentialSnapshot:173` 的旧字段指纹，避免旧记录在保存时丢失或 CAS 误判。

> 说明：`parseSessionHandoff` 的「旧 `{cookie,userId}` 仍会被解析」承诺（`README.md:86` 旧描述）属于**粘贴输入**，不属于已保存记录解析；删除它不影响旧记录读取。若产品希望保留「一次性粘贴旧 Bearer 以迁移」的入口，则应保留 SC1 的 **Bearer-only 分支**、仅删 cookie 分支与手工交接 UI——这与当前「删除整个 handoff」任务假设不同，需 Lead 明确（见 §7）。

---

## 6. KEEP_STILL_REACHABLE（拆除 handoff 后仍在用，禁止删除）

- **OAuth 独立登录**：`lib/oauth-browser.mjs`（`startOAuthBrowser`/`parseOAuthCallback`）；`provider.mjs:139-180` `authorizeOAuth`；`site-client.mjs:429-459` `beginOAuth/completeOAuth`；`accounts.mjs:11` `OWNED_SESSION_MODES`。`test/oauth-login.test.mjs` 覆盖。
- **WAF 边缘 cookie / 临时 edgeState**：`site-client.mjs:47,238-282,342,443-445`；`cookies.mjs` 的 `serializeSession/restoreSession/importCookieHeader/cookieHeader/applySetCookies`；`solveWafChallenge`。
- **现代 Bearer 只读守卫**：`site-client.mjs:306-320`（仅 `/api/user/self`、有界日志、现代签到、PAT Key 导入）；`safety.mjs` `validBrowserAccessToken/browserBearerExpiryMs/isConsolePat`。
- **PAT / 模型 Key**：`provider.mjs:32-42,52-66`、`site-client.mjs:460-489` `importPatKey`、`headers.mjs` `inferenceHeaders`。
- **自定义站点头**：`safeSiteHeaders`/`SITE_HEADER_NAMES`/`siteHeaders` 应用。
- **续期**：`refreshLoginSession` + `account-operations.mjs:71-93`。
- **账号能力/持久化**：`usageAccount`、`accountCapabilities`、`readAccount`、`saveAccount`、`credentialSnapshot`、`patchAccountAuth`。

---

## 7. AMBIGUOUS（需 Lead 或加 guard 决策）

| ID | 项 | 为何不能直接判 SAFE_DELETE | 建议 |
| --- | --- | --- | --- |
| PD5 | `method:"code"` / `${SITE}/sign-in` / handoff 说明 `provider.mjs:190-191` | 与 `automatic` 三目共享；删除选项后仍可经 `authorize({})`（畸形输入）触达 | 先加 §4.1 guard 使其确定不可达，再删；同步改 `test/provider.test.mjs:94-99` |
| SC13 | `mergeCookies` `cookies.mjs:114-118` + 再导出 | 无生产调用、无外部子路径导入，但注释称「integrations 兼容助手」且有自己的测试 | 确认无外部使用后可 SAFE_DELETE（连带测试）；否则保留 |
| — | 「一次性粘贴旧 Bearer 迁移」入口 | 若产品想保留旧 Bearer 用户的一次性迁移，需保留 SC1 Bearer-only 分支 | 需 Lead 决策；默认按删除整个 handoff 处理（旧记录解析不受影响） |

---

## 8. 测试影响（删除后必须同步修改，否则门禁失败）

> 原则：改写测试以**证明新行为**（旧记录仍可读 + 迁移提示；OAuth/PAT 正常），**不得削弱断言或跳过测试**（`CONSTRAINTS.md`）。

| 测试文件 | 受影响位置 | 处理 |
| --- | --- | --- |
| `test/browser-bearer.test.mjs` | `:4` 导入 `parseSessionHandoff`；fixture `:10,52-57` 默认走 handoff（`authorize({})`+`callback(request)`）；用例 `:60,80,145,156,167,176,191,200,207,216` 依赖 handoff 登录铺底 | 重写 fixture：直接构造 `mode:"session"/"github"`+`browserAccessToken` 账号，或走 OAuth/password fixture 取得 Bearer；`parseSessionHandoff` 相关断言删除。`:129,238,245,260` 使用直接 `openSession`/`site.request`，可保留。 |
| `test/provider.test.mjs` | `:65-66` 期望选项 `["github","linuxdo","handoff"]`；`:88-99` 期望 `method:"code"`/`sign-in`；`:179-217` handoff 登录用例；`:213` cURL | 选项改 `["github","linuxdo"]`；删除 `method:"code"` 用例，改为「`session` 方法必须选 github/linuxdo，否则 failed」；删除/改写 handoff 登录用例（部分可转成 OAuth 或直接账号）。 |
| `test/site-client.test.mjs` | `:5-6` 导入 `mergeCookies`/`parseSessionHandoff`；`:214-238` handoff 解析 + `importSession`；`:254-261` `importSession` UID 校验；`:263-270` `mergeCookies`；`:370-392` Chrome `curl --url` handoff | 删除 handoff 解析/`importSession` 用例；若删 `mergeCookies` 则删其用例，否则保留；保留 `quotaNumber/solveWafChallenge/自定义头/站点头` 等无关用例。 |
| `test/oauth-login.test.mjs` | `:39-40`（github/linuxdo，正常）；`:67-70`（`loginFlow:"unknown"` 期望 failed） | 基本无需改；确认收窄校验后 `"unknown"` 仍 failed（应成立）。 |
| `test/accounts.test.mjs` | `:123` 遍历含 `legacy-session`；`:148` sessionState 往返 | 保留（旧记录解析回归）。建议新增：旧 `mode:"session"`+过期中段 Bearer 记录 `readAccount` 不抛、`self/usage/checkin` 返回迁移提示。 |
| `test/checkin.test.mjs` | `:41`「saved password」等旧记录迁移用例 | 保留（已是迁移提示断言，与 handoff 无关）。 |
| `test/host.integration.test.mjs` | 使用 `legacyPasswordLogin`（方法 3）与 PAT（方法 1），未使用 handoff | 基本不受影响；确认未断言 `methods[0].method==="code"`。 |

---

## 9. 文档影响

| 文件 | 需改位置 | 说明 |
| --- | --- | --- |
| `README.md` | `:45` 表格行「或复制已有短期会话」；`:82`「请使用下面的短期交接方式或 PAT」；`:84-94` 整个「复制已有浏览器会话（短期，不续期）」小节与 JSON 交接、旧 `{cookie,userId}` 描述；`:102`「通过成功的 `self` 请求交接」；`:219`「浏览器交接头单独用于站点操作」 | 删除/改写为「仅 GitHub/LinuxDO 独立登录或 PAT」；保留 `:49`「旧登入方式保存的账号…仍可读取」的迁移承诺并改措辞为「请重新登录或改用 PAT」。 |
| `DESIGN.md` | `:34` 短期会话 `method:code` 描述；`:36`「浏览器交接依旧不接管刷新 Cookie」；`:62`「浏览器交接的 JWT 过期时需更新会话」 | 改为 OAuth-only 描述；保留 `:50,52,56` 的 `sessionState`/降级说明。 |
| `SECURITY.md` | `:16`「浏览器交接不导入刷新 Cookie」；`:65`「会话交接只解析文本…」整段 | 删除 handoff 段；保留 `:33-35` 旧 Cookie 迁移与 `:67` 签到迁移说明。 |
| `docs/specs/runtime-contracts.md` | `:53`「a pasted browser handoff … cannot install it」；`:58` 默认方法「official browser handoff」；`:59`「browser handoff uses `method:code` and parses cURL/JSON」；`:62`「Login, read-only handoff…」 | 更新为「默认方法 = GitHub/LinuxDO 独立登录 + PAT + 模型 Key」；删除 `method:code`/cURL 解析契约。 |
| `CHANGELOG.md` | 顶部新增条目 | **新增**一条「移除原有会话交接（复制 cURL/Bearer）」；**不要改写** `:7,20,21,94,139` 历史记录。 |
| `docs/validation/legacy-compat-audit.md`、`docs/validation/optimization-plan.md` | 历史审计/计划 | 属**dated 证据**，不重写；本文件在相关结论（如旧审计 S5 将 `parseSessionHandoff` 判为 KEEP）上是**superseding**，以本文件为准。 |

---

## 10. 风险与缓解

| # | 风险 | 触发条件 | 缓解 |
| --- | --- | --- | --- |
| R1 | 旧 handoff 账号在 `readAccount` 阶段直接抛错、用户看不到迁移提示 | 误删 `MODES "session"` 或 `validStoredBearer "session"` 分支 | 保留 AC1/AC3；新增 `accounts.test` 回归：旧 `mode:"session"`+`browserAccessToken` 记录可读 |
| R2 | 删除 handoff 后用户无处粘贴旧 Bearer，体验断裂 | 未更新 UI 文案/README | 统一迁移提示指向 GitHub/LinuxDO/PAT；README 同步 |
| R3 | 测试被大改后弱化断言或跳过 | 赶进度删测试 | 只改写、不削弱；保留旧记录解析与迁移提示的新断言；`CONSTRAINTS.md` 质量门 |
| R4 | `method:"code"` 删除影响宿主契约/其他部署 | 未加 guard、未更新 runtime-contracts | 加 §4.1 guard，更新 spec 与 `CHANGELOG` |
| R5 | 把 `serializeSession/restoreSession/importCookieHeader/cookieHeader` 当「会话交接」误删，破坏 OAuth edgeState/WAF/旧 `sessionState` | 误读 `session` 语义 | 严格按 §3.3/§6 保留；由 WAF/OAuth 测试守护 |
| R6 | 删除 `parseSessionHandoff` 却遗漏其导入清理 → 未使用导入/运行报错 | 漏改 `site-client.mjs:6`、`provider.mjs:6` | D4/D5 明列；删除后 `check:package` + 测试验证 |

---

## 11. 验证与限制

- 本审计**只读**：`git status --short` 除新增本文件外为空；`git diff --stat` 对已跟踪文件为空。
- 基线证据（本次运行）：`node scripts/test.mjs` → **609 total / 606 pass / 0 fail / 3 opt-in skip**，exit 0。
- 删除实现后应由实现任务执行：`node scripts/test.mjs`、`node scripts/check-package.mjs`、`node scripts/pack-fixture.mjs`（`check:pack`），并按 §8 更新测试断言。
- 未做：live 站点请求、登录、签到、Key 读写；未运行 Bun 套件与 installed-Magpie 宿主 opt-in 门禁（应由实现/复核阶段执行）。
- 上游事实边界：rc.52 只接受 `Authorization` Bearer、旧 `sign_in`/Cookie 站点运行时不可用，依据 `docs/validation/optimization-plan.md:125,140` 与既有审计；若未来出现非 rc.52 后端，§5 旧后端兼容结论需重新评估。

---

## 12. 结论

1. **确定性 SAFE_DELETE**：`parseSessionHandoff`（含内联 cURL 解析与 cookie 分支，`site-client.mjs:138-190`）、`importSession`（`:539-543`）、`hasSession`（`cookies.mjs:79-86`）、`provider.mjs:6` 的导入、`prompts` 的 `handoff` 选项（`:27-28`）、`accountFromInputs` 的 `handoff` 允许项（`:46`）、`!automatic` parse 块（`:198-202`）；`method:"code"`/`sign-in`/handoff 说明（`:190-191`）在加 §4.1 guard 后归入 SAFE_DELETE。
2. **必须保留的迁移解析**：`accounts.mjs` 的 `MODES`/`validStoredBearer`（`"session"`/`"legacy-session"`）、`readAccount` 的 `session`/`sessionState`/`cookie`/`password`/`accessToken` 读取、`credentialSnapshot`/`saveAccount` 旧字段指纹与清理；`cookies.mjs` 的 `restoreSession`/`importCookieHeader`/`cookieHeader`/`serializeSession`/`applySetCookies` 在 OAuth edgeState、WAF 边缘 cookie、旧 `sessionState` 上仍可达。
3. **仍在用（不可删）**：OAuth 独立登录全链路、WAF 边缘 cookie、现代 Bearer 只读守卫、PAT/模型 Key、`browserHeaders`、`safeSiteHeaders`/`siteHeaders`。
4. **待决**：`method:"code"` 残支（加 guard 后删）、`mergeCookies`（确认无外部集成后可删）、是否保留「一次性粘贴旧 Bearer 迁移」入口。
5. 删除必须配合 §8 测试改写与 §9 文档更新；否则 `node scripts/test.mjs` / `check-package` 失败或契约与实现不一致。

— 审计结束 —

---

# 附录 A — Second-pass：删除 `session`/`legacy-session` 模式与 Cookie 持久化兼容

> 本附录基于**当前 HEAD `7d650cb`（"Remove obsolete browser-session handoff paths"）**，此时第一轮的 handoff 删除已落地（`parseSessionHandoff`/`importSession`/`hasSession` 已删）。本附录的 `file:line` 全部按该提交。**本附录 supersede 正文 §3.4（AC1–AC8）与 §5 中「`session`/`legacy-session` 记录要保留」的判定**：新的产品决策是彻底下线这两类模式及其 Cookie 持久化兼容。正文其余结论（OAuth/WAF/现代 Bearer 保留项）继续有效。

## A.1 决策前提与影响面

- 新决策：不再支持 `mode:"session"` 与 `mode:"legacy-session"` 账号，也不再持久化任何本站 Cookie `sessionState`；旧这类记录变为**不受支持**（提示用户重新登录/PAT），并在下次保存时剥除旧字段。
- 保留：OAuth（GitHub/LinuxDO）独立登录及其**临时、内存态** WAF/edge cookie 处理（`edgeState`）。这一步删除的是**持久化**的 cookie/session 兼容，而不是 OAuth 握手期的 edge cookie。
- 影响面：`accounts.mjs`（模式集合、读取/保存/能力）、`account-operations.mjs`（persist 的 sessionState 写回）、`site-client.mjs`（少量防御分支与 migration 文案）、`provider.mjs`（checkin 文案）、测试（大量 fixture 使用 `mode:"session"` 作通用站点账号）与文档。
- 破坏性提示：这是会**让现有旧会话账号失效**的破坏性变更，应配发布说明与明确 reconnection 提示（见 A.9 R-DESTRUCT）。

## A.2 删除边界（什么算本次「session/cookie 持久化兼容」）

在范围内：
1. `MODES`/`CHECKIN_MODES` 中的 `"session"`、`"legacy-session"`；
2. `validStoredBearer` 的 `"session"` 分支；
3. `readAccount` 由旧 `session`/`cookie`/`sessionState` 推断 `legacy-session`、以及把 `session`/`sessionState` 放入账号对象、`cookieHeader(restoreSession(...))` 计算 `account.session`；
4. `saveAccount` 对非 Bearer 账号写 `sessionState`；
5. `account-operations.persist` 对 `sessionState` 的比较与写回；
6. `patchAccountAuth` 对 `sessionState` 的允许；
7. 相关测试与文档迁移。

**不在本次范围（另立决策，见 A.8）**：`password` 模式及已保存密码、旧 opaque `accessToken`（`ACCESS_TOKEN_LEGACY_RETIRED`）、`headers`/`email`/`endpoint`/`apiEndpoint` 旧字段迁移、旧 `stat`/`sign_in`（后者已随 rc.52 移除）。这些属于「其它 old-paths」，不在「session/legacy-session + cookie 持久化」范围。

## A.3 可达性证据（调用链）

### A.3.1 旧的 session/legacy-session 读取链（本次要删）

```
provider.loader/usage/calls/checkin、catalog.models、account-operations.run
  → readAccount(auth)                          lib/accounts.mjs:52
      → savedState(auth)（schema2，校验 MODES）  :42-50
      → get(key)=legacyValue(auth,key)（旧扁平）:41,56
      → mode 推断 legacy-session（rawSession/sessionState）:59,61
      → account.session/sessionState 赋值        :84-85
      → if(sessionState) session = cookieHeader(restoreSession(...))  :94-98
  → saveAccount(account, previous)             :122
      → else if(mode!=="api-key") sessionState = serializeSession(restoreSession(account))  :142
```

写入持久化的另一条：

```
account-operations.persist(patch)              lib/account-operations.mjs:96-104
  → const snapshot = op.snapshot();            // site-client.mjs:462→242
  → save({ sessionState: snapshot, ...patch }) // 写回宿主 refresh
```

### A.3.2 必须保留的 OAuth edge-cookie 链（**内存态**，不受本删除影响）

```
site-client.beginOAuth(provider)               lib/site-client.mjs:375
  → request("/api/status",{anonymous:true})    :377  (Set-Cookie 进内存 jar，:288 applySetCookies)
  → snapshot() = serializeSession(jar)         :242  （仅在内存中构造）
  → edgeState.jar.cookies = filter(EDGE_COOKIE_NAMES)  :389-390
  → return { edgeState }                       :391
provider.authorizeOAuth                        lib/provider.mjs:164
  → site.openSession({ ...account, sessionState: grant.edgeState })
      → openSession: restoreSession(account)  lib/site-client.mjs:239（从 edgeState 重建 jar）
  → completeOAuth → request("/api/oauth/…?…",{anonymous:true})  :397
      → cookieHeader(jar) 发送 edge cookie    :278
```

结论：`grant.edgeState` 是**临时内存对象**，从未写入宿主 `refresh`。因此删除「持久化 sessionState」不会影响它；`serializeSession`/`restoreSession`/`applySetCookies`/`cookieHeader`/`importCookieHeader` 必须保留（见 A.5 KEEP）。

## A.4 精确删除清单（按当前 `7d650cb` 行号）

### A.4.1 lib/accounts.mjs（核心）

| # | 位置 | 现状 | 删除后 | 分类 |
| --- | --- | --- | --- | --- |
| A-1 | `:9` `MODES` | 含 `"session"`,`"legacy-session"` | 改为 `new Set(["api-key","access-token","password","github","linuxdo"])` | **SAFE_DELETE** |
| A-2 | `:10` `CHECKIN_MODES` | 含 `"session"`,`"legacy-session"` | 改为 `new Set(["password","github","linuxdo"])` | **SAFE_DELETE** |
| A-3 | `:12-14` `validStoredBearer` | `["github","linuxdo","session"].includes(mode) && validBrowserAccessToken(token)` | 去掉 `"session"` | **SAFE_DELETE** |
| A-4 | `:46` `savedState` MODES 校验 | 未知 mode 抛「无法识别的 AnyRouter 账号格式」 | 在 MODES 校验前加显式分支：`if (state.mode==="session"||state.mode==="legacy-session") throw new Error("该账号为已下线的旧会话类型，请通过 GitHub/LinuxDO 独立登录或 PAT 重新连接。")` | **SAFE_DELETE + AMBIGUOUS（提示文案）** |
| A-5 | `:59` `rawSession` + `:61` legacy-session 推断 | `rawSession=text(get("session")||get("cookie"))`；mode 回退 `legacy-session` | 删除 `rawSession` 对账号的注入；改为「仅用于检测旧记录」：若无 `saved.mode` 且无 `username`/`password`/`accessToken` 但存在 `session`/`cookie`/`sessionState` → 抛 A-4 同款下线提示（或按 A.6 选项 B 返回 `null`）。推断式改为 `saved.mode ?? (username&&pass ? "password" : accessToken ? "access-token" : "api-key")` | **SAFE_DELETE + AMBIGUOUS（记录处置）** |
| A-6 | `:84-85` `session`/`sessionState` 赋值 | 非 api-key 且无 browserAccessToken 时取 `rawSession`/`get("sessionState")` | 恒为 `session: ""`, `sessionState: undefined`（保留对象形状，供 `redactedMessage`/既有调用方） | **SAFE_DELETE** |
| A-7 | `:94-98` `if (account.sessionState !== undefined) account.session = cookieHeader(restoreSession(...))` | 旧 sessionState 计算 | 整块删除（sessionState 恒 undefined） | **SAFE_DELETE** |
| A-8 | `:142` `else if (account.mode !== "api-key") state.sessionState = serializeSession(restoreSession(account, now), now);` | 非 Bearer 写 sessionState | 删除；把 `else` 分支合并为「统一 `delete state.sessionState; delete state.accessToken;`」 | **SAFE_DELETE** |
| A-9 | `:164` `patchAccountAuth` 允许集含 `"sessionState"` | 允许 patch sessionState | 从允许集移除 `"sessionState"` | **SAFE_DELETE** |
| A-10 | `:173` `credentialSnapshot` legacy 列表含 `session`/`cookie`/`sessionState` | 哈希含旧会话字段 | 可选移除这三项（旧记录已在 A-4/A-5 处被拒绝，不再进入快照）；保留 `password`/`accessToken` | **AMBIGUOUS（可选）** |
| A-11 | `:151,154` 旧字段清理 | 保存时删 `session/cookie/cookies/sessionState/accessToken/password` 别名 | **保留**（对仍带旧字段的记录做防御性剥离） | **KEEP** |
| A-12 | `:12-14` 其余 `github/linuxdo/password` 分支、`:89/:145` `password` 读写、`:105-109` `usageAccount`、`:111-120` `accountCapabilities` | 现行 OAuth/密码/PAT 能力 | **保留**（`accountCapabilities` 注释改为「无 Cookie 会话」） | **KEEP_STILL_REACHABLE** |

### A.4.2 lib/account-operations.mjs（cookie 持久化写回）

| # | 位置 | 现状 | 删除后 | 分类 |
| --- | --- | --- | --- | --- |
| B-1 | `:96-104` `persist` 的 `op.snapshot()`、`storedAccount.sessionState` 比较、`save({sessionState: snapshot, ...patch})` | 空 patch 时靠 sessionState 比较决定是否写 | 改为：`if (!Object.keys(patch).length) return true; return save({ ...patch });`（其余 `check()`/`safeToPersist` 不变） | **SAFE_DELETE**（cookie 持久化） |
| B-2 | `:71-93` loginRefresh 续期 | OAuth/密码续期 | **保留** | **KEEP_STILL_REACHABLE** |

### A.4.3 lib/site-client.mjs

| # | 位置 | 现状/说明 | 处置 | 分类 |
| --- | --- | --- | --- | --- |
| C-1 | `:239` `jar = browserToken ? importCookieHeader("") : restoreSession(account)` | OAuth 起始/交换需要（空 jar 或 edgeState） | **保留** | **KEEP_STILL_REACHABLE** |
| C-2 | `:242` `snapshot = () => browserToken ? undefined : serializeSession(jar)` | OAuth `edgeState` 用 | **保留**（OAuth） | **KEEP_STILL_REACHABLE** |
| C-3 | `:243` `current()` 内 `session: browserToken ? "" : cookieHeader(...)` | 支持账号 session 恒 ""；OAuth 临时用 | **保留**（`redactedMessage`/失败路径） | **KEEP_STILL_REACHABLE** |
| C-4 | `:255` `!browserToken && !anonymous` 守卫、`:335` `self()` 非 Bearer 分支文案 | 旧 Cookie/密码/opaque 迁移提示；删除模式后仅剩防御 | **保留守卫**；文案可简化但保留迁移提示 | **KEEP_STILL_REACHABLE / AMBIGUOUS（文案）** |
| C-5 | `:278,288,297` `applySetCookies` 与 `cookieHeader`、`:389-391` `edgeState` | OAuth/WAF edge | **保留** | **KEEP_STILL_REACHABLE** |
| C-6 | `:293,328` `result.sessionState: snapshot()` / `request` 返回 `sessionState` | 现代账号恒 undefined；`usage`/`external` 不消费 | 可选删除 passthrough | **AMBIGUOUS（可选清理）** |
| C-7 | `:462-487` 导出对象、`_internal` | 公共方法 | **保留** | **KEEP** |

### A.4.4 lib/provider.mjs

| # | 位置 | 现状/说明 | 处置 | 分类 |
| --- | --- | --- | --- | --- |
| D-1 | `:300` checkin `!capability` 的非 Bearer 文案 | 提到「旧版 Cookie／密码签到…」 | 改为通用「该账号没有浏览器登录会话，无法签到；请通过 GitHub/LinuxDO 独立登录或使用 PAT 读取用量」 | **AMBIGUOUS（文案）** |
| D-2 | `accountFromInputs`/`siteMethod`/`authorizeOAuth`/`finishLogin` | 现行 password/access-token/OAuth | **保留** | **KEEP_STILL_REACHABLE** |
| D-3 | `:339` `models:(…)=>catalog(…readAccount(auth)…)` | 会受 A-4/A-5 抛错影响（旧记录列模型报错） | 无需改；由 A-6 记录处置决定体验 | **KEEP** |

### A.4.5 lib/cookies.mjs

**本步不删除任何函数。** 当前已是 6 个导出：`importCookieHeader`(22)/`restoreSession`(40)/`cookieHeader`(73)/`applySetCookies`(79)/`serializeSession`(94)/`mergeCookies`(105)。前五个被 OAuth edge/WAF 与现代 Bearer 运行时使用（A.3.2），必须保留。`mergeCookies` 仅测试使用 → **AMBIGUOUS**（同正文 SC13）。

> 说明：`restoreSession` 的 `sessionState` 分支（`:43-69`）保留给 OAuth `edgeState`（内存态），语义从「持久化 cookie 恢复」收窄为「OAuth 临时 edge jar 重建」；不需要删代码，但需在文档/注释更新语义。

### A.4.6 lib/safety.mjs → 无需删除

`redactedMessage`（`:81-92`）继续遍历 `account.session`/`account.sessionState` 做脱敏；新账号恒空、OAuth 临时态仍可含 edge cookie，保留即可（**KEEP**）。`validBrowserAccessToken`/`browserBearerExpiryMs`/`isConsolePat`（**KEEP_STILL_REACHABLE**）。

## A.5 分类汇总

**SAFE_DELETE（本步确定删除）**
- `accounts.mjs:9` `MODES` 去 `session`/`legacy-session`；`:10` `CHECKIN_MODES` 同；`:12-14` `validStoredBearer` 去 `session`
- `accounts.mjs:59,61` 旧 `rawSession`/`legacy-session` 推断（改为检测+下线提示）
- `accounts.mjs:84-85` 账号 `session`/`sessionState` 注入；`:94-98` `cookieHeader(restoreSession)` 计算
- `accounts.mjs:142` `saveAccount` 的 `sessionState` 持久化；`:164` `patchAccountAuth` 的 `sessionState` 允许
- `account-operations.mjs:96-104` persist 的 `sessionState` 比较/写回

**AMBIGUOUS（需决策或按选项）**
- 旧记录的处置：`readAccount` 抛下线错误 vs 返回 `null`（A.6）
- `credentialSnapshot:173` 是否去 `session`/`cookie`/`sessionState`
- `site-client:293,328` 的 `sessionState` passthrough 是否清理
- `provider.mjs:300` checkin 文案
- `cookies.mjs:105` `mergeCookies`（仅测试）
- 范围外的其它 old-paths（A.8）

**KEEP_STILL_REACHABLE（禁止删除）**
- OAuth 全链（`provider.mjs:139-180`、`site-client.mjs:375-405`、`oauth-browser.mjs`）
- `cookies.mjs` 五个函数（`importCookieHeader`/`restoreSession`/`cookieHeader`/`applySetCookies`/`serializeSession`）
- `site-client.mjs:239,242,243,278,288,389-391`（OAuth edge/WAF）
- 现代 Bearer 只读守卫 `site-client.mjs:249-266`、`self()` `:330-340`
- PAT/模型 Key（`provider.mjs`、`site-client.mjs:406-434`、`headers.mjs`）
- `accounts.mjs` 的 `usageAccount`/`accountCapabilities`/`saveAccount` 其余分支/`credentialSnapshot`（除可选项）/`password` 读写/`OWNED_SESSION_MODES`
- `account-operations.mjs:71-93` loginRefresh 续期

## A.6 「擦除」旧记录的语义与限制（实施必读）

1. **插件无法枚举/删除宿主的其它账号记录**；host `auth.set` 只替换当前账号。因此「erase」落地为：**停止识别**（`readAccount` 拒绝并无网络返回下线提示）+ **下次保存剥除旧字段**（`saveAccount:151,154` 已剥离 `session/cookie/cookies/sessionState`）。
2. `readAccount` 对旧记录二选一（AMBIGUOUS，建议 A）：
   - **A（推荐）抛显式下线错误**：`throw new Error("该账号为已下线的旧会话类型，请通过 GitHub/LinuxDO 独立登录或 PAT 重新连接。")`。`provider.loader` 的 `catch`（`:236`）会退化为通用「账号记录无效」文案；`usage`（`:265` 起）与 `checkin` 会显示该文案。**不得**静默转成空 `api-key` 账号。
   - B 返回 `null`：账号视为「已移除」，宿主更安静，但用户不知道为什么。**不推荐**。
3. **保护仍受支持的模式**：仅当「无 `saved.mode` 且无 username/password/accessToken 但存在 session/cookie/sessionState」或「`saved.mode∈{session,legacy-session}`」才判下线；带 `username+password` 的旧记录仍是受支持的 `password` 模式（其 `session` 字段一并忽略/剥离）。
4. 旧 Bearer/JWT 兼容：`mode:"session"` 的旧 handoff 账号（`browserAccessToken`）**同样归入下线**（这正是本决策），不再按「可读但过期提示」保留。
5. `sessionState` 仅作为 OAuth 临时 `edgeState` 存在；**绝不再写入宿主 `refresh`**（A.4.2）。

## A.7 测试影响（当前基线 597 tests / 594 pass / 0 fail / 3 skip）

> `mode:"session"` 被大量测试当作「通用站点账号」fixture；删除该模式会让 `saveAccount`/`readAccount` 抛「无法识别」。必须**逐个迁移 fixture 到受支持模式（`github` + `browserAccessToken`，或 `password`），并保留/加强断言，不得跳过或弱化**。

| 测试文件 | 受影响位置 | 建议处理 |
| --- | --- | --- |
| `test/accounts.test.mjs` | `:123` 遍历含 `legacy-session`；`:144-155` 断言 `readAccount(refreshed).session==="session=new"`；`:194` `mode:"session"` 能力；`:198` `mode:"session"+browserAccessToken` | 从循环移除 `legacy-session`；把 sessionState 往返测试改为「旧 sessionState 被忽略/剥离」；`:194` 改断言「旧 session 记录读取抛下线提示」；`:198` 改 `mode:"github"`。**新增**：旧 `session`/`legacy-session` 记录 `readAccount` 抛显式下线错误 |
| `test/checkin.test.mjs` | `:10,40` 「legacy Cookie session」fixture `mode:"session"` | 改为「旧 session 记录 `saveAccount`/`readAccount` 抛下线」断言；`saved password`(`mode:"password"`) 与 opaque(`access-token`) 保留 |
| `test/account-lifecycle.test.mjs` | fixture `:11` `mode:"session"`（带 `browserAccessToken`） | 改 `mode:"github"` |
| `test/usage.test.mjs` | fixture `:18` `mode:"session"`（带 browserAccessToken） | 改 `mode:"github"` |
| `test/usage-comfort.test.mjs` | `:9` `mode:"session"`+bearer | 改 `github` |
| `test/final-usage-hardening.test.mjs` | `:9` `mode:"session"`+bearer | 改 `github` |
| `test/usage-cache.test.mjs` | `:9` `mode:"session"`+bearer | 改 `github` |
| `test/external-auto.test.mjs` | `:7` `mode:"session"`+bearer | 改 `github` |
| `test/external-calls-provider.test.mjs` | `:7` `mode:"session"`+bearer | 改 `github` |
| `test/console-cooldown.test.mjs` | `:10` `mode:"session"`+bearer（`:74` 另用 password） | 改 `github` |
| `test/browser-bearer.test.mjs` | fixture `:57` `mode:"session"`+bearer | 改 `github` |
| `test/host.integration.test.mjs` | `:372` `saveAccount({mode:"session",…browserAccessToken})` | 改 `github` |
| `test/provider.test.mjs` | fixture `:19` `mode:"session"`（session 字符串，无 bearer） | 按用途迁移（loader 用 `password` 或 `github`+Bearer；避免 phantom）；逐用例核对 |
| `test/catalog.test.mjs` / `test/metadata-cache.test.mjs` | 传入普通 account 对象（不走 `saveAccount/readAccount`） | 模式不参与，**无需改**（可保留 `session` 字面量） |
| `test/cookies-hardening.test.mjs` | 直接测试 cookie 助手（不走账号模式） | **无需改**（保留 OAuth/edge 所需的助手行为） |
| `test/session-repair.test.mjs` | `:41` `mode:"password"` | **无需改**（与本站会话无关） |
| `test/pat-binding.test.mjs` | 见当前实现（access-token） | 核对无 `mode:"session"`（应已是 PAT 模式） |

**建议新增回归**：①旧 `mode:"session"/"legacy-session"` 记录 `readAccount` 抛显式下线错误；②受支持 `password` 记录（含旧 `session` 字段）仍可读、`session` 被剥离；③OAuth edge `edgeState` 交换仍成功（沿用 `test/oauth-login.test.mjs`）；④现代账号 `saveAccount` 后记录中**不存在** `sessionState`。

## A.8 范围外的「其它 old-paths」（需 Lead 另决，不在本步删除）

| 项 | 位置 | 现状 | 备注 |
| --- | --- | --- | --- |
| 旧 opaque `accessToken`（非 `nap_`） | `accounts.mjs:60,85`；`site-client.mjs:334`；`provider.mjs:55-57` | 仍解析并在本地返回 `ACCESS_TOKEN_LEGACY_RETIRED` 迁移提示 | 若本次要「all old-paths」，可另立 SAFE_DELETE；否则保留迁移提示 |
| 已保存 `password`（签到恢复残留） | `accounts.mjs:89,145`；`provider.mjs:296-335` | 已无运行期重登消费，仅解析/清理 | 可另立删除；本步不动 |
| `headers`/`email`/`endpoint`/`apiEndpoint`/`label` 旧字段 | `accounts.mjs:65-66,78-83` | read-only 迁移 | 与 session 无关，保留 |
| 旧 `stat`/`sign_in` | 已随 rc.52 与 7d650cb 前移除 | — | 历史 |

## A.9 风险与缓解

| # | 风险 | 缓解 |
| --- | --- | --- |
| R-DESTRUCT | 现有 `session`/`legacy-session` 账号失效，用户需重新登录/PAT | 发布说明 + A.6 显式下线文案 + 建议至少一个版本的弃用提示窗口 |
| R-PHANTOM | 漏加 A-5/A-6 guard → 旧记录被当成空 `api-key` 账号出现 | 强制实施 A-4/A-5 检测分支；新增回归 |
| R-EDGE | 误删 `serializeSession/restoreSession/applySetCookies/cookieHeader/importCookieHeader` → OAuth WAF edge 断裂 | 按 A.4.5/A.5 保留；`oauth-login` 与 WAF 测试守护 |
| R-PWD | guard 过宽，把带 `username+password` 的 `password` 记录也拒掉 | 判据只看「无 saved.mode 且无 username/password/accessToken」，A.6 第 3 条 |
| R-TEST | 大量 fixture 改动弱化断言/跳测 | 只迁移 fixture 模式，不改断言语义；新增 A.7 回归；`CONSTRAINTS.md` |
| R-SNAPSHOT | 改动 `credentialSnapshot` 字段引起 CAS 抖动 | 默认保留 A-10；若删除须评估 |
| R-PERSIST | persist 改成空 patch 直接 `true` 后遗漏必要的保存 | 仅 sessionState 停写；业务 patch（lastCheckin 等）仍 `save({...patch})` |

## A.10 验证与基线

- 当前 HEAD `7d650cb` 基线（本次运行）：`node scripts/test.mjs` → **597 tests / 594 pass / 0 fail / 3 skipped**，exit 0（第一轮 handoff 删除已合入，测试较首轮 609 减少 12，源于 handoff 用例删除）。
- 本附录为**只读**，不改源码；`git status` 仅本文件（若已提交则文档更新）。
- 实施本步后须跑：`node scripts/test.mjs`、`node scripts/check-package.mjs`、`node scripts/pack-fixture.mjs`，并按 A.7 迁移测试。

## A.11 结论（Second-pass）

1. **删除**：`accounts.mjs` 的 `session`/`legacy-session` 模式全套（`MODES`/`CHECKIN_MODES`/`validStoredBearer`/模式推断/`session`·`sessionState` 读写/`saveAccount` 持久化/`patchAccountAuth` 允许）与 `account-operations.persist` 的 `sessionState` 写回；旧记录通过 A.6 的显式下线提示「擦除」，不静默转空账号。
2. **必须保留**：`cookies.mjs` 五个助手 + `site-client` 的 `snapshot/restoreSession/applySetCookies/cookieHeader/edgeState`——它们是 **OAuth 临时 edge-cookie** 的实现，不涉及宿主持久化。
3. **待决**：旧记录抛错 vs 返回 null；`credentialSnapshot` 字段；`mergeCookies`；`provider` checkin 文案；以及「其它 old-paths」（password/opaque token/headers）是否另立删除。
4. 风险核心是**破坏性**与**测试大面积 fixture 迁移**；按 A.7/A.9 执行并保留 OAuth/WAF 回归即可安全落地。

— Second-pass 审计结束 —

---

# 附录 B — Third-pass：删除剩余 legacy 字段回退与死 metadata 兼容

> 定位说明：审计时仓库**基线 HEAD 仍是 `7d650cb`**，但工作树中已有**正在进行的附录 A 实现**（`lib/accounts.mjs`、`lib/account-operations.mjs`、`lib/provider.mjs` 被修改、未提交；`mode:"session"/"legacy-session"` 已按 A 移除）。本附录以**符号/字段**为准，`accounts.mjs` 行号取「post-A 工作树（189 行）」的近似值；A 若继续改动请按符号定位。**本附录 supersede 正文 §3.4 AC4/AC5 中「旧 `{cookie,userId}`/`endpoint`/`metadata` 迁移保留」的判定**（A 已删 session；B 继续删字段回退）。

## B.1 关键前提：不能整删 `type:"api"`（原生模型 Key 账号）

`provider.mjs:216` 有原生 `{type:"api", label:"AnyRouter 模型 API Key（仅推理）", placeholder:"sk-…"}` 方法；宿主用它保存**仅推理**账号（`auth={type:"api", key:"sk-…"}`）。因此 `readAccount` 的 `["api","oauth"]` 分支（`accounts.mjs:59`）与 `key = auth.type==="oauth" ? auth.access : auth.key`（`:77`）是**现行功能**，`test/gemini-routing`、`protocol-hardening`、`native-optimization`、`upstream-diagnostics`、`model-hardening`、`host.integration` 均依赖 `{type:"api", key}`。

> 结论：本次要删的是 `type:"api"` 上的**旧 metadata/top-level 凭据字段回退**（`legacyValue`），**不是** `type:"api"` 本身或 `auth.key`。删除后 `type:"api"` 应只认 `auth.key`。

## B.2 逐项分类（含证据）

行号基于 post-A 工作树 `accounts.mjs`（189 行）；`site-client.mjs` 仍为 487 行（未在 A 修改）。

| ID | 项 | 位置（post-A） | 现状与证据 | 分类 |
| --- | --- | --- | --- | --- |
| B-01 | `legacyValue` top-level/metadata 回退（凭据字段） | `accounts.mjs:40`（`legacyValue`），`:61`（`get=…:legacyValue(auth,key)`），`:177`（`credentialSnapshot`） | 仅用于 `type:"api"` 旧扁平记录读取 `site/siteURL/endpoint/apiEndpoint/session/cookie/accessToken/password/username/headers/...`；A 后 `type:"api"` 原生账号只需 `auth.key`，其余字段不应读取 | **SAFE_DELETE（只删 metadata 回退，保留 `auth.key`）** |
| B-02 | `credentialSnapshot` legacy 列表 | `accounts.mjs:173-178`（`...legacyValue(auth,k)...`） | 哈希含旧字段；`refresh` 已覆盖所有持久设置 | **SAFE_DELETE**（简化哈希为 `[auth.type, auth.key, auth.access, auth.refresh]`） |
| B-03 | 旧 opaque `accessToken`（账户字段） | `accounts.mjs:64`（read）、`:95`（字段）、`:147`（delete）；`site-client.mjs:334`（self 守卫）；`safety.mjs:83`（脱敏） | PAT 走 `browserAccessToken`；`account.accessToken` 恒空——仅旧 opaque 系统令牌遗留。`inputs.accessToken`（provider:50）是 **PAT 输入**，不同概念 | **SAFE_DELETE（账户字段+守卫）**；删除前须加「旧 opaque 令牌」下线检测，防 phantom |
| B-04 | 已保存 `password`（账户字段） | `accounts.mjs:63`（read）、`:98`（字段）、`:149`（keep 条件） | 新密码登录用 `inputs.password`（provider:63→site-client login:343）；`saveAccount` 对 `checkinEnabled=false` 已删；运行期无「保存密码重登」（provider checkin 无 relogin）。存储 `password` 已死 | **SAFE_DELETE（存储读/写）**；保留 `inputs.password` 与 password 模式 |
| B-05 | `session` / `cookie` | `accounts.mjs:69`（`legacySessionOnly` 检测）；`cookies.mjs:70`（`account.session ?? account.cookie ?? ""`）；`saveAccount:148`（delete）；`safety.mjs:83-87`（脱敏） | A 已把 `account.session` 固定 `""`、删除 `rawSession` 注入。`:69` 检测仍在用（用于拒旧记录）；`cookies.mjs:70` 的 `account.cookie` 永不设置；`saveAccount` 的删除是防御；`safety` 遍历恒空 | **检测 KEEP；`cookie` 回退 SAFE_DELETE（可选）；其余 KEEP** |
| B-06 | `headers`（账户自定义模型头） | `accounts.mjs:96`（read）、`provider.mjs:49,65`（`inputs.headers`）、`headers.mjs:74`（`customHeaders(account.headers)`） | 仍被 `inferenceHeaders` 应用到**模型请求**；`README.md:49`「已有请求头仍可读取」、`:210` 自定义模型头说明。新登录 prompt 已无 headers 项，但 host 仍可传 `inputs.headers` | **AMBIGUOUS（产品选择）**：保留=KEEP_STILL_REACHABLE；删=SAFE_DELETE（见 B.4） |
| B-07 | `email` 字段 | `accounts.mjs:93`（read）、`withSiteIdentity:180`（服务器返回 email）、`saveAccount:152`（accountId 命名） | **现行**：OAuth/密码 `checkIdentity`→`withSiteIdentity` 把站点 `user.email` 写入；accountId 用 email 命名。不是 legacy | **KEEP_STILL_REACHABLE** |
| B-08 | `email` 旧回退（metadata/previous） | `accounts.mjs:152`（`previous.accountId ?? previous.metadata?.email ?? previous.email`）、`:93`（`!saved.mode` 时 label=email） | 仅旧 host `metadata.email`/flat `email` 作显示名 | **SAFE_DELETE（回退分支）** |
| B-09 | `endpoint`（旧 apiBase 别名） | `accounts.mjs:75`（`get("apiBase") || get("endpoint") || provider.endpoint`） | `endpoint` 仅旧记录；新写 `apiBase` | **SAFE_DELETE**（保留 `get("apiBase") || provider.endpoint`） |
| B-10 | `apiEndpoint` + `apiEndpointChoice` + `API_ENDPOINTS` | `accounts.mjs:76,89`（read+branch）、`:30`（apiEndpointChoice）、`:6`（API_ENDPOINTS） | 仅旧 `apiEndpoint`→`protocolBase`；删除后 `apiEndpointChoice`/`API_ENDPOINTS` 无调用者（grep：仅 accounts） | **SAFE_DELETE** |
| B-11 | `siteHeaders`（旧站点头） | `accounts.mjs:96`（read）、`site-client.mjs:276`（应用）、`:131-137` `safeSiteHeaders`、`:48` `SITE_HEADER_NAMES` | 旧浏览器 handoff 遗留；新账号不产生。A 后无写入源；仅旧记录带 | **SAFE_DELETE**（字段+应用+safeSiteHeaders+SITE_HEADER_NAMES） |
| B-12 | `site` 字段 + `siteChoice` | `accounts.mjs:72`（read）、`:26-30`（siteChoice） | 仅允许 `"top"`；`siteURL` 已强制 ANYROUTER_ORIGIN。新记录写 `site:"top"` 仅为形状 | **AMBIGUOUS（小）**：可删 `site`+`siteChoice`，改由 `provider.siteURL/SITES.top` 直取 |
| B-13 | `label` | `accounts.mjs:93` | 仅 readAccount 生成，除测试外无消费方（grep 仅 accounts） | **AMBIGUOUS（小）**：可删或保留显示 |
| B-14 | `retryAfterSeconds` | `accounts.mjs:97`（read）、`provider.mjs:259`（`account.retryAfterSeconds ?? explicit… ?? options…`） | 新登录不写；provider 有 explicit/options 回退 | **AMBIGUOUS（小）**：保留低价值 |
| B-15 | legacy alias 清理列表 | `accounts.mjs:155,158`（result/metadata 删 `session/cookie/cookies/sessionState/accessToken/password/loginGeneration`） | 重写记录时剥除旧别名，防泄漏 | **KEEP**（防御性；即使 legacy 全删亦无害） |
| B-16 | `type:"api"` + `auth.key` 原生模型 Key | `accounts.mjs:59,77`；`provider.mjs:216` | 现行「模型 API Key（仅推理）」入口 | **KEEP_STILL_REACHABLE（严禁删）** |

## B.3 SAFE_DELETE 精确删除计划

> 前提：先完成附录 A（session/legacy-session 已删）。以下按「删 metadata 回退但保原生 api-key」执行。

1. **`legacyValue`/`get`（B-01）**
   - 删 `const legacyValue = …`（`accounts.mjs:40`）。
   - `get = key => auth.type === "oauth" ? saved[key] : undefined;`（`:61`）。`type:"api"` 只保留 `auth.key`（`:77` 不变）。
   - `readAccount:59` 仍允许 `["api","oauth"]`。
   - 在 `readAccount` 增加**旧扁平记录下线检测**：若 `auth.type==="api"` 且存在任一旧字段（`metadata?.username/password/session/cookie/sessionState/accessToken/endpoint/apiEndpoint/site/siteURL/siteHeaders/headers/email` 或 top-level 同类）→ 抛「该账号为已下线的旧格式，请通过 GitHub/LinuxDO 独立登录或 PAT 重新连接。」（复用 A 的下线文案风格）。纯 `{type:"api",key}` 不触发。
2. **`credentialSnapshot`（B-02）**：改为 `createHash(...JSON.stringify([auth.type, auth.key, auth.access, auth.refresh]))`，去 `legacy` 对象。
3. **opaque `accessToken`（B-03）**：删 `const accessToken = text(get("accessToken"))`（`:64`）、账号字段 `:95`、`saveAccount` 的 `delete state.accessToken` 可保留；在 A 的 `legacySessionOnly` 旁加检测：若 `get("accessToken")` 非空且 `!isConsolePat(...)` → 抛「旧版系统令牌已停用…」。`site-client.mjs:334` 的 self 守卫可随之简化为统一「非 Bearer 账号需重新登录」文案。
4. **`password` 存储（B-04）**：删 `pass` 读取（`:63`）与账号字段 `:98`；`saveAccount` 改无条件 `delete state.password;`（不再按 checkinEnabled 保留）。保留 `inputs.password`（provider:63）与 `site-client.login`。**新增**：若旧记录带 `get("password")` 且无 supported mode → 归入下线检测。
5. **`endpoint`（B-09）**：`:75` 改为 `const apiBase = get("apiBase") || provider.endpoint;`。
6. **`apiEndpoint` 三件套（B-10）**：删 `:76` `const endpoint …` 与 `:89` 的 `: endpoint ? protocolBase(API_ENDPOINTS[apiEndpointChoice(endpoint)])` 分支；删 `apiEndpointChoice`（`:30`）与 `API_ENDPOINTS`（`:6`）。`protocolBase`/`normalizeApiBase`/`normalizeBase` **保留**（`apiBase` 仍用）。
7. **`siteHeaders` 全链（B-11）**：删 `accounts.mjs:96` 的 `siteHeaders` 读取；删 `site-client.mjs:276` 的 `for (…safeSiteHeaders(account.siteHeaders…))` 循环；随之删 `safeSiteHeaders`（`:131-137`）与 `SITE_HEADER_NAMES`（`:48`）。`SECURITY.md:19` 及 tests 同步。
8. **`email` 回退（B-08）**：`saveAccount:152` 改为 `text(previous.accountId) || emailText(account.email) || text(account.username) || …`（去 `previous.metadata?.email ?? previous.email`）；`readAccount:93` 删 `label` 的 `!saved.mode` 分支（`label: text(get("label"))`）。
9. **`cookie` 回退（B-05，可选）**：`cookies.mjs:70` 改 `importCookieHeader(account.session ?? "", origin, now)`（`account.cookie` 永不设置）。`legacySessionOnly`（`accounts.mjs:68-70`）**保留**作为下线检测。

## B.4 AMBIGUOUS（需 Lead 决策）

| ID | 项 | 选项 A（推荐/默认） | 选项 B | 影响 |
| --- | --- | --- | --- | --- |
| B-06 | `headers`（自定义模型头） | **保留**：KEEP_STILL_REACHABLE（`inferenceHeaders` 仍应用；`inputs.headers` 仍可传），仅不再作为 prompt | **删除**：SAFE_DELETE `accounts.mjs:96` 读取、`provider:49,65` 的 `inputs.headers`、`headers.mjs:74` 的 `customHeaders(account.headers)`，并改 `README:49,210` | 删=放弃旧记录/自定义模型头；`customHeaders` 仍用于请求头校验或变死代码 |
| B-12 | `site`/`siteChoice` | 删除（SAFE_DELETE）：`get("site")` 改直取 | 保留恒定 `"top"` | 小；测试断言需改 |
| B-13 | `label` | 保留（显示字段） | 删除 | 小；需确认宿主不展示 label |
| B-14 | `retryAfterSeconds` | 保留（provider 有 explicit/options 回退） | 删除 | 小 |
| — | 旧扁平记录（`type:"api"`+metadata）处置 | **抛下线错误**（可见、可 reconnect） | 返回 `null`（静默移除） | 同 A.6 的选择 |

## B.5 KEEP_STILL_REACHABLE（严禁删除）

- `type:"api"` + `auth.key` 原生「模型 API Key（仅推理）」（`provider.mjs:216`、`accounts.mjs:59,77`）
- `email` 字段（`withSiteIdentity`/accountId 命名）、`username`（password 登录/accountId）、`keyId`、`apiBase`、`siteURL`、`checkinEnabled`、`loginGeneration`、`usagePat`、`browserAccessToken`、`loginRefresh`、`lastCheckinDay`/`lastCheckin`
- `normalizeBase`/`protocolBase`/`normalizeApiBase`（`apiBase` 仍用）
- `isConsolePat`/`validBrowserAccessToken`/`validLoginRefresh`/`usableModelKey`（safety）
- `saveAccount` 旧别名清理列表（B-15，防御）

## B.6 Dead modules / dead symbols 扫描

- **无整模块死代码**：`lib/*.mjs` 全部有 runtime importer（`protocols.mjs`←catalog；`body-inspection.mjs`←request/response；`session-repair.mjs`←provider/request）。
- 删除 B 后变为**死符号**（应在 B 中一并删）：
  - `apiEndpointChoice`、`API_ENDPOINTS`（B-10 后无调用）
  - `siteChoice`（若 B-12 选项 A）
  - `mergeCookies`（`cookies.mjs:105` + `site-client` 再导出）：仅 `test/site-client.test.mjs` 使用（AMBIGUOUS，可删）
  - `safeSiteHeaders`/`SITE_HEADER_NAMES`（B-11 后无调用）
- 维护者调试导出 `_internal`（`provider:350`、`usage:130`、`site-client:487`）无外部导入（AMBIGUOUS，非必删）。

## B.7 测试影响

| 测试文件 | 受影响点 | 处理 |
| --- | --- | --- |
| `test/accounts.test.mjs` | 「legacy API and mixed credentials migrate…」（metadata `site/siteURL/endpoint/apiEndpoint` 迁移）；「corrupt versioned credentials and unsafe endpoint formats」（endpoint/apiEndpoint 分支）；「legacy API metadata remarks…」（label/metadata email）；「passwords are persisted only with…」（存储 password 往返）；site-accounts 循环含 `"session"` | 删除/改写为「旧扁平/metadata 记录被下线检测拒绝」；保留 `{type:"api",key}` 纯模型 Key 用例；`protocolBase/normalizeApiBase` 测试保留；password 往返改为「不持久化」断言 |
| `test/site-client.test.mjs` | `:244`「account custom headers…」（account.headers+inferenceHeaders）；`:302`「site requests use browser headers and site-only overrides」（`siteHeaders`）；`:33` account `siteHeaders:""` | 若删 headers/siteHeaders：移除/改写这两组；若保留 headers 则保留 `customHeaders` 用例、仅删 siteHeaders |
| `test/cookies-hardening.test.mjs` | 直接测 `restoreSession`（含 `{session:"session=old"}` 回退） | 若改 `cookies.mjs:70`，确认仅 `sessionState` 与空 session 用例；保留直接助手测试 |
| `test/gemini-routing`/`protocol-hardening`/`native-optimization`/`upstream-diagnostics`/`model-hardening`/`host.integration` | 均以 `{type:"api", key}` 模拟原生模型 Key 账号 | **必须继续通过**（B-01 不得破坏）；作为回归门禁 |
| `test/accounts.test.mjs` 新下线用例 | A 已加「retired session…reject cleanly」 | B 追加「旧 metadata/flat 记录 → 下线」断言 |

## B.8 文档影响

| 文件 | 位置 | 改动 |
| --- | --- | --- |
| `README.md` | `:49`「旧登入方式保存的账号和已有请求头仍可读取」；`:210` 自定义模型头；账户命名小节 | 若 B 删 headers/旧记录：改为「旧格式记录不再支持，请重新连接；不再读取旧自定义头」 |
| `SECURITY.md` | `:19`「浏览器客户端头 … `siteHeaders`」；Cookie 迁移段（A 已改） | 删 `siteHeaders` 行；强调无持久 Cookie |
| `DESIGN.md` | `:25` headers 模块；旧 raw cookie/`legacyValue` 说明 | 更新字段模型（仅 schema2 oauth + 原生 api-key） |
| `docs/specs/runtime-contracts.md` | 「Raw legacy headers are read-only migration inputs」「outer OAuth state … model key lives in native key or OAuth access」 | 声明旧 metadata/flat/headers/siteHeaders 不再读取；`type:"api"` 仅 key |
| `CHANGELOG.md` | 顶部 | 新增「移除剩余 legacy 字段回退（metadata/accessToken/password/endpoint/siteHeaders）」条目；不改历史 |

## B.9 风险

| # | 风险 | 缓解 |
| --- | --- | --- |
| R-NATIVE | 误删 `type:"api"`/`auth.key` → 原生模型 Key 账号全挂 | B-01 只删 metadata 回退；以 gemini/protocol/native 测试作门禁 |
| R-PHANTOM | 删 accessToken/password 读取未加检测 → 旧记录变空 api-key 账号 | 复用 A 的 `legacySessionOnly` 模式，加「旧 opaque/旧 flat」下线检测 |
| R-HEADERS | 删 headers/siteHeaders 关闭自定义头能力 | B.4 决策；删除则更新 README/SECURITY 并移除 tests |
| R-CAS | `credentialSnapshot` 简化影响续期/CAS | `refresh` 已含全部持久状态；跑 `password-refresh`/`usage-cache`/host 续期测试 |
| R-DESTRUCT | 旧扁平（type:"api"+metadata）记录不再支持 | 发布说明 + 明确下线提示 |
| R-TEST | accounts/site-client 测试大改 | 只改 fixture/断言语义，不弱化；新增下线回归 |

## B.10 验证与基线

- 基线：HEAD `7d650cb` 时 `node scripts/test.mjs` → 597 / 594 pass / 0 fail / 3 skip（A 合入后以新基线为准）。
- 本附录为**只读**，仅追加文档；未改动任何 `lib/`、`test/`（工作树中的 A 实现由 implementer 完成，非本审计产生）。
- 实施 B 后需跑：`node scripts/test.mjs`、`node scripts/check-package.mjs`、`node scripts/pack-fixture.mjs`，并按 B.7 更新测试。

## B.11 结论（Third-pass）

1. **SAFE_DELETE**：`legacyValue` 的 metadata/top-level 回退、`credentialSnapshot` legacy 列表、账户 `accessToken`、存储 `password`、`endpoint`、`apiEndpoint`(+`apiEndpointChoice`/`API_ENDPOINTS`)、`siteHeaders`(+`safeSiteHeaders`/`SITE_HEADER_NAMES`)、`email` 的 metadata 回退、`saveAccount` 的 `previous.metadata.email`/label-from-email。
2. **必须保留**：`type:"api"`+`auth.key` 原生模型 Key、`email`/`username`/`keyId`/`apiBase`/`siteURL`/`checkinEnabled`/`loginGeneration`/`usagePat`/`browserAccessToken`/`loginRefresh`/`lastCheckin*`、`normalizeBase`/`protocolBase`/`normalizeApiBase`、safety 校验助手。
3. **AMBIGUOUS**：`headers`（自定义模型头，默认保留）、`site`/`siteChoice`、`label`、`retryAfterSeconds`、旧扁平记录「抛错 vs null」。
4. **无整模块死代码**；B 后将产生 `apiEndpointChoice`/`API_ENDPOINTS`/`safeSiteHeaders`/`SITE_HEADER_NAMES` 等死符号需一并清理。
5. 核心风险：**不要破坏原生 `type:"api"` 模型 Key 账号**，并为旧扁平/opaque/password 记录加显式下线检测，避免 phantom 空账号。

— Third-pass 审计结束 —
