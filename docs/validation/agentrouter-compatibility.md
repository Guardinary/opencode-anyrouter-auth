# AgentRouter 0.1.14–0.1.19 兼容吸收

本轮将已核验的错误、请求与 WAF 行为接入 AnyRouter PAT-only：不增加模型校验、面板、自动重试或跨操作 Cookie 状态；不改变 15 秒新鲜缓存及 4 MiB/2 秒请求检查边界。

## 实现

- [响应诊断](<../../lib/response.mjs>)：明确的客户端身份 401 转为保留登录的 400；真实鉴权标签、业务原因和语义输出优先。已确认瞬态错误的 body-cap 误导文本先脱敏，最多 256 codepoints 编码到诊断头；保留真实状态、上游等待和 Unicode。
- [请求兼容](<../../lib/request.mjs>)：完整自定义工具与 additional_tools 内联，纯 `{id}` 服务端引用不拆；compact 不注入 store。非 strict 工具只清理非动态、非组合属性表中的 required；Gemini 只处理已知 Schema 数值约束，不遍历内容/签名/数据字段，超深/超预算不返回半份修改。
- [客户端头](<../../lib/headers.mjs>)：原生 Gemini 使用 Antigravity CLI；cc-format 默认走 Anthropic，并排除显式原生 cc-format 的 Antigravity 注入。`send-codex-headers` 只控制 Responses，新增 `send-antigravity-headers` 只控制原生 Gemini，二者默认开启、互不影响。
- [站点请求](<../../lib/site-client.mjs>)：WAF/验证码退避按凭据/generation/接口 SHA-256 隔离，最多 64 条、首次失败后十分钟；不同接口、账号和重新连接不互相阻断。只显示五分钟内的标记历史，不提供数值型路由余额，不保存 Cookie。

## 核验与取舍

参考为 AgentRouter `0c25582`（0.1.19 后文档），MIT 来源与既有通知见 [UPSTREAM](<../../UPSTREAM.md>)。PR #4 的 `stats.records` 依据已对照 New API rc.52 `model/checkin.go` 的 `GetUserCheckinStats` 核验；合并后补了 claimed 服务器跨日守护。

[New API rc.52 的实际 relay 路由](<https://github.com/QuantumNous/new-api/blob/v1.0.0-rc.52/router/relay-router.go>)注册 `/responses/compact`，没有 `/responses/input_tokens`；后者继续本地拒绝。没有仅因参考插件支持而开放未知路径。动态/composed/strict 工具 Schema 不做推断清理。

Magpie 0.1.6098 的 `plugin list` 可读注册缓存，不启动 Bun、不返回运行时 provider 列表；声明由隔离 RPC 验证。CLI 在合成 PAT 登录成功后激活 provider，凭据操作前以无效合成 PAT 证明 Bun fence 已生效且零网络。所有后续请求仅到 loopback，未使用生产账号。

没有引入 5 分钟新鲜余额、自动重登、真实模型验证或宽松自定义域名；当前宿主未消费的 `fellBackWhy`/`auth.website` 不作为功能加入。

## 验证

Node 590 项（587 通过 / 0 失败 / 3 opt-in skip），Bun 586 项（583 通过 / 0 失败 / 3 skip）；三项隔离 Magpie 宿主/CLI 全通过。实际包图 25 个模块 / 34 个公开文件，真实归档导入与私有文件排除通过。

新增回归覆盖鉴权优先级、Unicode/诊断头、动态 Schema、深度/字节上限、签名内容、cc-format、compact、WAF 固定期限/接口/凭据隔离和历史展示。隔离禁用 401 分类、body-cap 隔离、Gemini 转换或 WAF 退避时，对应测试均失败。参考仓库未修改；没有真实签到、付费推理、生产安装、推送或发布。
