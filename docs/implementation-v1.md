# 首版实现记录

更新日期：2026-11-28。Worker 自动会话轮换已实现；Router 自身轮换暂缓。下文保留首版验证记录，并补充本次轮换的实现和验证范围。

## 已实现

| 模块 | 首版行为 |
| --- | --- |
| Engine | 独立保存 Worker、Assignment、Session、Message；限制一份活跃分派；原生轮次结束不等于工作完成 |
| Store | SQLite WAL、同步事务、业务请求幂等、私有凭据、单运行时文件锁 |
| Dispatcher | 按 Worker 顺序投递，不同 Worker 并行；重试、暂停、取消、回执和不确定结果核对 |
| Codex Adapter | 每 Worker 独立的认证 app-server；保存和恢复同一 Thread；核对执行配置；接收轮次与审批事件 |
| Worker MCP | SDK Streamable HTTP；凭据决定身份；校验分派归属和代次；反馈与通知一并持久化 |
| DSH | `/superagent enable` 将当前会话设为 Router；各 Router 独立保存状态并在重启后恢复；使用稳定消息 ID，通过 followup inbox 唤醒后续轮次 |
| CLI | 查看状态、暂停、恢复，以及先暂停再进入同一个原生 Thread |

插件以现有 DSH 会话为 Router，不创建 Task 树，不包含 GitHub、飞书或原型中的外部接单流程。可复用的 Router Skill 随包提供，Router 指令由插件直接注入。

## 实现中确定的选择

首版固定验证 Codex 0.172.0。默认 `workspace-write` 和 `on-request`，可以在创建 Worker 时显式选择其他权限。未指定模型时，首次创建保存解析后的模型，恢复时沿用它。

每个 Worker 使用独立 app-server，插件退出后保留进程。认证重连成功才使用现有服务；旧 PID 存活但连接失败时，不自动杀进程或另起一份。进程已退出时启动新服务，恢复旧 Thread。连接断开标记 `unknown` 并定期重连。

`turn/start` 在本版本可能接纳活跃轮次的输入。Adapter 发送前查询原生状态；官方终端入口还会暂停队列并等待本 Worker 的在途投递结束。直接使用未经暂停的原生连接仍有输入竞争，首版不声称已经解决这种绕过入口的情况。

Codex 会合并 MCP 配置表。仅提供 `mcp_servers.dsh_worker` 不会移除已有服务，最初的真实测试暴露了配置继承问题。Adapter 现在读取配置中的服务和插件名称，在线程配置中逐项禁用继承项，仅启用自己的反馈入口。随后核实到原生客户端还会逐次询问是否允许 `worker_feedback`；该工具现单独配置 `approval_mode = "approve"`，并以 `enabled_tools` 限定允许的工具。命令和文件操作仍按保存的沙箱与审批策略执行，全局配置文件不变。

反馈分为进展、问题、阻塞和结果。普通进展不唤醒 Router，其他类别通过 inbox 排队。反馈成功表示本地已受理。DSH 正在忙碌时，反馈进入下一轮。

重启后，发送中的消息先标记 `uncertain`。Adapter 遍历原生轮次，匹配稳定的客户端消息 ID 或消息标记；有记录则补回执，无记录也不自动重发。人工核对后可以用 `superagent_resolve_delivery` 确认已投递，或在暂停状态下确认未发送并重新排队。

## 验证记录

本机使用 Node.js 24.22.0、Codex CLI 0.172.0，以及已发布的 DSH 0.2.1-alpha.2 包进行验证。

