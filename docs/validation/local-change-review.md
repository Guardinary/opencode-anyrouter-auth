# 本地领先远端的功能对照与复审

结论：本批不是“零功能减少”。会话交接、旧账号格式及账户级自定义参数确实移除；模型推理、PAT 导入、签到和统计功能保留，新增独立 RT 续期。旧记录没有从生产宿主中物理删除，但不再被插件识别为可用账号。

对照基线：远端 `397514ffd8d9573f66071a9baf8ab203baa35930`（v0.2.7 发布记录）。本地六个既有提交到 `b924177`，加本次复审修复。基线从本仓 Git 对象读取；日期为 2026-12-02。

## 有意移除或收紧的能力

| 能力 | 基线行为 | 本批行为与用户影响 |
| --- | --- | --- |
| 手工登录会话交接 | 可粘贴 self/仪表盘 cURL 或 Bearer JSON，用 Firefox/已有浏览器登录态 | 完全移除；没有本机可见 Chromium 时不能沿用这条签到登录路线，可用密码登录或 PAT（PAT 不签到） |
| `session`/`legacy-session` 及旧扁平/metadata 记录 | 可解析，仍可能使用其中的独立模型 Key 或短期 Bearer | 本地报不支持；需要重新连接/导入 Key，即使旧记录里有 Key，也不自动迁移 |
| 密码无 RT 的登录 | 只有 JWT 也可短期成功 | 密码、LinuxDO、GitHub 三者都要求有效 RT/SID/JWT 与 self；缺少或在核验完成时过期即失败 |
| 账户级自定义模型头 | 已保存的 `account.headers` 实际能覆盖非受管请求头（[基线](<https://github.com/Guardinary/opencode-anyrouter-auth/blob/397514ffd8d9573f66071a9baf8ab203baa35930/lib/headers.mjs#L74>)） | 移除；这是有效能力的减少，不能仅因表单不展示就称其不可达。网关传来的合法请求头与受管兼容头仍处理 |
| 导入浏览器请求头、旧端点/显示字段、账户级等待提示 | handoff/旧记录可携带 `siteHeaders`、`endpoint`/`apiEndpoint`、label/email 回退、`retryAfterSeconds` | 这些兼容读取/覆盖移除；已有宿主 accountId 和无关 metadata 保留，等待值仍可用 Provider/插件配置 |
| 密码入口隐藏开关 | `legacyPasswordLogin` 才显示第四个入口 | 开关移除；固定五个按钮为密码、LinuxDO、GitHub、PAT、模型 Key，不需要再设置开关 |

这些删除符合本次明确清理要求，但旧账号和依赖自定义头的配置使用者需要知道升级影响。没有自动改写生产凭据或恢复被删除的能力。

## 保留与新增

- PAT 本身及其 `profile:read`/`usage:read` 查询、显式 `api_key:read`/`api_key:reveal` 导入已有一把模型 Key 保留；绑定 `usagePat` 仍隔离于登录/签到/推理凭据。
- 原生 `type:"api"+key`、Claude/GPT/Gemini 分派、账号模型目录、公开价格、模型测试链路、真假错误诊断保留。`request`/`response`/`catalog`/`usage`/`external-calls`/`model-registry`/词表/资源修复模块与基线字节相同。
- 余额/累计/今日消耗、60 秒额度缓存、控制台冷却、现代独立签到、keyless 站外同步、七天补查/20 页上限保留。
- 新增密码与 GitHub/LinuxDO 独立 RT 会话；JWT 到期按需刷新、SID/UID 核验、原 RT 发送前持久化退役、结果不确定时不重放，期限不滑动延长。
- OAuth 新要求为已安装且可见的本机 Chromium，与服务请求网络出口一致；不自动安装浏览器，不读取主浏览器配置。独立窗口只在授权时使用。

## 本次修复与验收

- 写管道 EPIPE 转为单个登录的失败并清理独立浏览器；另一个登录不受影响。
- 最终 self/绑定 PAT 核验后检查 RT/JWT 期限；持久化退役后的 RT 发送前再次检查。读写过期凭据不变成成功。
- 保存旧 OAuth 状态时剥除 `siteHeaders`/`endpoint`/`apiEndpoint` 等退役字段，保留宿主 accountId、模型 Key 和无关字段。
- 六个定向回归在修复前均失败，修复后通过，另补绑定 PAT 核验耗时的过期回归；移除写管道 error 监听的隔离变异被测试捕获。
- 最终工作树：Node 605 项（602 通过 / 0 失败 / 3 既有 opt-in skip）；Bun 595 项（592 通过 / 0 失败 / 3 skip）；隔离 Magpie 3/3；包图及实际归档私有哨兵排除/导入通过（23 模块 / 32 文件）。
- 原生 Chromium 离线烟测的加载信号只接受合成授权文档，不接受初始 about:blank 的任意加载事件。改后 Node/Bun 各通过一次；没有增大 10 秒等待上限。

无线上 OAuth/签到/付费推理、生产账号修改、推送或发布。浏览器烟测使用本地合成页面并阻断外部 DNS，不证明线上验证码永远通过。
