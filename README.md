# DSH Superagent

DeepSeek Harness 的本地 Agent 协作插件：Router 在 DSH 中分派工作，Worker 使用持久化的 Codex 会话，用户可打开 Worker 终端直接讨论。

已实现持久化派工、原生 Codex 会话、MCP 反馈、Router 异步通知和 Worker 自动会话轮换。Router 会话轮换、桌面管理面板和 Codex App 接入留待后续。

## 本地运行

需要 Node.js 24+、DSH 0.2.1-alpha.2，以及已配置模型的 Codex CLI 0.172.0。当前原生进程与终端入口面向 macOS / Linux。

首次安装，在本仓库目录执行：

```sh
npm install -g @deepseek-ai/dsh@0.2.1-alpha.2
npm ci
npm run check
# DSH 0.2.1-alpha.2：让仅执行过 /superagent 的新会话显示命令回执。
npm run patch:dsh-ui
# 创建独立 Web profile；已有 superagent profile 时跳过这一行。
dsh superagent --from-default-profile web --dump-config > /dev/null
dsh plugin --profile superagent add "link:$PWD"
```

在 `~/.dsh/profiles/superagent/cordis.patch.yml` 中加入以下配置，将绝对路径换成自己的私有状态目录：

```yaml
- id: dsh-superagent
  config:
    stateDir: /absolute/path/to/private-superagent-state
    codexBinary: codex
    codexVersion: 0.172.0
- id: webserver
  config:
    host: 127.0.0.1
    port: 3082
```

启动常驻进程，命令会自动打开带认证的浏览器页面：

```sh
dsh --profile superagent
```

网页里完成模型配置，进入希望用作 Router 的项目会话，在输入框发送：

```text
/superagent enable
```

命令自动读取当前会话 ID 和工作目录，注入协作指令和 7 个 `superagent_*` 工具，从下一次模型调用起生效。重复执行会复用已有绑定。需要查看当前状态时发送 `/superagent status`，或直接发送 `/superagent`；`/superagent help` 显示用法。命令由 DSH 直接执行，不会作为任务交给模型。

DSH 0.2.1-alpha.2 会将仅有命令记录的新会话继续显示为欢迎页，导致命令已经成功却看不到回执。`npm run patch:dsh-ui` 为本机 DSH 安装一处针对 `/superagent` 的前端兼容修复，随后刷新网页即可。它自动定位 PATH 中的 DSH，严格核对版本和代码，备份原文件；重复运行不会重复修改。重装同版本 DSH 后可重新执行，其他版本会拒绝修改，需先确认是否仍有此问题。

可以在多个会话中分别启用 Router。每个会话都有独立的状态目录、Worker 和反馈端口，绑定记录保存在 `stateDir/routers/registry.json`，重启 DSH 后自动恢复。未启用的会话不会获得协作工具。命令回执会显示该会话的状态目录，供下文 CLI 命令使用。此命令不迁移其他 Router 的 Worker。

Router 的模型认证与 Worker 的 Codex 认证相互独立；本机 Codex 已能调用模型，不代表 DSH Router 已配置完成。退出启动终端会停止服务，再次执行上面的命令可恢复；同一个 profile 不要重复启动。

已有 Codex 公司网关配置时，Router 也可使用同一网关，无需 DeepSeek API Key。可选入口 `dsh-superagent/codex-credentials` 在启动时同步认证，配合 DSH 内置的 Responses adapter 使用。公司模型可配置在 `~/.dsh/cordis.patch.yml`，供普通 `dsh web`、`dsh headless` 和 `superagent` 共用；详见 [复用 Codex 模型配置](docs/codex-model.md)。

原有固定 Router 配置继续有效：同时设置 `workspace` 和 `routerSessionId` 时，该 Router 沿用 `stateDir` 下的原数据库，其他会话仍可通过命令启用。不要修改旧数据库对应的会话 ID 或工作目录；新会话用 `/superagent enable` 即可。如果需要启动时创建固定 Router，可继续在 `agent-loop.config.agents` 中配置其 `id`、`sessionId`、`cwd`、`provider` 和 `model`。

插件会等待正在创建或恢复的 Router，避免启动时争抢会话写入权。某个命令绑定的会话无法恢复时，会记录错误，不阻止其他 Router 启动；进入该会话执行 `/superagent status` 查看原因，排除后执行 `/superagent enable` 重试。标准 Web profile 已加载命令服务；自定义交互 profile 需加载 `@deepseek-ai/dsh-commands` 和相应的命令 UI。

