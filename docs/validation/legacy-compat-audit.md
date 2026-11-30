# AnyRouter 遗留兼容与死逻辑审计

- 任务：`task_mx3b0d0e5hcfh`（Audit legacy compatibility and dead logic）
- 审计者：auditor
- 日期：2026-11-30（Asia/Shanghai）
- 范围：`lib/accounts.mjs`、`lib/provider.mjs`、`lib/site-client.mjs`、`lib/usage.mjs`，以及直接相关的 `lib/external-calls.mjs`、`lib/cookies.mjs` 与对应测试/文档
- 性质：**只读审计**。除本文件外未修改任何源码（`git status`：本次仅新增本文件；工作区另有一个既有的未跟踪 `PAT.txt`，非本次产生、未触碰）。

## 1. 结论摘要

- 现行 AnyRouter 站点按 [`docs/validation/optimization-plan.md:140`](<../validation/optimization-plan.md>) 记录为 New API `v1.0.0-rc.52`；`v1.0.0-rc.52` 上游路由**没有** `/api/user/sign_in`，而提供 `/api/user/checkin`（GET/POST）、`/api/log/self/stat`、`/api/log/self`、`/api/token/*`、`/api/user/self`、`/api/data/self`、`/api/data/flow/self`。见第 3 节。
- 代码中的“旧版”分支绝大多数**不是死代码**，而是被 `README.md`、`DESIGN.md`、`docs/specs/runtime-contracts.md` 明确承诺、并被回归测试覆盖的**遗留兼容契约**（旧后端 / 旧账号 / 旧 Cookie / 旧系统令牌 / 旧 `stat` / 旧 `sign_in`）。删除它们会破坏已保存账号的可读性与已发布契约，违反 `CONSTRAINTS.md` 第 7 行（保护行为敏感回归）与第 64 行（不在授权外删除）。
- **确定性 `SAFE_DELETE` 仅 2 项**，均为非路径级的死代码/死输入校验（`isKnownSite`、`inputs.apiEndpoint` 校验）。另有 4 项 `AMBIGUOUS`（需 Lead 明确授权后才可删，默认保留）。
- 因此对下游“删除遗留死路径”任务的建议是：**只删第 5 节的 2 个确定性项；`KEEP_*` 一律保留**。

分类口径（按 Lead 简报 S4）：

| 分类 | 含义 |
| --- | --- |
| `SAFE_DELETE` | 无任何生产/测试/文档调用方，删除不改变可观察行为 |
| `KEEP_DATA_MIGRATION` | 仅用于读取/迁移旧持久化记录或旧导入格式，必须保留以兼容已保存账号 |
| `KEEP_STILL_REACHABLE` | 现阶段仍可被真实流程触发（含旧后端/旧账号/可选入口） |
| `AMBIGUOUS` | 证据不足以安全删除；默认保留，需 Lead 决策 |

## 2. 方法与证据来源

