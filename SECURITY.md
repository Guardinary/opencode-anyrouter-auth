# Security

本包处理 AnyRouter 本站 Cookie／密码、控制台访问令牌（包括 PAT），以及模型 API Key。它们不能相互代替。本文件描述 **0.2.7 旧运行时清理与响应兼容版**的边界，不把第三方站点或同权限插件视为隔离沙箱。

## 报告与分享

使用维护者提供的私密安全渠道；若尚未配置，请先确认报告方式。不要在公开 Issue、聊天或日志中提供完整 Key、Cookie、密码、会话导出、授权码或宿主账号文件。调试资料应先由你自己脱敏。

## 凭据流向

| 凭据 | 使用范围 | 持久化 |
| --- | --- | --- |
| 本站 Session 与 WAF Cookie | 官方 HTTPS 站点的账号／余额／签到请求，按精确 URL 作用域筛选；OAuth 握手期仅在内存中使用临时 edge/WAF Cookie | **不持久化**；OAuth `edgeState` 只存在于内存，交换后丢弃 |
| 本站密码 | 显式密码登录的单次认证 POST；只用于取得新版 Bearer | 不保存密码；旧记录中的密码仅可读取，不再用于签到恢复 |
| 系统访问令牌（旧版） | 已停用：rc.52 返回 `ACCESS_TOKEN_LEGACY_RETIRED`；插件本地拒绝，不发送旧令牌或 `New-Api-User` | 同一宿主账号记录（只读迁移，不再用于站点请求） |
| 新版 PAT／短期 Bearer | 官方 `GET /api/user/self` 与同一操作验证 UID 后的有界消费日志；PAT 可额外使用 `GET/POST /api/user/checkin`（需 `wallet:read`/`wallet:write`），OAuth 绑定的 PAT 优先用于签到。单独的 PAT 导入只有明确选择时才读取本人一个已有完整 Key，不创建／修改／轮换 | 仅在本人 UID 验证成功后写入宿主账号 `refresh`；浏览器登录不导入刷新 Cookie，独立登录会话的 RT 单独存储 |
| 独立登录取得的 RT | 仅官方 `POST /api/user/auth/refresh`，带本 SID 与 Origin，不带模型 Key 或 PAT；业务接口仍只用 JWT | 宿主 `refresh` 内的 `loginRefresh:{sid,value,expiresAt}`；绝对期限不会因使用延长 |
| 模型 API Key | 官方 HTTPS origin 上允许的模型／模型列表／Key 账单接口 | 宿主原生 `key` 或 OAuth 记录的 `access` |

站点 Cookie、密码、系统令牌和 `New-Api-User` 不进入模型流量；模型 Key 不用于读取控制台或执行签到。API URL 的 origin、已识别路径、URL 凭据和重定向在最终 fetch 边界校验。模型凭据不随重定向转发；站点操作也不跟随凭据重定向。

模型目的地只支持 `https://anyrouter.top`；不是“任何用户配置 URL 都可携带 Key”的通用代理。无模型 Key 的账号不发送占位符，也不广告推理模型。插件不创建／删除／轮换站点 Key，不调用生成系统令牌的接口。

## 临时 Cookie 与旧会话下线

[Cookie 管理器](<lib/cookies.mjs>)使用 `tough-cookie` 6 处理 OAuth 握手期的临时 WAF/edge Cookie（域、路径、Secure、前缀、删除和过期）。

- Max-Age 在收到时转为固定绝对期限，不因读取或重启延长；Set-Cookie 的删除不会在挑战重试时复活旧 Session。
- **不再持久化本站 Cookie**：宿主 `refresh` 不再写入 `sessionState`。旧 `session`/`legacy-session` 记录读取时本地返回重新登录提示，不联网、不转成空账号。
- OAuth `edgeState` 只在内存中构造，跨 status→callback 交换使用后丢弃，不影响主浏览器 Cookie。
- 旧记录中的 raw Cookie 字段在下次保存时被剥离。

## 账号竞争与持久化

OAuth 使用本机临时 Chromium 配置目录，不接管已有浏览器进程或调试端口。在本次创建的标签中，先拦截官网回调文档，再验证固定 origin/path、唯一 code/state 和本次 state；无效回调不完成登录。插件只向官方单次兑换有效 code，拒绝缺少独立 RT 或身份不符的响应。临时浏览器中登录页正常运行，插件不以 VM/eval 执行抓取的远端脚本；第三方凭据只由用户在页面输入，配置目录随本次浏览器关闭清理。

[账号操作协调器](<lib/account-operations.mjs>)按站点 UID 排队。执行前、POST 前、保存前检查完整凭据快照，`loginGeneration` 区分同 UID 的新登录。

- 已换登录或退出后，旧使用量／签到操作不能写回任何 Cookie 状态。
- 保存只补丁式更新插件拥有的字段，保留最新宿主 metadata、账号名、UID、Key 和未知 refresh 字段。
- 已确认签到成功不因存储失败变成可重试的失败；显式保存失败不自动尝试第二次。
- 续期先持久化退役旧 RT，再发送单次 POST；失败、取消或未确认的新状态不能把旧 RT 恢复。新 RT 只在同 SID、JWT UID 和独立 `self` 都验证成功后保存。绑定 PAT 的读取不续期或改写登录会话。
- **这些不是跨进程原子 CAS。** 宿主 `auth.set` 是整个记录替换；别的进程在最终检查与写入之间仍可产生竞争。旧凭据没有 generation 且完全相同的 ABA 变化也无法仅凭值识别。

插件不创建额外密钥文件或定时账号池。实际权限、加密、备份与同步策略取决于宿主和操作系统；不要假定所有宿主都提供加密。其他同权限插件／本地进程仍可能读取宿主秘密。

## 站外消费日志

