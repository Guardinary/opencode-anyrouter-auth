# Changelog

本文件记录 `opencode-anyrouter-auth` 的版本变更。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## [Unreleased]

- PAT 现在可直接签到：需要 `wallet:read`（读取签到状态）和 `wallet:write`（提交签到）。OAuth/密码账号绑定的 PAT 优先用于签到，仅当 PAT 明确缺少 wallet scope 时回退登录 JWT；网络或凭据失败不静默回退。余额、今日消耗、站外同步和已有 Key 导入继续使用 PAT 路径。
- 按职责拆分 Provider 的登录编排与模型客户端、站点响应解码和独立 RT 管理；保留公开入口、五种登录和所有安全/业务契约，不增加依赖或功能开关。
- 修复 OAuth CDP 写管道断连导致未处理异常的问题；登录核验结束和刷新请求发送前重新检查 RT 有效期，过期不报成功或发请求。业务保存不再回灌已移除的 `siteHeaders`/`endpoint`/`apiEndpoint` 字段。
- 密码、LinuxDO、GitHub 三种登录统一以取得 RT 为成功条件；密码登录缺少有效 `new_api_refresh`/SID 时直接失败，不再保留短期会话。
- 登录菜单改为五个独立入口：AnyRouter 账号密码、LinuxDO 登录、GitHub 登录、PAT 连接、模型 API Key。密码登录不再需要 `legacyPasswordLogin` 开关，始终显示；GitHub/LinuxDO 继续使用独立临时浏览器与 RT 续期。
- 移除账户级自定义请求头与账户附属字段：删除 `customHeaders`/`inferenceHeaders` 的 `account.headers` 覆盖、`accountFromInputs` 的 `inputs.headers`、账户 `label` 与账户级 `retryAfterSeconds` 的读取/持久化；这些旧字段在旧扁平记录中按下线格式拒绝。原生 `type:"api"` 模型 Key、OAuth/PAT/密码登录、签到与 `send-codex-headers`/`claude-code-compat` 兼容头不变。
- 移除剩余 legacy 字段回退与死 metadata 兼容：`type:"api"` 仅保留原生 `auth.key`，不再从 top-level/metadata 读取 `username/password/session/accessToken/endpoint/apiEndpoint/site/siteURL/siteHeaders/headers/email`；删除账户 `accessToken`、已保存 `password`、`endpoint`/`apiEndpoint`(`apiEndpointChoice`/`API_ENDPOINTS`)、`siteHeaders`(`safeSiteHeaders`/`SITE_HEADER_NAMES`)、`siteChoice` 与 `credentialSnapshot` 旧字段哈希。旧扁平/metadata 记录读取时本地报「已下线的旧格式」、零网络，不静默转空账号。原生模型 Key、OAuth/PAT/密码登录与签到不变。

- 彻底下线旧版 `session`/`legacy-session` 账号模式与本站 Cookie 持久化：宿主 `refresh` 不再写 `sessionState`，旧这类记录（含仅有 session/cookie 的扁平记录）读取时本地返回重新登录提示、不联网、不静默转空账号。OAuth 握手期的 WAF/edge Cookie 改为纯内存临时状态，GitHub/LinuxDO OAuth+RT、PAT、模型 Key、密码登录与签到行为不变。

- 移除「复制已有浏览器会话（短期，不续期）」交接入口：删除 `loginFlow=handoff` 选项、`method:code` 的人工 cURL/Bearer JSON 与旧 `{cookie,userId}` 粘贴路径及其解析运行时。改用独立可续期的 GitHub/LinuxDO 或密码登录，另可用 PAT 或模型 API Key。旧 `session`/`legacy-session` 账号不再支持；升级需重新连接，不自动改写宿主记录。
- 官网登录增加 GitHub/LinuxDO 独立可续期会话选项：临时 Chrome/Edge 窗口在官网自动换码前截获回调，插件校验 state 并单次兑换自己的 JWT/RT，不复制主浏览器登录凭据。仅使用已安装浏览器，不自动安装依赖；远程无可见浏览器的部署可继续用 PAT。
- 密码登录可保留自己创建的独立续期会话：JWT 到期后按需使用官方 refresh 接口，保存轮换后的 RT，不保存密码，也不接管主浏览器 Cookie。绑定 PAT 的用量查询不消耗登录 RT；网络不确定或保存失败不重用旧 RT，需重新登录。模型 Key 不受影响。

## [0.2.7] — 2026-12-01（旧运行时清理与响应兼容）