运行时会检查 Codex 版本；版本不匹配时报告错误，升级前需要重新验证协议。本地链接会使用本仓库构建产物，修改代码后执行 `npm run build`，再重启 DSH。

## 派工和讨论

Router 先调用 `superagent_create_worker`，再调用 `superagent_assign`。创建和派工返回持久化受理结果，后台继续执行。每次写操作都要提供稳定的 `key`，同一个请求重试时复用它。

```json
{
  "key": "create-api-worker",
  "name": "API Worker",
  "purpose": "调查和修改 API 模块",
  "config": {
    "cwd": "/absolute/path/to/workspace",
    "sandbox": "workspace-write",
    "approvalPolicy": "on-request"
  }
}
```

`superagent_assign` 接收 `key`、`workerId`、`brief`、`rationale` 和 `expected`。每个 Worker 同时承接一份 Assignment。工作完成由 Worker 显式提交 `result`；原生轮次结束只更新运行状态。

| 工具 | 用途 |
| --- | --- |
| `superagent_create_worker` | 创建 Worker，保存工作目录、模型、指令和权限策略 |
| `superagent_assign` | 保存工作说明、分派理由和预期产物，排队投递 |
| `superagent_send` | 向 Worker 排队发送后续消息 |
| `superagent_query` | 查看状态、工作、反馈、投递记录和终端命令 |
| `superagent_control` | 暂停投递、恢复投递或取消并中断运行 |
| `superagent_resolve_delivery` | 核对原生历史后，处理失败或结果不明的消息 |
| `superagent_retry_effect` | 排除原因后，重试已明确失败的启动、通知或中断 |

用户可复制 `superagent_query` 返回的 `openCommand`，进入同一个 Codex Thread。入口会先暂停自动投递，等正在进行的投递结束后再打开终端。讨论完成后显式恢复：

```sh
node lib/cli.js status --state-dir /absolute/path/to/private-superagent-state
node lib/cli.js open --state-dir /absolute/path/to/private-superagent-state --worker WORKER_ID
node lib/cli.js resume --state-dir /absolute/path/to/private-superagent-state --worker WORKER_ID
```

凭据由入口从私有文件读取并通过环境变量传给 Codex，不出现在命令或查询结果中。直接绕过该入口连接 app-server 时，Engine 与人的输入仍可能竞争；当前协议的 `turn/start` 无法提供原子的“仅空闲时发送”条件。

Worker 通过 `dsh_worker` 的 `worker_feedback` 上报 `progress`、`question`、`blocked` 或 `result`。普通进展留档，其他类别安排 Router inbox 通知。反馈返回成功表示已持久化，Router 会在后续轮次处理。

## 恢复与权限

状态和 Effects 共用 SQLite 事务，消息按独立 ID 保存，同一 Worker 顺序投递。服务中断后，运行时重新连接原生进程并核对 Thread。已确认投递的消息不重发；发送中崩溃的消息先根据原生历史中的 ID 核对，无法确认的标记为 `uncertain`，并阻止后续消息越过它。

取消会撤销尚未投递的输入，并对已经运行的原生轮次发送中断。停止插件仅断开管理连接，保留 app-server，恢复时继续使用原会话。若旧 PID 仍存活但认证连接失败，运行时拒绝启动第二个执行器，保留错误供检查。

默认权限为 `workspace-write` 和 `on-request`。每次恢复都会重新应用并核对工作目录、模型和权限；未指定模型时保存首次解析出的模型。反馈工具 `worker_feedback` 和交接工具 `worker_handoff` 单独配置为允许调用，保证后台上报无需终端逐次确认。其他审批和交互请求保留给原生客户端，同时通知 Router 打开终端处理。

Worker 仅启用本插件的反馈 MCP，在线程配置中禁用继承的其他 MCP 和插件；不会修改用户的全局 Codex 配置。模型提供方配置和登录仍使用本机 Codex 环境。每个 Worker 使用独立的 MCP 凭据，反馈校验 Worker、Session 代次和 Assignment 归属；旧代次的反馈只留档。

状态目录权限为 `0700`，SQLite、控制凭据和原生 manifest 为 `0600`。MCP 只监听 `127.0.0.1`，拒绝浏览器 Origin，限制请求体大小。首版保留消息和事件历史，尚未实现历史清理。

## Worker 自动会话轮换

默认启用。Engine 根据 Codex `thread/tokenUsage/updated` 中最近一次请求的 `last.totalTokens` 和 `modelContextWindow` 判断上下文压力，不使用累计消耗。默认在窗口的 75% 或剩余 16,000 token 时请求轮换，以先到者为准。Router 消息入队和实际投递前也会检查已知用量，并按消息的 UTF-8 字节数保守预留空间；这不是精确的 tokenizer 计算。