`auth.calls` 默认不读取日志。显式开启 `site-external-usage` 后，现代控制台仅支持无模型 Key 的账号：验证 UID 后读取完整有界日志；`rid` 使用 UID 作用域和 `request_id` 哈希，不导出原始 ID。带模型 Key 的账号拒绝同步。旧版非 Bearer 运行时、高级 `externalUsageKeyIds`、同 Key 匹配与旧版缓存口径均已移除；旧密码／系统令牌记录只读，旧 `session`/`legacy-session` Cookie 记录返回重新登录提示，不发起旧 Cookie／系统令牌的日志请求。

本站日志不提供可信客户端来源；同一 Key 混用时，插件无法可靠判断是否已被网关统计。现代同步仅支持无模型 Key 的账号，其他 Key／账号也可能被别的 Magpie 进程或设备使用，因此自动同步仍可能重复计账；GUI 启用时明确警告。只能同步完整有界页，身份／稳定 ID／时间／缓存未知、取消、存储失败均抛出失败而非空成功，保留宿主游标。导出只包含稳定 rid、时间、模型、计数和可确认的费用，不包含请求正文或会话秘密。

可选 `site-external-same-key` 与同 Key 观察 journal 属于已移除的旧版非 Bearer 运行时，在 rc.52 下不存在；请勿依赖同 Key 匹配作为来源证明。

## WAF、登录与签到

**不执行远端 HTML/JavaScript**：没有 VM、eval、Function 或 worker 求解器。只从有界文本提取唯一已知的 40-hex `arg1`，以本地固定排列／XOR 计算挑战 Cookie。

只读 GET 最多做一次已知挑战重试。密码认证、签到和读取单把完整 Key 的 POST 都是单次发送。读取完整 Key 仅在用户显式授权 PAT 导入、同一操作验证 UID 和目标元数据后进行；不跟随重定向，不输出完整 Key 到日志。

不再提供「复制已有浏览器会话」的粘贴入口：插件不会解析或导入用户粘贴的 cURL/Bearer JSON／旧 `{cookie,userId}`，也不执行命令、不读取 cURL 引用的文件。站点会话只来自 GitHub/LinuxDO 独立登录或显式密码登录，其身份另向官方 `/api/user/self` 验证。旧密码／JSON 记录仍可读取，但旧 `session`/`legacy-session` Cookie 记录已下线、读取时返回重新登录提示；rc.52 只接受 Bearer，旧 Cookie 不用于任何站点请求，也不接收 GitHub／LinuxDO 的 Cookie 或含 CRLF 的 Cookie。

独立签到由宿主调度。新版只在同一操作中校验 UID、读取站点确认的签到状态后，才向同一官方路径发送一次 POST；纯 PAT 账号使用 PAT，OAuth/密码账号优先使用绑定 PAT，仅在 PAT 明确缺少 `wallet:read`/`wallet:write` 时回退登录 JWT。请求不携带浏览器 Cookie 或模型 Key，不自动重登。旧版 `sign_in`／保存密码恢复已移除，旧账号本地返回迁移提示而不联网；登录成功和余额变动均不是签到结果。

## 响应、请求与隐私

[诊断层](<lib/response.mjs>)只改写可以证明尚无内容的明确错误：

- JSON 克隆上限 64 KiB／2 秒；SSE 前导上限 64 KiB／15 秒。
- 出现文字、工具调用／结果、思考、签名、加密、未知字段或无法证明的深层状态，即交还原始字节；非法 SSE UTF-8 不被替换后当作可信 JSON。
- 正常流不全量缓冲，保留背压、在途读取和取消；迟到错误不导致插件重放。
- 生成的诊断代码／文案／上游提示对已知账号秘密及标准编码回显做脱敏，不复制不透明错误代码对象；改写时移除失效的实体摘要／长度头。
- **这不是通用 DLP。** 原始成功、部分输出、未知响应、原始传输头和关闭诊断时的上游内容不会被自动擦洗。宿主／SDK 的其他日志可能包含它们，分享前仍须自行处理。

[请求变换](<lib/request.mjs>)最多检查 4 MiB／2 秒克隆，只归一化已知完整形状。未知、签名和资源绑定历史不被当作普通文本。调用者取消向读取、分页和站点操作传播；没有传入取消信号的旧宿主钩子仍受插件自己的预算约束，不能保证取消已提交的服务端副作用。

有损会话清理默认关闭；显式启用后删除加密／压缩／仅引用状态，可能失去不可恢复上下文。清理后工具结果缺少对应调用时本地拒绝，不猜测重建。

本地词表只替换 Responses 的可见字面文字，不能当作隐私防火墙。它不清洗媒体、工具数据或不透明状态。发布白名单只包含运行时 `.mjs` 与明确文档／示例，排除你创建的私有词表。

## 依赖与验证范围

运行时依赖 `tough-cookie` 6，实际版本及传递依赖见[锁文件](<pnpm-lock.yaml>)。本地文件夹插件需要你明确安装依赖；建议审核后使用 `--frozen-lockfile --ignore-scripts`。没有 postinstall 构建要求，不自动安装额外 CLI。

[隔离宿主测试](<test/host.integration.test.mjs>)使用自有 HOME／配置／缓存与 loopback 服务，并验证 CLI 启动的实际 Bun preload 标记；不是只设置 HOME 就假定网络隔离。普通测试不读取生产凭据，不调用真实签到或收费模型。

本地验证过 Node 26.5.0、Bun 1.4.5、Magpie 0.1.4720 与两个缓存宿主脚本。Node 最低声明为 20.3.0；其他 Node 矩阵与原版 OpenCode 加载器不得仅凭配置文件宣称已验收。线上模型可用性、人工 OAuth／CAPTCHA 和真实奖励不是离线回归能够证明的。
