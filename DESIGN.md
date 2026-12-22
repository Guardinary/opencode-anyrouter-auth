# AnyRouter PAT-only provider: implementation contract

本文件描述 **PAT-only 主分支**的实际契约。OAuth/密码登录、独立浏览器回调与 RT 续期实现归档在 `archive/oauth-login`，不参与本分支的构建与发布。

## 1. 归属与边界

Magpie 负责账号文件、账号选择、路由／故障转移、并发上限、签到调度和展示。插件只服务 `anyrouter`，没有后台代理、心跳、账号池或推理重试引擎。站点 origin 固定为 `https://anyrouter.top`。

| 模块 | 职责 |
| --- | --- |
| [入口](<index.mjs>) | Magpie `{id, server}` 导出；组装 hooks |
| [provider](<lib/provider.mjs>) | 组装配置、选项、账号操作、catalog 与模型客户端 |
| [login methods](<lib/login-methods.mjs>) | 唯一 PAT 入口：提示、身份核验、可选模型 Key 导入与保存形状 |
| [accounts](<lib/accounts.mjs>) | schema 2 编解码、PAT 能力、UID 与凭据快照 |
| [account operations](<lib/account-operations.mjs>) | UID 队列、保存竞争保护、签到状态补丁 |
| [site client](<lib/site-client.mjs>) | 站点传输、PAT 白名单、共享冷却、临时 WAF Cookie 与签到/Key 接口 |
| [site response](<lib/site-response.mjs>) | 有界 UTF-8/gzip 读取、SiteError、错误分类与固定 WAF 数学算法 |
| [model client](<lib/model-client.mjs>) | loader、模型目标/账号守卫、兼容预处理与单次 fetch |
| [inference relay](<lib/inference-relay.mjs>) | 本地 UID 规则、生成操作匹配与独立认证请求重建 |
| [usage](<lib/usage.mjs>) / [usage cache](<lib/usage-cache.mjs>) | 北京时间和消费日志汇总；短缓存与并发合并 |
| [external calls](<lib/external-calls.mjs>) | 无模型 Key PAT 账号的完整有界日志分页 |
| [request](<lib/request.mjs>) / [response](<lib/response.mjs>) | 请求历史、词表、响应诊断与字节回放 |
| [safety](<lib/safety.mjs>) | origin／路径、ID／Key、deadline 和文本脱敏 |

KISS/YAGNI：只有一个登录入口，不保留 OAuth 工厂、事件总线或浏览器依赖。DRY：所有站点请求共用同一 Site Client；模型请求共用同一 Model Client。SOLID：登录、模型请求、站点解码和账号协调各自单一职责，通过明确函数/对象协作。

## 2. PAT 登录

唯一入口为 `PAT 连接`，返回 `method:auto`；没有密码、LinuxDO、GitHub 或原生 API-Key 登录入口。表单：

- `accessToken`：必须是 `nap_` 开头的 PAT。
- `importModelKey`：不自动导入 / 自动导入唯一候选 / 指定 Key ID。
- `modelKey`：可选已有完整模型 Key；与自动导入互斥。
- `keyId`：仅在指定导入时出现。

流程：用 PAT 打开站点会话并访问 `/api/user/self`，校验 UID；可选读取本人一个完整模型 Key；保存为 schema 2 的 `mode:"access-token"` 记录。PAT 不写入模型位置，模型 Key 不写入站点凭据。登录不触发签到，不把登录成功当作奖励到账。

站点请求仅接受 Authorization Bearer PAT；没有 Cookie、密码或旧系统令牌回退。旧 OAuth/密码、`session`/`legacy-session` 记录本地拒绝并提示重新连接。原生 `type:"api"` 模型 Key 记录仍可用于推理，但无站点能力。

## 3. 凭据与账号