可以在插件配置中调整：

```yaml
autoRotate: true
rotationThreshold: 0.75
rotationReserveTokens: 16000
```

轮换判断与状态保存在 Engine，Dispatcher 执行持久化的 `rotate`、内部 `send` 和 `retire` 操作，Codex Adapter 负责原生会话与进程。Runtime 只负责组装。Worker ID、所属 Router 和 Assignment 保持不变，Thread、SessionBinding、generation 和反馈凭据更新。

运行时等当前原生轮次空闲后，直接要求旧 Thread 调用 `worker_handoff` 提交交接，然后创建新 Thread。交接正文保存在 SQLite 的 rotation 记录中，不生成 Router 通知，也不会通过 `superagent_query` 返回；内部消息的查询结果只显示标识与投递状态。交接阶段的普通 `worker_feedback` 会被拒绝，防止误把总结当成任务结果。新会话恢复原来的执行配置，收到交接后继续未完成的工作；已完成、已取消或处于 blocked 状态的任务等待后续指令。

新绑定和继续执行的消息一起提交。新会话开始执行前，Dispatcher 认证并检查旧进程空闲，再关闭旧进程；原生历史和 manifest 保留。第一代继续使用原来的 `workers/<id>/manifest.json`，后继代次放在 `workers/<id>/generations/<n>/manifest.json`。CLI 的 `open` 从控制接口读取当前代次，因此原来的打开命令仍然有效；已经打开的旧终端不会自动跳转。

`pause` 和官方 `open` 入口会暂停自动轮换，讨论后需要显式 `resume`。如果交接后又在旧 Thread 中产生了新轮次，运行时会重新要求交接。取消会撤销尚未完成的轮换和待投递消息。直接绕过暂停入口连接原生客户端，仍存在状态检查与用户输入之间的竞争窗口。

轮换阶段、交接内容、后继凭据和内部消息均可在重启后恢复。结果不明的交接或接续消息沿用历史核对机制，不盲目重发。轮换、交接发送或旧进程退出失败时，Router 只收到简短故障通知；明确失败的非发送操作可用 `superagent_retry_effect` 重试，内部消息用 `superagent_resolve_delivery` 核对。创建 Thread 的结果不明时会保留现场，不能直接重试创建。

这项能力在原生轮次之间切换，不强行中断长时间运行中的工具调用；不能保证单个超长轮次一定在上下文耗尽前结束。Codex 自身的压缩机制保持原配置。没有收到有效用量或窗口信息时不会猜测并触发轮换，重连期间使用最后持久化的用量，后续事件会更新它。交接内容由模型生成，仍可能遗漏信息；交接缺失时停止切换并报告问题。

状态数据库版本升级为 2，原有记录不需要重写。旧版本程序会拒绝打开升级后的数据库，避免把新增 Effect 误当成其他操作。

## 验证

```sh
npm run check
npm run smoke:codex
# 可选：调用当前配置的真实模型，验证它通过 MCP 主动反馈。
DSH_SMOKE_LIVE=1 npm run smoke:codex
# 可选：调用真实模型，验证私有交接、新会话记忆与重启恢复。
DSH_SMOKE_LIVE=1 npm run smoke:rotation
```

`check` 包含类型检查、行为测试和构建。测试覆盖事务回滚、幂等、排队、暂停、取消竞争、发送成功但回执未落盘、旧代次反馈、HTTP MCP 身份认证、DSH Agent Loop 唤醒与通知去重，以及运行时互斥和端口恢复。会话命令测试覆盖重复启用、多个 Router 隔离、重启恢复、失败回滚、卸载竞争和旧配置兼容。

`smoke:codex` 启动真实 Codex app-server，检查第二客户端进入同一 Thread、Adapter 重连、原生进程重启后的 Thread 恢复，以及 MCP 反馈入库。默认不调用模型。测试只终止自己创建的临时进程。

完整设计见 [技术方案](docs/technical-design.md)，实际验证范围见 [首版实现记录](docs/implementation-v1.md)。

`smoke:rotation` 使用临时工作区和真实模型，通过模拟高用量事件触发轮换，验证原生用量事件、私有 MCP 交接、后继 Thread 的上下文记忆、旧进程退出及第二代会话重启恢复。它不连接用户的 DSH profile；测试结束只清理自己创建的进程与临时状态。
