# PAT 操作覆盖与 OAuth 取舍

结论：PAT 现可覆盖插件所需的全部站点操作，包括签到。OAuth 仍保留自动续期、无需 wallet scope 的签到和桌面一键登录优势；服务器、容器和远程 Magpie 优先使用 PAT。

## 站点事实

- rc.52 的 access-token 路由表规定 `GET /api/user/checkin` 需要 `wallet:read`，`POST /api/user/checkin` 需要 `wallet:write`（[官方源码](<https://github.com/QuantumNous/new-api/blob/v1.0.0-rc.52/middleware/access_token_routes.go#L103-L104>)）。
- 本地[参考插件](<../../reference/magpie-anyrouter-balance/README.md>) 的 `checkIn` 正是用 PAT 先读状态、确认未签到后提交一次 POST；其 README 也要求 `wallet:read`/`wallet:write`。
- PAT 的 `profile:read`、`usage:read`、`api_key:read`/`api_key:reveal` 已分别覆盖余额、日志、模型 Key 导入；签到补齐后不需要登录 JWT 才能执行站点操作。

## 当前实现

| 账号形态 | 余额/今日/站外 | 签到 |
| --- | --- | --- |
| 纯 PAT（`access-token`） | 使用 PAT | 使用 PAT，需 `wallet:read`/`wallet:write` |
| OAuth/密码 + 绑定 PAT | 使用绑定 PAT | 优先使用绑定 PAT；仅缺 wallet scope 时回退登录 JWT |
| OAuth/密码无绑定 PAT | 使用登录 JWT | 使用登录 JWT（可续期） |
| 模型 Key-only | 不支持 | 不支持 |

签到只读状态确认开放且未签到后才提交一次 POST。PAT 缺 `wallet:read` 或 `wallet:write` 会明确报告缺少的 scope，不提交部分签到；网络或凭据失败不静默回退到另一凭据。

## OAuth 相对 PAT 的实际优势

1. **自动续期**：OAuth 或密码登录保存独立 RT，JWT 到期按需续期，绝对期限由站点决定（New API 默认最多 30 天）。PAT 到期只能重新创建。
2. **签到不依赖 wallet scope**：OAuth JWT 可直接签到；纯 PAT 必须显式授予 `wallet:read`/`wallet:write`。
3. **桌面一键登录**：无需先去控制台创建/复制 PAT；但需要 Magpie 所在机器有可见 Chromium 且网络出口一致。

PAT 的优势是无浏览器、适合远程/无头部署、最小权限、可撤销且不保存 RT。若 PAT 已包含上述 scope，OAuth 的主要剩余价值是自动续期和少一次令牌管理。

## 验证

`test/pat-checkin.test.mjs` 覆盖：纯 PAT 成功签到并持久化日期；PAT 缺 read/write scope 分别失败且无部分 POST；OAuth 绑定 PAT 优先；仅 wallet scope 拒绝时回退 JWT；模型 Key-only 无签到能力。Node 615 项（612 通过 / 0 失败 / 3 skip）、Bun 605 项（602 通过 / 0 失败 / 3 skip）、隔离 Magpie 3/3、包图与实际归档导入均通过；未对真实账号执行签到或付费请求。