保留外层 schema 2；每次新登录生成 `loginGeneration`。宿主模型 Key 保存在原生 `key` 或 OAuth 记录的 `access`。refresh 只保存 PAT 状态与业务字段，不保存 Cookie jar、密码、旧系统令牌或 OAuth 登录状态。

`lastCheckinDay`、`lastCheckin`、`username`、`email` 可由业务操作补丁；其他字段不得修改。账号写入不是跨进程原子 CAS，队列只保护本插件自己的状态转换。

## 4. 签到与站点 HTTP

登录不等于签到。`auth.checkin` 对 PAT 先校验 `/api/user/self` 的 UID，再读取 `/api/user/checkin`；只有站点确认已开启且尚未签到时提交一次同路径 POST。PAT 需要 `wallet:read`/`wallet:write`；缺任一 scope 明确失败，不提交部分签到。已有今日成功记录不重复提交。

所有 POST 单次发送，不重放；只读 GET 仅对已知 `arg1` 挑战最多重试一次。未知挑战和 CAPTCHA 交还用户，不执行远端 JavaScript。站点 429/明确限流对所有控制台账号和匿名价格共享冷却；不阻断模型推理。错误分类合并已知文本字段 `message_key` 与 `message`，忽略非文本值，不让通用消息掩盖验证码或权限错误。PAT 操作内接收三种已知 edge Cookie，作用域与固定期限仍由唯一 Cookie 模块校验；操作结束丢弃，不持久化或跨账号共享。

WAF/验证码退避按凭据摘要与接口隔离 10 分钟，固定首次失败期限，不存 Cookie 或原始秘密；日志挑战不阻断签到，换 PAT/重新连接获得独立范围。15 秒新鲜用量缓存不变，退避期间最多展示 5 分钟内的标记历史，删除数值路由余额。

## 5. 模型请求

模型请求只使用模型 Key，按协议选择 SDK 与官方路径；不携带 PAT、Cookie 或 `New-Api-User`。loader 对站点账号缺 Key 在本地返回 `anyrouter_missing_api_key`；账户变化返回 409；每次请求最多一次上游 fetch，诊断不重试。

只有 `inference-relay === true` 时，才对已有推理权限的 PAT 账号检查本地 UID 规则。先验证官方入口并运行原有适配，再复核官方目标。原始与适配后路径必须表示同一生成 POST，允许 Gemini 版本归一化；模型详情、计数、压缩和站点操作不参与。命中后只复制协议允许的请求头、适配后的正文和取消信号，使用专用 Key 与 `credentials: "omit"` 重建请求。发送前再次检查账号和开关，沿用同一处 `fetch` 与手动重定向策略。专用 Key 仅加入本次诊断脱敏上下文，不写回账号。

反代响应的认证失败属于独立 Key：插件对每个反代响应设置 `x-magpie-sign-in: kept`（覆盖代理同名头，位于诊断开关之前），保留状态码、正文和流；官方账号登录状态不变。

原生 Gemini 使用 Antigravity CLI 身份（独立 `send-antigravity-headers` 开关；`send-codex-headers` 仅控制 Responses），cc-format 默认走 Messages；Schema 数值修复只触及已知工具和结构化输出路径，保持 4 MiB/2 秒、深度/节点限制，不改签名或内容字段。Responses 可内联完整自定义工具，纯服务端引用禁止内联；compact 不注入 store，非 strict 工具 required 清理不碰动态/组合 Schema。

明确的 401 客户端标识拒接转为保留登录的 400，真实鉴权/业务错误仍原样保留。瞬态诊断中的字节上限误导词移至脱敏、有界响应头，防止宿主将 503/429 错判为 413；不改正常响应，不增加重试或完整流缓冲。

## 6. 验证

离线门禁覆盖 PAT 登录、余额/今日/站外、签到、Key 导入、模型路由、请求/响应边界和安装包图。真实 PAT、签到、模型计费请求需要用户明确授权后执行；离线夹具不能替代线上验证。归档分支保留 OAuth/密码历史的完整验证记录。