- 修复 [#1](<https://github.com/Guardinary/opencode-anyrouter-auth/issues/1>)：宿主遗漏 `Content-Encoding` 时仍能有界解压控制台 gzip 响应，避免把 WAF 响应解码失败误报为代理或网络问题。压缩体与解压后正文共用同一大小上限，限流和签到请求规则不变。
- Codex 兼容不再默认注入 `stream: true`；由调用方决定是否流式，Magpie 的原生流式开关是否显示仍由宿主决定。
- 以「唯一上游 = anyrouter.top New API v1.0.0-rc.52」为准，移除上游不存在的旧运行时：旧 `/api/user/sign_in` 签到、旧不透明系统令牌请求、旧 Cookie／密码站点鉴权、旧 `/api/log/self/stat` 今日消耗路径，以及仅由旧账号可达的旧 Key 发现与旧站外同步口径。
- 旧账号记录仍可解析，但站点读写与签到本地返回迁移提示、零网络请求；请用浏览器登录 Bearer 或 `nap_` PAT。现代浏览器 JWT／PAT／模型 Key 行为不变。
- 移除残留死代码：同 Key 观察 journal（`lib/call-journal.mjs`）、`site-external-same-key` 开关、高级 `externalUsageKeyIds` 白名单与旧版外部调用缓存口径。站外同步只保留现代无模型 Key 账号的自动日志同步，行为不变。

## [0.2.6] — 2026-11-30（登录精简与签到修复）

- 默认登录菜单精简为官网登录、PAT 和模型 Key。合并 GitHub／LinuxDO 交接，移除邮箱、请求头和保存密码的表单项；PAT 指定 Key ID 作为高级分支。保留手填模型 Key 与旧账号兼容。
- 浏览器会话交接支持从 AnyRouter 仪表盘带时间参数的 `self?...` cURL 提取登录 Bearer，再单独核对账号，无需专门找到个人资料请求。
- 官网浏览器登录为推荐入口，不新增 Passkey 专用流程。PAT 快捷入口可显式授权导入已有模型 Key；浏览器或密码登录可选绑定同 UID 的 PAT 查询用量，不替代签到会话。
- 修复新增新版只读账号时覆盖同 UID 推理账号的问题。模型测试和对话继续使用独立模型 Key，PAT 不作推理凭据。
- 恢复新版控制台的独立签到：使用有效登录 Bearer 先核对本人及签到状态，必要时只发送一次签到 POST；PAT 仍只读。旧版 Cookie 签到保留，登录成功不冒充签到成功。

## [0.2.5] — 2026-11-29（新版控制台兼容与用量同步）

- 跟进 AnyRouter 新版控制台：支持导入 `/api/user/self` 的短期 Bearer、使用最小权限 PAT，以及在站点明确允许时用密码显式登录。以本站 `self` 验证 UID，不保存新版登录密码或刷新 Cookie；浏览器 JWT 到期不再读取或复用额度，不影响独立模型 Key。保留旧 Cookie／系统令牌兼容。
- 新版今日消耗通过有界日志分页汇总，PAT 账号默认开启，可单独关闭，仍遵守站点限流；无模型 Key 的新版账号可显式开启站外同步，使用稳定请求标识去重并兼容非 Claude 缓存写入。已有游标最多补查 7 天，全部时间段共用 20 页上限，失败不导入部分记录。带 Key 的新版账号暂不启用站外同步或自动发现。
- 明确新版 AnyRouter 正常登录即触发登录奖励，不要求额外重登或独立签到；插件不为新版账号后台登录、签到或推断奖励到账。

- 修复 HTTP200 SSE 头下完整 JSON 错误被当作流原样放行的诊断缺口；只在有界 EOF、明确错误且无语义输出时转换。负载上限显示在主错误文案，真实 HTTP500 保留状态；真正空回、未知／截断数据不猜成限流，不重试模型请求。

## [0.2.4] — 2026-11-26（额度与站外同步体验优化）

- 额度默认只查余额／累计消耗，今日统计改为 GUI 显式开关；限流不再继续日志回退。
- 同凭据并发额度读取合并，调用者独立取消；成功结果缓存 60 秒并显示真实采样时间。冷却时的过期余额仅作有界历史文本，不返回路由钱包；凭据／登录代次、Cookie 到期和今日跨日保持隔离。
- 控制台各账号与匿名价格共享至少 60 秒的限流冷却，尊重有界 `Retry-After`；不重试限流挑战、不等待已知限流响应正文，也不阻断模型推理或借此密码续登。

- 匿名价格成功样本缓存 15 分钟并合并并发读取；失败／无效响应短暂停止重复读取，不复用到期报价、不缓存账号模型权限。已知 WAF／404／405 统计路径仅跳过 15 分钟，完整日志验证保持不变。

- 增加默认关闭的 GUI 站外同步：只读识别并排除当前 Key，余额专用账号可读全部完整日志；无需外部 Key ID。高级白名单继续优先，明确警告其他 Magpie 账号／设备仍可能造成重复计账；识别失败不猜测来源。
- 增加默认关闭的同 Key 尽力匹配，按有界本地模型/token/时间指纹排除互相唯一匹配；不回补追踪前历史、不宣称精确来源，明确警告重启／未知用量／相似请求的重复或漏记风险。被动观察保持响应字节、背压和取消，不持久化正文或增加模型请求。

## [0.2.3] — 2026-11-26（诊断、计价与站外同步）

- 增加 Gemini 4 Carbon／Neon 友好名称和核实后的声明能力／上限；声明不保证上游容量。
- 规范化原生 v1／末尾斜杠路径，精确放行 `countTokens`；拒绝缺少有效 `totalTokens` 的成功响应，不估算、不重试。移除确认未引用的旧协议辅助代码。
- 增加 Google RESOURCE_EXHAUSTED／UNAVAILABLE、中文负载上限和 HTTP500／503 的保守诊断；余额／配额／权限业务错误优先，部分／签名输出保持原样，生成原生错误符合 Google SDK 格式。
- 保留明确用户 `cost`；通过 `provider.anyrouter.pricingGroup` 明确选择公开计价分组后，可映射 AnyRouter USD／百万 token 报价。不把未知分组／缓存／按次计费或溢出／下溢价格当成免费，不继承厂商价格或猜测 `rate`。

- 增加默认关闭的 `auth.calls` 站外用量同步：仅导入明确声明的外部专用 Key ID；校验本人 UID、当前模型 Key 差异、稳定日志 ID、缓存拆分和完整有界分页。失败不返回部分列表或推进游标，不导出日志正文／秘密；不支持同 Key 流量的自动来源区分。

## [0.2.2] — 2026-11-26（Gemini 原生协议修复）

- 修复 Gemini 被误分派到 Responses 的 404：默认使用 `@ai-sdk/google` 和官方 `/v1beta`，保留用户 SDK 及已识别端点元数据优先级。
- 放行精确的 `generateContent`／`streamGenerateContent` 原生路径，使用所选账号的 Google Key，清除 URL query Key，保留签名正文；仍拒绝外域、未知动作和凭据重定向，不重试或换协议重放。
- 配置／运行时／预览／失败兜底的 Gemini SDK 和 base 一致；模型发现仍读取 `/v1/models`。新增模型、loader 和隔离真实 Magpie 宿主回归。
- 用户授权的最小真实验证：`gemini-4-neon` 经修复 loader 返回 200 SSE 和 `STOP`；carbon 原生接口报告负载上限，2.5-pro 原生接口仍 404。后两项不宣称线上可用；不修改账号配置或轮换 Key。
- 升级后重新获取模型；手工固定旧 Responses SDK 的模型需恢复默认或切换 Google。无需重新登录。

## [0.2.1] — 2026-11-25（GitHub Release；不发布同名 npm 包）

独立发布仓库为 `Guardinary/opencode-anyrouter-auth`，根目录包含可直接加载的源码入口。`magpie-plugin` topic 用于非官方 GitHub 发现，不代表官方推荐列表收录；2026-11-24 的加固验收记录保留为历史证据。

### 安全与正确性修复

- 完全移除远端 JS／VM 执行，只解析唯一已知 40-hex arg1并用本地固定算法计算；GET 最多重试一次，密码认证和签到 POST 均不重放。
- 引入 `tough-cookie` 6 的作用域 jar、固定期限、删除／前缀验证；保留 schema 2，新增 versioned sessionState 和 loginGeneration，损坏新状态不回退旧 Cookie。
- 同 UID 站点操作排队，使用预检轮换 Cookie；检测换登录／退出，保存最新宿主字段。保存失败只尝试一次，已确认 POST 成功不变成重试失败；跨午夜按确认日记录。
- 新增已有 Key ID 的只读选择，拒绝歧义、掩码、过期、耗尽和身份不符的 Key。无 Key 账号不宣告推理模型，不向上游发送占位符。
- 显式区分 config／runtime 模型对象，修正 GPT SDK 被宿主默认覆盖及能力 false／图片／输出丢失；成功账号列表（包括空列表）是权威。
- Claude／Codex 客户端开关独立；在最终 fetch 校验官方目的地／路径并阻止凭据重定向。
- 保留部分／未知／签名／加密输出及非法 UTF-8 原始字节；空前导与空完成必须证明字段形状和全零用量。新生成的诊断对已知凭据脱敏，并移除失效摘要头。
- 有损清理后验证工具调用／结果配对，不发送孤立结果；未知 Codex 数据不改成普通消息。
- 统一数值与文本的换算率；非常规率最多 18 位截断，合法率不会隐藏非零单 quota；重复／不完整／错误用户日志不发布部分汇总。控制台会话失效不禁用独立模型 Key。

### 工程与文档

- 本地文件夹安装现在必须明确安装锁定依赖；不依赖 postinstall。
- 运行时发布白名单仅含 `.mjs`，排除本地私有词表。校正复用代码的 MIT 版权通知和来源说明。
- 三项 opt-in 宿主／真实 CLI 测试验证测试自有 HOME 与 loopback preload 标记，不再把假 Key 发往真实站点；旧沙箱脚本改为委托同一实现。
- Node 26.5.0、Bun 1.4.5 及 Magpie 0.1.4720 隔离验收通过；最低 Node 声明 20.3.0，其他矩阵配置不作为已运行证明。
- 原版 OpenCode 的加载器和 Magpie 专有 hooks 未独立验收；发布、生产安装、真实奖励与上游模型可用性不是本次离线验收结果。

## [0.2.0] - 2026-11-22

> 以下是早期开发快照的历史记录，不是当前安全契约，也不证明该版本已在 npm 发布。其中远端 VM、POST 重放、无依赖和模型形状等问题由 0.2.1 修复；请勿据此恢复旧实现。

首个面向 AnyRouter（anyrouter.top）的完整 magpie 供应商版本。相对 0.1.0 基线，站点契约、模型协议与账号模型都被重写。

### 新增

- **六种登录入口**：账号密码（可选保存密码用于签到）、GitHub 浏览器交接、LinuxDO 浏览器交接、浏览器会话（WAF/JS 盾入口）、系统访问令牌（余额，不签到）、模型 API Key（仅推理）。
- **独立的每日签到**：`auth.checkin` 先只读 `GET /api/user/self` 预热并校验 UID，再发唯一一次 `POST /api/user/sign_in`；北京时间按日去重，`failed` 不写完成标记，当天可重试。
- **余额与消耗**：钱包余额（`quota`）、累计消耗（`used_quota`）、北京时间今日消耗（`/api/log/self/stat`，被路径级 WAF 拦截时回退 `/api/log/self` 分页求和）。
- **多协议模型供应商**：Claude 走 Anthropic Messages（`/v1/messages?beta=true`），GPT/Gemini 走 OpenAI Responses（`/v1/responses`）；一个 provider 内按模型分派。
- **模型目录**：账号 `GET /v1/models` 优先，`/api/pricing` 与 models.dev 只补充元数据；内置 16 个公开模型作为登录前的兜底展示列表；不默认启用任何模型。
- **客户端形态兼容**：Claude Code（system 块、`metadata.user_id`、`context_management`、`anthropic-beta`、`x-app`、`x-claude-code-session-id`）与 Codex Responses Lite（`originator`、`prompt_cache_key`、`client_metadata`、`include`、`store:false`）。
- **请求保护**：有界 JSON/SSE 早期错误诊断（保留上游状态、错误码、`Retry-After`，不重试）、Responses 历史内联、可选的有损会话清理。
- **本地文字替换**：`lib/content-filter.local.json` 字面量词表，保护 Markdown 代码、工具数据与不透明历史；文件损坏时失败关闭。
- **WAF 处理**：识别 `http_custom`（JS 挑战）、`http_ratelimit`（限流）、`http_security_level_rule`（路径规则）与未知 HTML；只执行站点自己的内联挑战脚本（≤128 KiB、≤1 s、无网络/文件/进程），且只对 GET 重试一次。
- `SECURITY.md`、`CHANGELOG.md`、`content-filter.example.json`、`.gitignore` 与 GitHub Actions CI（Node 20/22/24 矩阵 + `npm test` + `npm pack --dry-run`）。
- `package.json` 增加 `engines.node >= 20`、`magpie.name`/`summary`/`icon`/`maxConcurrency`/`options`，`files` 覆盖全部运行时模块与文档。

### 修复（相对 0.1.0）

- **签到 POST 不再被 WAF 重放**：挑战求解只允许发生在 GET（以及登录这类尚未产生副作用的 POST）上；`sign_in` 的 POST 即使返回可解挑战也绝不重发。
- **签到先校验账号身份**：密码模式改为 `status → login → self → sign_in`，会话模式为 `self → sign_in`，UID 不一致时不发 POST、不覆盖凭据。
- **签到结果严格分类**：`success` 必须是布尔；空成功消息视为 `done`；`success:"true"`、`{}`、`[]` 等畸形响一律 `failed`；401/403 → `ineligible`，404/405 → `inactive`，429/5xx → `failed`。
- **余额不再伪造零**：缺少 `quota`/`used_quota`、非安全整数、`success:false` 显示“不可用”，只有明确 `0` 才显示 `$0.00`。
- **今日消耗回退**：统计接口被路径级 WAF 拦截时自动改走消费日志分页；分页总数不一致、提前结束、超过 2000 条都判不可用，绝不显示部分值。
- **凭据隔离**：站点 `Cookie`、`New-Api-User`、系统令牌、密码永不进入模型请求；模型请求只带模型 key。
- **账号切换保护**：loader 在请求期间检测到账号变化时返回 409 `anyrouter_account_changed`，避免把请求发给错误的账号。
- **缺失模型 key 本地拒绝**：返回 400 `anyrouter_missing_api_key`，不向 AnyRouter 发请求。
- **来源绑定**：站点地址被改成非 `anyrouter.top` 时拒绝发送凭据。
- **移除不可用的备用端点**：`https://a-ocnfniawgw.cn-shanghai.fcapp.run` 实测 `403 AccessDenied: Current user is in debt.`，不再作为可选 API 端点。
- **移除内部重试引擎**：模型请求不再在插件内自动重试；429/5xx/账号故障转移交给 magpie 网关，避免重复计费与重复工具副作用。
- **文档与实现对齐**：README/DESIGN 中的请求序列、签到前置校验、API 端点与协议表均按当前源码重写。

### 变更

- 包版本 `0.1.0` → `0.2.0`；`package.json` 描述改为 AnyRouter provider 定位。
- 默认 provider：`npm: "@ai-sdk/anthropic"`、`api: "https://anyrouter.top/v1"`、16 个兜底模型。
- Provider 开关改为六个：`send-codex-headers`、`claude-code-compat`、`portable-responses`、`text-filter`、`codex-session-repair`、`request-diagnostics`。
- 插件级 JSON 选项：`quotaPerUnit`、`retryAfterSeconds`、`siteTimeoutMs`（`package.json` 的 `magpie.options` 只是建议值，插件内部有同样的默认值）。
- 测试脚本统一为 `node --test --test-concurrency=1 test/*.test.mjs`（Node 内置 test runner，无第三方依赖）。

### 移除

- 旧的 `fcapp.run` 模型 API 端点选择（实测 403）。
- 插件内部的自动重试与保活/心跳过滤器（只保留有界错误诊断，不重试、不注入心跳）。
- 通用 Responses 入口 `generic.mjs` 及其过滤器模块（本包只服务 AnyRouter）。
- 未引入 AgentRouter 参考仓库里的 GitHub Cookie 签到、`local-checkin.mjs` 本地 CLI 与 `windows-acl.mjs`（AnyRouter 不需要它们）。

### 已知问题

- Claude 模型在真实站点可能返回 429/503/520（客户端形态校验）；插件已补齐兼容层，但不能保证站点策略不变。
- LinuxDO 自动 OAuth 子路径不可行（回调页会立即消费 code），只支持浏览器交接。
- 真实账号的密码/GitHub/LinuxDO/签到端到端验证尚未完成（见 `DESIGN.md` 的 Release gates）。

## [0.1.0] - 2026-11-18

基线版本（`roiding/opencode-anyrouter-auth`）。

- AnyRouter 账号登录（密码 / GitHub / LinuxDO / 浏览器会话 / 系统访问令牌 / 模型 API Key）。
- 单窗口余额、独立签到、按账号模型目录、四种协议请求保护、WAF 隔离 VM。
- 已知问题：签到 POST 可能被 WAF 重放；签到未做只读预检；余额只有单窗口且 `Math.max(0, …)` 截断负值；默认启用带 8 次内部重试的过滤器；`package.json` 无 `engines`/`magpie.summary`。
