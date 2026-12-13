# Security

本包处理 AnyRouter 站点的 PAT，以及可选的模型 API Key。两者不能相互代替。本文件描述 **PAT-only 主分支**的边界；不要把它当作对第三方站点或同权限插件的隔离保证。

## 凭据边界

| 数据 | 用途 | 保存 |
| --- | --- | --- |
| AnyRouter PAT | 官方 `GET /api/user/self`、有界消费日志、签到 `GET/POST /api/user/checkin`、显式授权的模型 Key 导入 | 宿主账号 refresh 的 `browserAccessToken`，仅本人 UID 验证后写入 |
| 模型 API Key | 官方模型路径的推理与模型列表 | 宿主原生 `key` 或 OAuth 记录 `access` |
| 临时 WAF/edge Cookie | 同一站点操作内的挑战与跳转 | 仅内存，不持久化 |
| 旧密码／旧系统令牌／旧 OAuth RT | 已不由本分支使用 | 不读取、不保存；旧记录本地提示重新连接 |

站点 origin 固定为 `https://anyrouter.top`。模型请求只向已识别路径发送模型 Key；站点请求只向白名单路径发送 PAT。模型 Key、PAT、Cookie、`New-Api-User` 不互相混发。

## 站点访问

- PAT 必须匹配 `^nap_[A-Za-z0-9]{43}$`。
- 站点请求只接受 Authorization Bearer PAT；没有 Cookie、密码、旧系统令牌或 OAuth 回退。
- 只读 GET 遇到唯一、已知的 40-hex `arg1` 挑战最多重试一次；未知挑战、CAPTCHA 和 WAF 页面交还用户，不执行 HTML 中的 JavaScript。
- 每个站点操作使用独立内存 Cookie jar；PAT 请求只接收 `acw_tc`、`acw_sc__v2`、`cdn_sec_tc` 三种 edge Cookie，域名、路径、大小和固定期限校验不变。Cookie 只在同一操作内使用，操作结束丢弃；不保存登录或刷新 Cookie，也不发送到模型接口。
- 所有 POST 单次发送，不重放；签到 POST 仅在状态明确为“已开启且今日未签到”后发送一次。
- 站点限流在所有控制台账号和匿名价格请求间共享冷却，不用于阻断模型推理。WAF 退避只保存最多 64 条凭据/接口 SHA-256 摘要和固定期限；不持久化或共享 Cookie，不跨账号或接口扩大冷却。

## 模型访问

- 模型请求只使用模型 Key，按协议限制到官方模型接口；重定向、外域、URL 凭据和未知路径在发送前拒绝。
- 不自动重试、不创建/轮换 Key、不执行远端 JavaScript、不启动代理。Gemini Schema 修复保持 4 MiB/2 秒检查、深度 32/10000 节点限制，不遍历签名和数据字段；Responses 与原生 Gemini 的客户端头开关互相独立；401 客户端错误和 body-cap 隔离只修改明确诊断，移到响应头的内容先脱敏再截断编码。
- 只配置 PAT 而无模型 Key 的账号不能推理；只配置模型 Key 的原生记录没有站点能力。

## 敏感信息

不要在公开 Issue、聊天或日志中提供完整 PAT、模型 Key、Cookie、密码、授权码或宿主账号文件。需要报告安全问题时使用维护者提供的私密渠道；调试资料应先脱敏。`redactedMessage` 只用于诊断文本，不保证第三方错误消息绝不包含其他敏感内容。

## 验证范围

离线测试使用合成凭据和本地夹具，不代表真实 PAT、真实签到或真实模型计费请求已经验证。线上操作需用户明确授权。