- `npm run check` 包含类型检查、行为测试和构建；`npm pack --dry-run` 确认包中包含运行时、CLI、Skill 和文档。
- 行为测试验证事务与幂等、消息顺序、暂停、跨 Worker 执行、取消期间的在途投递、不确定投递恢复、身份与代次校验。
- 真实 HTTP MCP 客户端验证工具发现、反馈受理、重复反馈去重、伪造身份拒绝和 Origin 拒绝。
- 已发布的 DSH Agent Loop 使用测试模型验证 inbox 唤醒和重复反馈不触发第二次推理；该测试的会话读取和 flush 接口由测试夹具提供。
- 已发布的 DSH 工具注册表验证工具只在指定 Router 中可见，插件卸载后全部移除。JSON Schema 使用输入字段定义，并去除 Zod 的非 JSON 元数据，避免模型请求组装失败。
- 会话命令使用已发布的 DSH CommandRuntime 验证发现与执行、重复启用、多个 Router 的工具与数据隔离、全新 Context 中恢复绑定、保存失败后回滚、不可用会话不影响其他 Router、卸载期间不再启用，以及固定 Router 配置兼容。测试中的会话恢复和持久化接口由夹具提供，Router 数据库、文件锁和 HTTP 控制端口使用真实实现。
- 真实网页复现了 DSH 0.2.1-alpha.2 的命令回执显示问题：新会话执行 `/superagent enable` 已持久化成功，但 Chat 的活动判断排除了所有 command 节点，页面仍显示欢迎页。新增版本限定的 `patch:dsh-ui` 脚本，只将 `/superagent` 命令计为可见会话内容；备份安装包原文件，保留其他命令的原有行为。回归测试覆盖空会话、执行中、成功和错误回执、重复应用及版本不符时拒绝修改。
- 已在本机运行中的 Web profile 应用前端兼容修复：刷新页面后原有回执可见；再新建会话，以 `/superagent enable` 作为第一条输入，立即显示成功回执，无需普通模型消息或重启服务。此轮 `npm run check` 通过，共 26 项测试。
- 本机安装了 DSH CLI，并链接到独立 `superagent` Web profile。实际重启暴露的会话写入权竞争已修复，测试覆盖等待声明式 Router 创建/恢复、超时和卸载取消。Web profile 通过可选的 Workspace 服务将 Router 加入侧栏。
- 在实际运行的 Web profile 中确认 Router 已注册全部 7 个 `superagent_*` 工具，控制 API 可连接。Router 已复用 Codex 的 Genius 网关认证，使用 `gpt-6-astra` / `high` 完成真实模型对话、`superagent_query` 调用及工具结果后的回答，无需 DeepSeek API Key。凭据同步测试覆盖 provider、endpoint、协议约束、环境变量认证，以及解析失败时不泄漏密钥。
- 真实 app-server 验证第二个协议客户端进入同一 Thread、Adapter 断开后重连原进程、原进程退出后恢复同一个持久 Thread。
- `DSH_SMOKE_LIVE=1 npm run smoke:codex` 已通过：真实 Codex 模型调用 `worker_feedback`，反馈写入 SQLite，并生成通知 Effect。该测试没有连接用户实际使用的 DSH profile；Router 唤醒由独立的 DSH Agent Loop 测试验证。

## 仍需继续验证

原生 TUI 的完整交互和审批处理尚未验收。当前已验证协议层多客户端接入，Adapter 会保留原生审批请求并提示打开终端；多个原生客户端竞争审批响应时的行为还需专门测试。

Worker 自动轮换已支持生成私有交接、切换 Thread、保留 Assignment 和代次隔离。尚无 Router 自动轮换、Codex App 打开入口或桌面管理面板。单轮持续执行到上下文耗尽、原生客户端绕过暂停入口时的并发输入，以及长期多轮接续中的摘要信息损失，仍需进一步验证。

创建 Thread 成功但来不及写入本地 manifest 的窗口会停为 `uncertain`，不会自动创建第二份。首版还没有用于接管这种孤立 Thread 的界面。发送失败可由工具处理；启动或通知重试耗尽后，需先检查原因，再用 `superagent_retry_effect` 重试明确失败的动作。结果不明的创建操作不允许直接重试。

## Worker 轮换补充记录

Engine 持有轮换策略与状态转换，具体代码在 `src/core/rotation.ts`。Dispatcher 在同一 Worker 的队列里执行 `src/core/dispatch-rotation.ts` 的阶段操作；MCP 新增 `worker_handoff`，交接正文只存本地，不进入 Router 收件箱或查询输出。新绑定提交后，先通过 `retire` 停止旧进程，再发送接续消息。原来的 Worker、Assignment 和正常消息顺序继续保留。

本次真实 Codex 0.172.0 验证已通过 `npm run smoke:codex` 和 `DSH_SMOKE_LIVE=1 npm run smoke:rotation`。后者观测真实用量事件，以模拟高用量触发真实交接，验证新 Thread 能回忆旧 Thread 的测试内容、旧进程退出，以及重启后恢复第二代会话。它没有真的填满上下文，也没有连接用户正在使用的 DSH profile。

行为测试覆盖队列顺序、交接私密性、凭据归属与幂等、旧代次隔离、投递前检查、暂停、取消、交接发送结果不明时核对、交接缺失时停止、新会话准备后重启恢复，以及交接后发生原生讨论时重新生成摘要。数据库版本 1 的原有记录升级后保留，版本号提升为 2。
