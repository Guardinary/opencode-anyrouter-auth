# PAT-only 分支：能力与归档

## 分支结构

- `main`（本分支）是 PAT-only 主分支：唯一登录入口为「PAT 连接」，可选填写或导入已有模型 Key。
- `archive/oauth-login` 保存此前的密码、LinuxDO、GitHub/OAuth、临时 Chromium 回调、RT 续期与绑定 PAT 的完整实现及历史测试，供未来上游行为变化时参考；不参与本分支构建或发布。

## PAT 覆盖

| 操作 | scope |
| --- | --- |
| 余额、累计消耗 | `profile:read` |
| 今日消耗、站外同步 | `usage:read` |
| 签到状态 / 提交 | `wallet:read` / `wallet:write` |
| 读取已有模型 Key | `api_key:read` + `api_key:reveal` |

纯 PAT 账号可以完成插件所需的全部站点操作；模型 Key 独立用于推理，PAT 与模型 Key 不混发。rc.52 的[官方路由 scope](<https://github.com/QuantumNous/new-api/blob/v1.0.0-rc.52/middleware/access_token_routes.go#L103-L104>) 规定签到 GET/POST 的 wallet scope；本地参考插件也使用同一方式。

## OAuth 归档的意义

OAuth 相对 PAT 仍有自动 RT 续期、签到不依赖 wallet scope、桌面浏览器一键登录等优势。这些优势属于归档分支；当前主分支不提供 OAuth 登录，也不保留浏览器回调或 RT 代码。未来若上游改变 PAT、wallet scope 或签到接口，可从 `archive/oauth-login` 取回历史实现作对照。

## 验证

本分支测试覆盖 PAT 登录、模型 Key 导入、余额/今日/站外、签到、模型路由与请求/响应边界。2026-12-04 的最终集成验证为 Node 556 项（553 通过 / 0 失败 / 3 skip）、Bun 552 项（549 通过 / 0 失败 / 3 skip）、隔离 Magpie 3/3；包图 25 模块 / 34 文件与实际归档导入通过。

站点回归覆盖 `message_key` 错误分类与 `cdn_sec_tc` 的单操作作用域、期限和凭据隔离。响应回归覆盖单元素数组错误的 JSON/SSE/错误编码头、64 KiB 边界、取消与在途字节回放；正常/多元素/嵌套数组、业务失败与部分输出保留原始字节。隔离禁用数组解包后，HTTP 200 错误回归正确失败。既有重连、取消、15 秒缓存回归保留，不引入模型校验、面板、完整成功响应缓冲或请求重试。参考仓库未修改；没有真实签到、付费请求、生产安装、推送或发布。