1. **源码阅读**：逐行阅读上表模块，记录 `file:line`（见第 4 节）。
2. **回归覆盖**：用 `test/*.test.mjs` 的断言确认哪些路径被测试固定。
3. **上游 rc.52**：阅读 Lead 准备的 `/tmp/anyrouter-rc52-api-route.md`、`/tmp/anyrouter-rc52-auth.md`、`/tmp/anyrouter-rc52-token-pat.md`，并与 [router/api-router.go@rc.52](<https://github.com/QuantumNous/new-api/blob/v1.0.0-rc.52/router/api-router.go>)、[controller/checkin.go@rc.52](<https://github.com/QuantumNous/new-api/blob/v1.0.0-rc.52/controller/checkin.go>) 交叉核对。
4. **基线门禁（只读运行，2026-11-30 本机）**：
   - `node --version` → `v26.5.0`
   - `node scripts/test.mjs` → `tests 696 / pass 693 / fail 0 / skipped 3`（3 个为 opt-in 宿主跳过），exit 0
   - `node scripts/check-package.mjs` → exit 0，`runtimeModules 23 / publishedFiles 32 / import true`
   - Bun 与 installed-Magpie 宿主门禁本次未运行，留给实现/复核任务。

## 3. 上游 rc.52 路由事实（证据）

`api-router.go` 中 `userRoute := apiRouter.Group("/user")`、`selfRoute := userRoute.Group("/")`，故下列 `selfRoute` 生效路径为 `/api/user/*`。行号取自本地副本 `/tmp/anyrouter-rc52-api-route.md`（GitHub 版见括号）。

| 能力 | rc.52 路由 | 本地副本行 | 代码映射 | 结论 |
| --- | --- | --- | --- | --- |
| 签到状态 | `GET /api/user/checkin` → `GetCheckinStatus` | L145 | `site-client.mjs:168,216,392`（`MODERN_CHECKIN_PATH`） | 现行站点存在 |
| 执行签到 | `POST /api/user/checkin`（TurnstileCheck）→ `DoCheckin` | L146（GitHub L144–146） | `site-client.mjs:392-411` | 现行站点存在 |
| 旧签到 | **无 `/api/user/sign_in`** | grep 全库 `sign_in` 为空 | `site-client.mjs:390` | rc.52 **不存在**，仅旧后端 |
| 自身资料 | `GET /api/user/self` → `GetSelf` | L100 | `site-client.mjs:297-302` | 存在 |
| 仪表盘统计来源 | `GET /api/data/self`、`GET /api/data/flow/self` | L365、L367 | `site-client.mjs:119`（`dashboardSource`） | 存在 |
| 日志统计 | `GET /api/log/self/stat` | L335 | `usage.mjs:78`、`site-client.mjs:181` | 存在 |
| 日志分页 | `GET /api/log/self` | L338 | `usage.mjs:37`、`external-calls.mjs:150` | 存在 |
| 令牌列表 | `GET /api/token/`（`GetPageQuery`：`p`/`page_size`） | L296 | `site-client.mjs:339`（`p=0&size=100`） | 存在，但参数为旧名 |
| 令牌详情 | `GET /api/token/:id` | L299 | `site-client.mjs:339,364,377` | 存在 |
| 令牌全 Key | `POST /api/token/:id/key`（`GetFullKey`） | L300 | `site-client.mjs:383` | 存在 |
| 旧系统令牌退役 | `ErrLegacyAccessTokenRetired` / `ACCESS_TOKEN_LEGACY_RETIRED` | `auth.md` L104、L390–391 | `site-client.mjs:282-283` | 存在退役错误 |

签到响应契约（`controller/checkin.go`）：`GetCheckinStatus` 返回 `{success,data:{enabled,min_quota,max_quota,stats}}`；`DoCheckin` 返回 `{success,data:{quota_awarded,checkin_date}}`——与 `site-client.mjs:396-411` 的现代分支字段一致。`/api/user/sign_in` 属于 roiding 旧实现（见 `UPSTREAM.md:19-20`、`README.md:97-104`），不在 rc.52 中。

## 4. 路径清单（path-by-path）

`位置` 为 `file:line`；`rc.52` 列为上游对应路由；`判定` 见第 1 节分类。

### 4.1 lib/accounts.mjs（账号模型 / 持久化读取）

| ID | 路径 / 符号 | 位置 | 行为 | 可达性证据 | rc.52 | 判定 |
| --- | --- | --- | --- | --- | --- | --- |
| A1 | `MODES` 含 `github`/`linuxdo`/`legacy-session` | `accounts.mjs:9` | 校验已保存账号 mode | 新登录只产出 `session`/`access-token`/`password`/`api-key`（`provider.mjs:182-186`）；旧账号需要读取。`test/accounts.test.mjs:36,50,123` 遍历这些 mode | 客户端概念 | KEEP_DATA_MIGRATION |
| A2 | `CHECKIN_MODES` 含 `github`/`linuxdo`/`legacy-session` | `accounts.mjs:10,115` | 判定旧会话能否签到 | 旧 Cookie 会话走 legacy `sign_in`；`test/checkin.test.mjs:67`、`test/account-lifecycle.test.mjs:49` | 旧签到 rc.52 无 | KEEP_DATA_MIGRATION |
| A3 | `validStoredBearer` 的 `github`/`linuxdo`/`password` 分支 | `accounts.mjs:11-13` | 校验已保存 Bearer | 旧模式账号读取；`test/accounts.test.mjs:35-62` | 客户端概念 | KEEP_DATA_MIGRATION |
| A4 | `legacyValue()` + mode 推断（`saved.mode ?? ...`） | `accounts.mjs:40,55,60` | 读取旧 `type:"api"` 扁平 `metadata` 并推断 mode | `test/accounts.test.mjs:71-103`（"legacy API and mixed credentials migrate..."） | 客户端概念 | KEEP_DATA_MIGRATION |
| A5 | `siteChoice` / `site` / `siteURL` 旧字段 | `accounts.mjs:26-29,61-63` | 读取旧 `site` 字段，仅允许 `top` | `test/accounts.test.mjs:92-100` | 客户端概念 | KEEP_DATA_MIGRATION |
| A6 | `endpoint`/`apiEndpoint` 迁移 + `API_ENDPOINTS`/`apiEndpointChoice`/`normalizeApiBase`/`protocolBase` | `accounts.mjs:7,30-38,64-65,77-78` | 旧记录用 `endpoint`/`apiEndpoint`，新记录用 `apiBase` | `test/accounts.test.mjs:79-98,105-112` 明确断言 `apiEndpoint:"top"` 可用、`"fcapp"` 拒绝 | 客户端概念 | KEEP_DATA_MIGRATION |
| A7 | `email`/`label` 旧备注语义 | `accounts.mjs:82,142` | 旧 `metadata.email` 作显示名，不当站点邮箱 | `test/accounts.test.mjs:122-171` | 客户端概念 | KEEP_DATA_MIGRATION |
| A8 | `headers`/`siteHeaders` 读取 | `accounts.mjs:86` | 旧自定义请求头持久字段 | `README.md:49`（"已有请求头仍可读取"）；`headers.mjs:74` 应用 | 客户端概念 | KEEP_DATA_MIGRATION |
| A9 | `checkinEnabled` / 保存密码 | `accounts.mjs:75,88,139` | 旧密码模式的签到/会话恢复授权 | `test/provider.test.mjs:204-216` 断言 `savePassword:"yes"` 才保存密码 | 旧版恢复 | KEEP_STILL_REACHABLE |
| A10 | `isKnownSite()` | `accounts.mjs:180` | 判断 URL 是否本域 | **全库仅 1 处（定义本身）**；`lib/test/scripts/index.mjs` 与文档均无引用 | 无 | **SAFE_DELETE** |

### 4.2 lib/provider.mjs（登录入口 / 输入）

| ID | 路径 / 符号 | 位置 | 行为 | 可达性证据 | rc.52 | 判定 |
| --- | --- | --- | --- | --- | --- | --- |
| P1 | `siteMethod("password")` + `options.legacyPasswordLogin` | `provider.mjs:186` | 可选密码入口 | `README.md:74` 文档化；`test/provider.test.mjs:78-84`、`test/modern-password.test.mjs` | 旧后端兼容 | KEEP_STILL_REACHABLE |
| P2 | `prompts()` 的 `username`/`password` 项 | `provider.mjs:27-29` | 密码模式表单 | 仅 `legacyPasswordLogin` 追加的方法使用；`test/provider.test.mjs:80` | 旧后端兼容 | KEEP_STILL_REACHABLE |
| P3 | `accountFromInputs` 旧系统令牌分支（非 PAT 需 `userId`） | `provider.mjs:54-59,65` | PAT 入口兼容旧系统令牌 | `test/access-token-pat.test.mjs:112-122`、`test/provider.test.mjs:236` | 旧令牌退役错误 | KEEP_STILL_REACHABLE |
| P4 | `inputs.headers` → `customHeaders()`/`headers` 字段 | `provider.mjs:48,67` | 登录时写入自定义头 | `test/host.integration.test.mjs:78` 显式传 `headers:""`；`README.md:49` 保留旧头 | 客户端概念 | KEEP_STILL_REACHABLE |
| P5 | `inputs.savePassword === "yes"` 决定签到授权 | `provider.mjs:68` | 保存密码用于旧会话恢复 | `test/provider.test.mjs:204-216`、`test/host.integration.test.mjs:246` | 旧版恢复 | KEEP_STILL_REACHABLE |
| P6 | `inputs.apiEndpoint` 校验 | `provider.mjs:45` | 仅当传入 `apiEndpoint` 且非 `"top"` 时抛错 | **无 prompt 产出**（`prompts()` 无此项）、无测试/宿主输入；`accountFromInputs` 下 `apiBase` 恒为 `MODEL_BASE`（`provider.mjs:62`） | 无 | **SAFE_DELETE** |
| P7 | `accountFromInputs` 返回 `email:""` 常量 | `provider.mjs:62` | 新登录写空 email | 非输入路径；`finishLogin` 用 `self` 的 `email` 覆盖 | 客户端概念 | AMBIGUOUS（微项） |
| P8 | `_internal` 聚合导出 | `provider.mjs:329` | 调试内部导出 | 全库 0 导入（含测试） | 无 | AMBIGUOUS |

### 4.3 lib/site-client.mjs（站点 HTTP / 签到 / 导入）

| ID | 路径 / 符号 | 位置 | 行为 | 可达性证据 | rc.52 | 判定 |
| --- | --- | --- | --- | --- | --- | --- |
| S1 | `MODERN_CHECKIN_PATH="/api/user/checkin"` | `site-client.mjs:168,216,392-411` | 现代 JWT 签到 | `test/modern-checkin.test.mjs`、`test/host.integration.test.mjs:268` | **存在** | KEEP_STILL_REACHABLE |
| S2 | legacy `"/api/user/sign_in"` | `site-client.mjs:390,400-413` | 旧 Cookie 会话签到 | `test/checkin.test.mjs:67,103,254,278`、`test/site-client.test.mjs:249-308`、`test/host.integration.test.mjs:131,137,171` | **不存在**（404→`inactive`） | KEEP_STILL_REACHABLE（仅旧后端；见 8 节限制） |
| S3 | `checkinResult` 旧奖励解析（`data.reward/credit`+文案正则） | `site-client.mjs:424-437` | 解析旧 `sign_in` 奖励 | `test/site-client.test.mjs:272` | 旧后端 | KEEP_STILL_REACHABLE |
| S4 | `login()` 旧密码流程（turnstile/`password_login_enabled`） | `site-client.mjs:304-335` | 旧/现代密码登录检测 | `test/modern-password.test.mjs`、`test/account-lifecycle.test.mjs` | 登录路由存在 | KEEP_STILL_REACHABLE |
| S5 | `parseSessionHandoff` 旧 `{cookie,userId}`/Cookie+`siteHeaders` | `site-client.mjs:106-158` | 旧格式会话导入 | `README.md:86`；`test/browser-bearer.test.mjs`、`test/site-client.test.mjs` | 客户端概念 | KEEP_STILL_REACHABLE |
| S6 | `statPath`/`blockedStat` 15 分钟跳过 | `site-client.mjs:181,230-231,288-290,294` | 旧 `stat` 失败短暂跳过 | `test/usage.test.mjs`、`test/metadata-cache.test.mjs:103-123` | `/api/log/self/stat` 存在 | KEEP_STILL_REACHABLE |
| S7 | `selectKey` 旧列表 `/api/token/?p=0&size=100` | `site-client.mjs:336-357` | 旧系统令牌的只读 Key 发现 | `test/key-selection.test.mjs`、`test/accounts.test.mjs` | `/api/token/` 存在但参数为 `p`/`page_size` | KEEP_STILL_REACHABLE（参数为旧名，见 8 节） |
| S8 | `safeSiteHeaders` / `SITE_HEADER_NAMES` | `site-client.mjs:45,99-105` | 旧导入的站点请求头白名单 | `parseSessionHandoff` 使用；`test/site-client.test.mjs` | 客户端概念 | KEEP_DATA_MIGRATION |
| S9 | `_internal` 聚合导出 | `site-client.mjs:451` | 调试内部导出 | 全库 0 导入 | 无 | AMBIGUOUS |

### 4.4 lib/usage.mjs（余额 / 今日消耗）

| ID | 路径 / 符号 | 位置 | 行为 | 可达性证据 | rc.52 | 判定 |
| --- | --- | --- | --- | --- | --- | --- |
| U1 | 旧账号 `stat` 优先 + 完整日志回退 | `usage.mjs:73-93`（`78-79,88`） | 非 Bearer 账号查今日消耗 | `test/usage.test.mjs:71-112`、`test/usage-comfort.test.mjs:41-52`、`test/account-lifecycle.test.mjs:49` | `/api/log/self/stat` 存在 | KEEP_STILL_REACHABLE |
| U2 | `keySpend` `/dashboard/billing/usage` | `usage.mjs:100-113,117` | 仅模型 Key 账号的累计消耗 | `test/usage.test.mjs:216`、`test/host.integration.test.mjs:481`；`safety.mjs:46` 放行该路径 | **非 rc.52 路由**（网关计费口径） | KEEP_STILL_REACHABLE |
| U3 | `sumTodayFromLogs` 的 `strict`/宽松分页 | `usage.mjs:31-72`（`34,43,52`） | 旧账号宽松、Bearer 严格 | `test/usage.test.mjs`、`test/final-usage-hardening.test.mjs` | `/api/log/self` 存在 | KEEP_STILL_REACHABLE |
| U4 | `_internal` 聚合导出 | `usage.mjs:140` | 调试内部导出 | 全库 0 导入 | 无 | AMBIGUOUS |

### 4.5 直接相关模块

| ID | 路径 / 符号 | 位置 | 行为 | 可达性证据 | rc.52 | 判定 |
| --- | --- | --- | --- | --- | --- | --- |
| E1 | `legacyCacheUsage()` | `external-calls.mjs:43-52,60` | 旧账号缓存口径换算 | `test/external-calls.test.mjs:52-55,104-105`、`test/external-calls-provider.test.mjs:13` | 日志字节口径 | KEEP_STILL_REACHABLE |
| E2 | 旧认证下的“疑似现代展示序号”拒绝 | `external-calls.mjs:160-161,167-168` | 旧账号防错 | `test/external-calls-provider.test.mjs:197` | 日志口径 | KEEP_STILL_REACHABLE |
| C1 | `mergeCookies()` 兼容助手 | `cookies.mjs:112-118`；`site-client.mjs:3,6` | 仅返回当前 Cookie 头 | **生产 lib 无调用**；仅 `test/site-client.test.mjs:5,395` | 客户端概念 | AMBIGUOUS |

## 5. SAFE_DELETE 清单

仅下列两项满足“无生产/测试/文档调用、删除不改变可观察行为”。删除它们时**必须同步移除因此产生的未使用导入**，并跑第 9 节门禁。

### SD-1 `isKnownSite`（`lib/accounts.mjs:180`）

- 现状：`export function isKnownSite(value) { try { return trustedURL(value).origin === ANYROUTER_ORIGIN; } catch { return false; } }`
- 证据：全仓库（lib/test/scripts/index.mjs/docs）检索 `isKnownSite` 只有定义自身 1 处；无测试、无导出消费者。`index.mjs` 是唯一包入口且不引用它。
- 影响：无行为变化。删除后 `trustedURL`/`ANYROUTER_ORIGIN` 仍被同文件其他函数使用（`accounts.mjs:37-38,63,180`→删除后 `:37-38,63` 仍用），无需改其它导入。
- 需更新：无测试引用；无需改文档。
- 验证：`node scripts/test.mjs`、`node scripts/check-package.mjs`。

### SD-2 `inputs.apiEndpoint` 死校验（`lib/provider.mjs:45`）

- 现状：`if (inputs.apiEndpoint && inputs.apiEndpoint !== "top") throw new Error("模型端点只支持 anyrouter.top");`
- 证据：`prompts()` 不再产出 `apiEndpoint` 字段（`provider.mjs:25-43` 无此项）；宿主集成测试仅传 `{modelKey,keyId,headers}`（`test/host.integration.test.mjs:78`）；`accountFromInputs` 返回的 `apiBase` 恒为 `MODEL_BASE`（`provider.mjs:62`），因此该校验对真实输入永不可达。
- 影响：仅移除一个不可达的入参校验；`apiBase` 仍固定官方 `https://anyrouter.top/v1`，无安全或行为变化。注意：**`readAccount` 中读取旧 `apiEndpoint` 的逻辑（`accounts.mjs:65,78`）属 KEEP_DATA_MIGRATION，不得一并删除。**
- 需更新：无测试引用；无需改文档。
- 验证：同上。

### 5.1 条件性（未批准，不默认删除）

以下两项若 **Lead 明确确认“无外部集成直接 import `lib/*.mjs`”** 才可提升为 SAFE_DELETE；否则按 `AMBIGUOUS` 保留：

- `_internal` 聚合导出（`provider.mjs:329`、`site-client.mjs:451`、`usage.mjs:140`）：全库 0 导入，但属维护者惯用的调试钩子（参考仓库也以此暴露内部）。
- `mergeCookies`（`cookies.mjs:112-118` 及 `site-client.mjs:3,6` 的导入/再导出）：注释明确写为“Compatibility helper for integrations”；生产无调用，仅一个测试使用。

## 6. KEEP_DATA_MIGRATION 清单（保留理由）

这些代码只用于读取/迁移**旧持久化记录或旧导入格式**。删除会让旧账号无法解析或丢失兼容，违反 `CONSTRAINTS.md:64` 与 `README.md:49`（“旧登入方式保存的账号和已有请求头仍可读取，不需要迁移”）。

| ID | 项 | 保留理由 |
| --- | --- | --- |
| A1 | `MODES` 旧 mode 值 | 旧版插件保存过 `github`/`linuxdo`/`legacy-session` 账号；`readAccount` 必须识别。 |
| A2 | `CHECKIN_MODES` 旧 mode | 旧 Cookie 账号仍可能需要 legacy 签到。 |
| A3 | `validStoredBearer` 旧分支 | 校验上述旧账号的已存 Bearer。 |
| A4 | `legacyValue` / mode 推断 | 旧 `type:"api"` + 扁平 `metadata` 记录的唯一读取入口。 |
| A5 | `siteChoice` / `site` / `siteURL` | 旧记录字段；仍强制 `anyrouter.top`。 |
| A6 | `endpoint`/`apiEndpoint` 迁移及辅助函数 | 旧记录字段；测试固定其接受 `top`、拒绝 `fcapp`。 |
| A7 | `email`/`label` 旧备注 | 旧 `metadata.email` 只是显示名，不是站点邮箱；测试固定。 |
| A8 | `headers`/`siteHeaders` 读取 | 旧自定义头仍会被 `inferenceHeaders` 应用。 |
| S8 | `safeSiteHeaders`/白名单 | 旧导入头清洗。 |

## 7. KEEP_STILL_REACHABLE 清单（保留理由）

这些路径在**当前代码 + 文档化可选入口/旧账号/旧后端**下仍可触发。

| ID | 项 | 保留理由 |
| --- | --- | --- |
| A9 | `checkinEnabled`/保存密码 | `legacyPasswordLogin` 密码模式与已存密码恢复仍被测试固定；`README.md:74`。 |
| P1–P2 | 可选密码入口与其表单 | `legacyPasswordLogin:true` 文档化；`README.md:74`。 |
| P3 | 旧系统令牌（非 PAT + UID） | PAT 入口显式“兼容旧版系统令牌”；`ACCESS_TOKEN_LEGACY_RETIRED` 需可报告；测试固定。 |
| P4 | `inputs.headers` | 宿主测试显式传入；旧头需保留。 |
| P5 | `inputs.savePassword` | 测试/host 固定密码保存语义。 |
| S1 | 现代 `/api/user/checkin` | rc.52 现行签到唯一路径；`README.md:96`。 |
| S2 | legacy `/api/user/sign_in` | `README.md:97-104` 明确保留；旧后端的签到路径（对 rc.52 会安全降级为 `inactive`）。 |
| S3 | 旧奖励解析 | legacy `sign_in` 返回 `reward/credit`。 |
| S4 | `login()` 密码流程 | 可选密码入口的站点交互。 |
| S5 | 旧 Cookie/JSON 导入 | `README.md:86` 明确旧格式仍可用于旧后端。 |
| S6 | `stat` 路径跳过 | 旧账号今日消耗路径；rc.52 仍有 `/api/log/self/stat`。 |
| S7 | `selectKey` 旧 Key 发现 | 旧系统令牌账号的已有 Key 读取。 |
| U1 | `stat` 优先 + 日志回退 | 非 Bearer 账号今日消耗；rc.52 仍有 stat。 |
| U2 | `/dashboard/billing/usage` | 仅模型 Key 账号的累计消耗口径，测试固定。 |
| U3 | 宽松/严格分页 | 旧账号宽松、Bearer 严格。 |
| E1–E2 | `legacyCacheUsage` 与旧认证防错 | 旧账号站外用量换算。 |

## 8. AMBIGUOUS 清单（默认保留，需 Lead 决策）

| ID | 项 | 为何不能直接删 | 建议 |
| --- | --- | --- | --- |
| P7 | `accountFromInputs` 返回 `email:""` | 只是新登录的空形状，删除无收益且影响返回对象形状 | 保留，不做改动 |
| P8/S9/U4 | `_internal` 聚合导出（3 处） | 0 导入，但属维护者调试钩子，可能被外部/后续测试使用 | 若确认无外部使用，可提升为 SAFE_DELETE |
| C1 | `mergeCookies` 兼容助手 | 生产无调用、仅测试用；但注释声明为“integrations”兼容助手 | 若确认无外部 `import lib/site-client.mjs`，可提升为 SAFE_DELETE（连带删除其测试与再导出） |
| — | `selectKey` 旧参数 `size=100`（S7 内） | rc.52 用 `p`/`page_size`；旧参数在 rc.52 会被忽略而走默认页，最多“失败安全”（提示填 Key ID），不会伪造数据 | 保留；如要修正属独立行为变更，不在本次删除范围 |

**特别说明（S2 的上游风险）**：`optimization-plan.md:140` 记录 AnyRouter 公开状态为 rc.52，而 rc.52 无 `/api/user/sign_in`。因此 legacy `sign_in` 对**当前**站点实际不可用（会返回 `inactive`），但 `optimization-plan.md:125` 的迁移决策明确“Retain legacy Cookie, raw-token, stat and single-shot `sign_in` support only for compatible backends/accounts”。故它是**被文档保留的旧后端兼容路径**，不属于死代码，不能作为 SAFE_DELETE。

## 9. 验证与限制

- 本审计为只读：`git status` 仅新增本文件（另有既有的未跟踪 `PAT.txt`，非本次产生）；`git diff --stat` 对已跟踪文件为空，未改动任何 `lib/`、`test/`、`index.mjs`。
- 基线证据（本次运行）：`node scripts/test.mjs` → 696 total / 693 pass / 0 fail / 3 opt-in skip，exit 0；`node scripts/check-package.mjs` → exit 0（23 模块 / 32 文件，`import:true`）。
- 未运行：Bun 套件、installed-Magpie 宿主门禁（3 项 opt-in）、`check:pack`。这些应由实现/复核任务在删除后执行。
- 上游证据边界：`/tmp/anyrouter-rc52-*.md` 为 Lead 提供的 rc.52 源码副本；GitHub 直连链接已交叉核对。rc.52 是**当前**站点版本记录（`optimization-plan.md:140`），不保证所有旧后端/旧账号场景。
- 未做 live 站点请求、未登录、未签到、未改 Key。

## 10. 结论

1. 遗留兼容主体（旧 mode、旧 Cookie/`{cookie,userId}` 导入、旧系统令牌、旧 `stat`、旧 `sign_in`、旧缓存口径、旧字段迁移）**均有文档契约与回归测试支撑**，应 `KEEP_DATA_MIGRATION` / `KEEP_STILL_REACHABLE`，**不得删除**。
2. 确定性死代码只有 2 项：`isKnownSite`（`accounts.mjs:180`）与 `inputs.apiEndpoint` 死校验（`provider.mjs:45`）。
3. 下游“删除遗留死路径”任务应仅执行 SD-1、SD-2，并在删除后跑 `pnpm test`、`pnpm run check:package`、`pnpm run check:pack`；`AMBIGUOUS` 项须先取得 Lead 明确授权。

— 审计结束 —

---

# 附录 A — Second-pass：以「唯一上游 = 固定 anyrouter.top rc.52」为准的严格判定

- 任务：`task_mx3bkf5u17gqt0`（Second-pass audit: upstream-unreachable legacy runtime paths）
- 前提（更严格标准）：唯一受支持的站点上游是固定的 `https://anyrouter.top` 上的 New API `v1.0.0-rc.52` 部署（见 [`docs/validation/optimization-plan.md:140`](<../validation/optimization-plan.md>)）。**不存在“兼容旧后端”的部署**，因此“只有旧后端才有”的路由/认证运行时一律视为不可达（unreachable）。
- 本附录只追加文档，**未改任何源码**（本审计只写本文件）。注：工作区中 `lib/accounts.mjs`、`lib/provider.mjs` 的少量删除来自**并行实现任务**（对应正文 SD-1/SD-2），与本补充审计无关。
- 本附录用于**收紧**正文中 S2（旧 `sign_in`）与“旧系统令牌运行时”的判定；**账号记录解析仍按 `KEEP_DATA_MIGRATION` 保留**。
- 行号基于本次审计开始时的工作区快照。并行实现任务已删除正文 SD-1（`accounts.mjs` 末尾一行）与 SD-2（`provider.mjs` 原第 45 行），会令其后的 `provider.mjs` 行号整体 -1；**定位以函数/符号名为准**，行号仅作提示。

## A.1 rc.52 鉴权事实（决定不可达的关键证据）

rc.52 的 dashboard 鉴权**只看 `Authorization` 头，不读 Cookie**：

- `/tmp/anyrouter-rc52-auth.md:56-74` `authHelper` → `authenticateDashboardRequest` → `classifyDashboardCredential`。
- `:205-228` `classifyDashboardCredential` 第一行 `raw, ok := authorizationToken(c.GetHeader("Authorization"))`；无 `Authorization` 时返回 `dashboardCredentialUnmatched`，最终 `AUTH_UNAUTHORIZED`。全程**没有**读取 Cookie/session 的分支。
- `:390-392` 旧不透明系统令牌 → `ErrLegacyAccessTokenRetired` → `401 ACCESS_TOKEN_LEGACY_RETIRED`。
- `router/api-router.go`（本地副本 `/tmp/anyrouter-rc52-api-route.md`）：只有 `GET/POST /api/user/checkin`（L145–146），**无 `/api/user/sign_in`**（全文件 grep `sign_in` 为空）。

由此得到三条不可达事实：

| 旧运行时行为 | 在 rc.52 的结果 | 判定 |
| --- | --- | --- |
| `POST /api/user/sign_in` | 无路由 → 404（`siteFailure` 归为 `inactive`） | 不可达 |
| 仅带 Cookie + `New-Api-User`（无 `Authorization`） | `dashboardCredentialUnmatched` → 401 | 不可达（见 A.6） |
| `Authorization: <旧不透明系统令牌>` | 401 `ACCESS_TOKEN_LEGACY_RETIRED` | 不可达 |

## A.2 判定升级（相对正文第 4 节）

| 正文 ID | 原判定 | 严格判定 | 说明 |
| --- | --- | --- | --- |
| S2 旧 `/api/user/sign_in` POST | KEEP_STILL_REACHABLE | **SAFE_DELETE（运行时）** | rc.52 无此路由 |
| S3 旧奖励解析（`data.reward/credit`、文案正则） | KEEP_STILL_REACHABLE | **SAFE_DELETE（级联）** | 仅 legacy `sign_in` 会产出 `data` |
| P3 旧系统令牌（非 PAT + UID）运行时 | KEEP_STILL_REACHABLE | **SAFE_DELETE（运行时）** / 记录解析保留 | 旧令牌已退役 |
| A9 保存密码用于旧会话恢复 | KEEP_STILL_REACHABLE | **SAFE_DELETE（运行时）** / 记录解析保留 | 依赖旧 `sign_in` 恢复 |
| A1–A8、S8、`readAccount`/`MODES`/`legacyValue` 等 | KEEP_DATA_MIGRATION | **KEEP_DATA_MIGRATION（不变）** | 只读旧账号记录，必须保留 |
| U1 旧 `stat` 路径（非 Bearer） | KEEP_STILL_REACHABLE | 见 A.6：严格意义上同属不可达，但**不在本任务删除清单** | 需 Lead 另决 |

## A.3 精确 SAFE_DELETE 清单

### SD-A：旧 `sign_in` 运行时路径

| ID | 位置 | 现有代码/行为 | 处理 | 类型 |
| --- | --- | --- | --- | --- |
| A-1 | `lib/site-client.mjs:390` | `let path = "/api/user/sign_in", options = { operation };` | 旧默认路径删除；`path` 仅在 `browserToken` 分支为 `MODERN_CHECKIN_PATH`，非 browserToken 在 A-2 直接 `inactive`（不发请求） | code |
| A-2 | `lib/site-client.mjs:400-402` | `else if (!hasSession(current(), now(), ...)) throw ...` 旧 Cookie 预检 | 删除；改为 `if (!browserToken) throw new SiteError("inactive", "本站（rc.52）不提供 /api/user/sign_in；请用浏览器登录 JWT 或 PAT。")` | code |
| A-3 | `lib/site-client.mjs:403` | `const r = await requestRaw(path, { ...options, body: {} });` 为 modern/legacy 共用的单发 POST | **保留**；由 A-2 的 `if (!browserToken) throw` 保证它仅在 modern（`/api/user/checkin`）执行，非删除 | code |
| A-4 | `lib/site-client.mjs:413` | 共用返回 `{ success, message, data, cookies, sessionState, status }` | 保留返回结构；仅删除 legacy 专属 `data`/`cookies`/`sessionState`（modern 用不到），改为 `{ success, message, status }` | code |
| A-5 | `lib/site-client.mjs:431-433` | `direct = result.data?.reward ?? result.data?.credit`、`match` 文案正则、三目回退 | 删除 `direct`/`match`；`reward` 仅保留 `result.quotaAwarded !== undefined ? result.quotaAwarded / quotaPerUnit : NaN` | code |
| A-6 | `lib/provider.mjs:287-291` | `catch (error) { ... if (error.kind !== "credentials" || !account.password) throw error; await op.login(); await op.self(); }` 旧密码恢复 | 删除该 catch/重登；保留 `await op.self();`（现代签到仍需验身） | code |
| A-7 | `lib/provider.mjs:274` | 非 browserToken 文案 “签到需要本站有效会话或已保存本站密码” | 改为提示“旧版签到在 rc.52 不可用，请用浏览器登录 JWT” | 文案 |
| A-8 | `lib/provider.mjs:67` + `lib/accounts.mjs:139` | `checkinEnabled` 中 `inputs.savePassword==="yes"` 分支；保存 `password` | 新登录不再保存密码（`legacyPasswordLogin` 仍可取现代 Bearer）；旧记录中的 `password` **仍读取**（不删字段解析） | code（运行时/写入） |

需同步更新的测试（否则门禁失败；实现任务负责改断言，属预期范围内）：

- `test/checkin.test.mjs:67,103,125,244,254,269,278,295`（session/password 走 `sign_in`）
- `test/site-client.test.mjs:249-308`（`sign_in` 分类/单发/WAF）
- `test/account-lifecycle.test.mjs:49`（期望序列含 `/api/user/sign_in`）
- `test/host.integration.test.mjs:131,137,171,500`（宿主 `sign_in` 断言）
- `test/provider.test.mjs:204-216`（`savePassword` 保存密码语义）

需同步更新的文档：`README.md` 每日签到“旧版会话”段（97-104）、`DESIGN.md` §4、`docs/specs/runtime-contracts.md` §Login and check-in、`CHANGELOG.md`。

### SD-B：旧不透明系统令牌（`account.accessToken`，非 `nap_` PAT）运行时路径

| ID | 位置 | 现有代码/行为 | 处理 | 类型 |
| --- | --- | --- | --- | --- |
| B-1 | `lib/site-client.mjs:242` | `if (!anonymous && operation !== "每日签到" && account.accessToken) headers.set("authorization", account.accessToken);` | 删除：不再把旧令牌放进 `Authorization` | code |
| B-2 | `lib/site-client.mjs:298` | `self()` 允许 `!hasSession(...) && !account.accessToken` 继续 | 删除 `\|\| account.accessToken` 豁免；仅接受 Bearer/有效会话 | code |
| B-3 | `lib/site-client.mjs:282-283` | 远端 `ACCESS_TOKEN_LEGACY_RETIRED` → `reauthorize` 文案 | 改为 `self()` 前的**本地** guard 复用同一文案：若 `account.accessToken && !isConsolePat(account.accessToken)` 直接 `throw SiteError("reauthorize", "站点已停用旧版系统令牌，请改用 nap_ PAT 或浏览器登录")`，不联网 | code |
| B-4 | `lib/accounts.mjs:114` | `accountCapabilities.usage` 末尾 `... : session \|\| account.accessToken` | 删除 `\|\| account.accessToken`（旧令牌账号 `usage:false`；记录仍可读） | code |
| B-5 | `lib/provider.mjs:30-32,48-59,64` | PAT 入口同时接受旧系统令牌（非 PAT 要求 `userId`；`systemToken` 写入 `accessToken`） | 入口仅接受 `nap_` PAT；非 PAT 令牌**本地拒绝**并提示迁移；`accessToken` 字段恒为空（PAT 走 `browserAccessToken`） | code |
| B-6 | `lib/provider.mjs:31,183` | “控制台 PAT（nap_ 开头）或旧版系统令牌”“兼容旧版系统令牌” | 文案改为 PAT 专用（保留旧账号可读说明） | 文案 |
| B-7 | `lib/provider.mjs:257` | “站外用量需要有效本站会话或系统访问令牌” | 删除“或系统访问令牌” | 文案 |

需同步更新的测试：`test/access-token-pat.test.mjs:98-122`（旧令牌退役/UID）、`test/provider.test.mjs:236-245`（旧令牌请求头）、`test/site-client.test.mjs:139,467,488`（旧令牌 self/usage）、`test/accounts.test.mjs:192-193`（`access-token` 账号 `usage` 期望由 `true` 变 `false`）。

需同步更新的文档：`README.md` PAT 段“旧版系统令牌仍从 PAT 入口输入…”、`DESIGN.md` §2 “Old raw system tokens still require UID and the legacy request headers”、`docs/specs/runtime-contracts.md` 同句、`CHANGELOG.md`。

## A.4 迁移行为（严格标准下）

### A.4.1 旧 `sign_in`

- **记录解析保留**：旧 Cookie/密码账号仍由 `readAccount` 正常读出（`MODES`/`sessionState`/`cookie`/`password` 字段保留，见 A.5）。
- **运行时**：`auth.checkin` 对非 `browserAccessToken` 账号**不再发送任何 POST**，返回确定性的 `outcome:"inactive"`（或 `ineligible`），`message` 指引“请用浏览器登录后导入 `/api/user/self` 的 JWT”。`lastCheckin`/`lastCheckinDay` 不变，**不伪造奖励**，不重登、不刷新 Cookie。
- **保存密码**：不再用于后台签到恢复；新登录不再保存密码。用户需重新用浏览器登录取得 JWT（或改用 PAT 读用量）。模型 Key 不受影响。
- **Cookie→Bearer**：旧 Cookie 无法转换为新版 Bearer（`README.md:86` 已声明），需重新导出 `self` 请求。

### A.4.2 旧不透明系统令牌

- **记录解析保留**：`readAccount` 仍读 `accessToken` 与 `mode:"access-token"`（`accounts.mjs:59,60,85`）；`saveAccount`/`credentialSnapshot` 的旧别名字段清理保留（`accounts.mjs:144-149,167`）。
- **运行时**：不再发送旧令牌；`usage`/`calls`/`checkin`/`self` 对旧令牌账号直接返回 `reauthorize`/`unavailable`（“旧版系统令牌已退役（`ACCESS_TOKEN_LEGACY_RETIRED`），请改用 `nap_` PAT 或浏览器登录”），**无网络请求**。`accountCapabilities.usage` 对旧令牌账号为 `false`。
- **输入**：PAT 入口仅接受 `nap_` 令牌；opaque 旧令牌在本地拒绝并提示迁移，**不自动转换**凭据。
- **模型 Key**：独立保留，`inference` 能力不受影响。

## A.5 必须保留的账号记录解析（KEEP_DATA_MIGRATION，不随本次删除）

- `lib/accounts.mjs:9` `MODES`（含 `github`/`linuxdo`/`legacy-session`/`access-token`）
- `lib/accounts.mjs:40,55` `legacyValue()`、`:45` `savedState` 的 schema/mode 校验
- `lib/accounts.mjs:59` `accessToken` 读取、`:85` 写回对象字段
- `lib/accounts.mjs:57-58,84,95` `password`/`session`/`sessionState` 读取
- `lib/accounts.mjs:61-63` `site`/`siteURL`、`:64-65,77-78` `endpoint`/`apiEndpoint`/`apiBase`、`:82` `email`/`label`、`:86` `headers`
- `lib/accounts.mjs:144-149,167` 旧凭据别名清理与 `credentialSnapshot` 旧字段
- `lib/provider.mjs:40-41` 绑定 `usagePat` 的读取/校验
- `lib/site-client.mjs:106-158` `parseSessionHandoff` 旧 `{cookie,userId}`/Cookie 解析（**解析保留**；其 Cookie 认证运行时见 A.6）

原则：**只删运行时使用，不删读取/解析、不改写或迁移用户已有记录、不自动删除字段。**

## A.6 额外严格发现（超出本任务删除清单，需 Lead 另决）

rc.52 的全部 dashboard 路由（`/api/user/self`、`/api/log/self`、`/api/log/self/stat` 等）都经 `authHelper` → `classifyDashboardCredential`，**仅接受 `Authorization` Bearer**、不读 Cookie。因此**纯旧 Cookie / 旧密码（无 Bearer）账号的 `self`/`usage`/`stat`/`checkin` 运行时同样不可达**。本任务验收只点名“旧 `sign_in` 与旧系统令牌”，故此处**只记录、不列入删除清单**，以免越权删除。建议另立决策（可编号 SD-C）后再动：删除 `site-client.mjs` 非 Bearer 的 Cookie 发送/`hasSession` 分支与 `usage.mjs` 旧 `stat` 优先路径，同时保留 A.5 的解析。

## A.7 验证与边界

- 本附录为文档追加，**无源码改动**；删除项由下游实现任务执行并跑 `pnpm test`、`pnpm run check:package`、`pnpm run check:pack`（删除后测试需按 A.3 更新，属预期）。
- 严格标准的证据来自 rc.52 源码副本 `/tmp/anyrouter-rc52-auth.md`、`/tmp/anyrouter-rc52-api-route.md` 与 GitHub 交叉核对；rc.52 为当前唯一部署（`optimization-plan.md:140`）。
- 未做 live 请求/登录/签到/Key 改动。
- 若后续出现非 rc.52 后端，本附录结论失效，应回退到正文的 KEEP_STILL_REACHABLE 判定。

— 补充审计结束 —
