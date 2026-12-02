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
