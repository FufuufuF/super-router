# DSH Superagent

DeepSeek Harness 的本地 Agent 协作插件：Router 在 DSH 中分派工作，Worker 使用持久化的 Codex 会话，用户可打开 Worker 终端直接讨论。

已实现持久化派工、原生 Codex 会话、MCP 反馈、Router 异步通知、Worker 自动会话轮换，以及 Task 树和文档引用。Router 使用稳定 ID，支持显式切换绑定的 DSH 会话。桌面管理面板和 Codex App 接入留待后续。

## 本地运行

需要 Node.js 24+、pnpm 12.14.0、DSH 0.2.1-alpha.2，以及已配置模型的 Codex CLI 0.172.0。当前原生进程与终端入口面向 macOS / Linux。

首次安装，在本仓库目录执行：

```sh
npm install -g @deepseek-ai/dsh@0.2.1-alpha.2
pnpm install --frozen-lockfile
pnpm check
# DSH 0.2.1-alpha.2：让仅执行过 /superagent 的新会话显示命令回执。
pnpm patch:dsh-ui
# 创建独立 Web profile；已有 superagent profile 时跳过这一行。
dsh superagent --from-default-profile web --dump-config > /dev/null
dsh plugin --profile superagent add "link:$PWD/apps/dsh-plugin"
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

DSH 0.2.1-alpha.2 会将仅有命令记录的新会话继续显示为欢迎页，导致命令已经成功却看不到回执。`pnpm patch:dsh-ui` 为本机 DSH 安装一处针对 `/superagent` 的前端兼容修复，随后刷新网页即可。它自动定位 PATH 中的 DSH，严格核对版本和代码，备份原文件；重复运行不会重复修改。重装同版本 DSH 后可重新执行，其他版本会拒绝修改，需先确认是否仍有此问题。

可以在多个会话中分别启用 Router。每个 Router 都有独立的状态目录、Worker 和反馈端口，绑定记录保存在 `stateDir/routers/registry.json`，重启 DSH 后自动恢复。未启用的会话不会获得协作工具。命令回执会显示该会话的状态目录，供下文 CLI 命令使用。此命令不迁移其他 Router 的 Worker。

Router 的模型认证与 Worker 的 Codex 认证相互独立；本机 Codex 已能调用模型，不代表 DSH Router 已配置完成。退出启动终端会停止服务，再次执行上面的命令可恢复；同一个 profile 不要重复启动。

已有 Codex 公司网关配置时，Router 也可使用同一网关，无需 DeepSeek API Key。可选入口 `dsh-superagent/codex-credentials` 在启动时同步认证，配合 DSH 内置的 Responses adapter 使用。公司模型可配置在 `~/.dsh/cordis.patch.yml`，供普通 `dsh web`、`dsh headless` 和 `superagent` 共用；详见 [复用 Codex 模型配置](docs/codex-model.md)。

原有固定 Router 配置继续有效：同时设置 `workspace` 和 `routerSessionId` 时，该 Router 沿用 `stateDir` 下的原数据库，其他会话仍可通过命令启用。需要新 Router 时用 `/superagent enable`；要继续已有 Router 时，先用 `/superagent list` 找到 ID，再在相同工作目录的新会话中执行 `/superagent bind <routerId>`。旧会话有活动回合或待处理消息时需先结束。切换保留 Worker、活动 Assignment、两份数据库和端口，后续反馈送到新会话。旧配置只在首次登记时导入，不覆盖后续绑定。如果需要启动时创建固定 Router，可继续在 `agent-loop.config.agents` 中配置其 `id`、`sessionId`、`cwd`、`provider` 和 `model`。

插件会等待正在创建或恢复的 Router，避免启动时争抢会话写入权。某个命令绑定的会话无法恢复时，会记录错误，不阻止其他 Router 启动；进入该会话执行 `/superagent status` 查看原因，排除后执行 `/superagent enable` 重试。标准 Web profile 已加载命令服务；自定义交互 profile 需加载 `@deepseek-ai/dsh-commands` 和相应的命令 UI。

运行时会检查 Codex 版本；版本不匹配时报告错误，升级前需要重新验证协议。本地链接会使用本仓库构建产物，修改代码后执行 `pnpm build`，再重启 DSH。

## 仓库结构

```text
apps/dsh-plugin/       DSH 插件配置、模块组装、CLI 入口和 Router Skill
packages/superagent/   派工核心、Codex 运行时、DSH 接入和 Worker MCP
packages/database/     SQLite 连接初始化、私有文件权限和统一 PRAGMA
packages/task/         Task 树、文档引用、独立存储（由插件组装）
scripts/               开发与冒烟验证脚本
tests/                 跨包行为与集成测试
```

根目录负责 workspace 开发命令，插件包仍叫 `dsh-superagent`。构建按 Database → Superagent → DSH 插件的依赖顺序执行，各包产物放在自己的 `lib/`。插件保留 `dsh-superagent/core`、`dsh-superagent/codex-credentials` 和 `dsh-superagent` CLI 入口。

此前通过仓库根目录安装的本地链接，需要在仓库根目录重新执行一次：

```sh
dsh plugin --profile superagent add "link:$PWD/apps/dsh-plugin"
```

然后重启 DSH。已有 `stateDir`、Router 绑定、SQLite 数据和 Worker manifest 沿用原位置，无需迁移。旧的 `node lib/cli.js` 命令改为 `node apps/dsh-plugin/lib/cli.js`；运行时返回的 `openCommand` 会指向 Superagent 包内的 CLI。

Database 使用 `better-sqlite3` 13.2.0，统一连接创建、私有文件权限、WAL、FULL 同步级别和 5 秒锁等待超时，返回原生数据库连接，由调用方负责关闭。Superagent 使用 Drizzle ORM 定义业务表和查询，通过同步事务的 `immediate` 模式保留原来的写锁行为，回滚与嵌套 savepoint 仍由驱动处理。Router 注册文件使用 version 2，保存稳定 ID、当前 Session、工作目录和实际状态目录。version 1 在注册锁内备份后迁移，旧 ID 保留；重复身份或冲突绑定会报错。

表定义放在 `packages/superagent/src/storage/schema.ts`，迁移文件放在同包的 `migrations/`。Store 启动时校验旧库并调用官方 migrator，迁移记录使用独立的 `__superagent_migrations` 表。原有 v1、v2 数据库直接接入，业务记录和幂等回执不重写；未知版本或不完整的表结构会拒绝接入。JSON 继续以文本保存，显式编解码，以保留 JSON `null` 与 SQL NULL 的区别。

修改表定义后，在根目录执行：

```sh
pnpm db:generate --name describe_change
pnpm db:check
pnpm check
```

提交生成的 SQL、snapshot 和 journal，审核 SQL 后再启动运行时执行迁移。不要修改已经部署过的迁移文件。初始迁移对已校验的旧表使用 `IF NOT EXISTS`，后续迁移由 Drizzle Kit 按 schema 差异生成。迁移文件随 Superagent 包一起部署。

`better-sqlite3` 包含原生二进制，部署时需要匹配目标系统和 CPU 架构。本机 macOS 与 Node.js 24 的安装和运行已验证。

需要把完整插件复制到仓库之外时，先执行 `pnpm build`，再使用 `pnpm --filter dsh-superagent deploy --legacy --prod /absolute/path/to/plugin`。该目录包含内部 workspace 依赖，可作为 DSH 的本地链接目标；单独打包插件的 tarball 不包含这些未发布的内部包。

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
node apps/dsh-plugin/lib/cli.js status --state-dir /absolute/path/to/private-superagent-state
node apps/dsh-plugin/lib/cli.js open --state-dir /absolute/path/to/private-superagent-state --worker WORKER_ID
node apps/dsh-plugin/lib/cli.js resume --state-dir /absolute/path/to/private-superagent-state --worker WORKER_ID
```

凭据由入口从私有文件读取并通过环境变量传给 Codex，不出现在命令或查询结果中。直接绕过该入口连接 app-server 时，Engine 与人的输入仍可能竞争；当前协议的 `turn/start` 无法提供原子的“仅空闲时发送”条件。

Worker 通过 `dsh_worker` 的 `worker_feedback` 上报 `progress`、`question`、`blocked` 或 `result`。普通进展留档，其他类别安排 Router inbox 通知。反馈返回成功表示已持久化，Router 会在后续轮次处理。

## 恢复与权限

状态和 Effects 共用 SQLite 事务，消息按独立 ID 保存，同一 Worker 顺序投递。服务中断后，运行时重新连接原生进程并核对 Thread。已确认投递的消息不重发；发送中崩溃的消息先根据原生历史中的 ID 核对，无法确认的标记为 `uncertain`，并阻止后续消息越过它。

取消会撤销尚未投递的输入，并对已经运行的原生轮次发送中断。停止插件仅断开管理连接，保留 app-server，恢复时继续使用原会话。若旧 PID 仍存活但认证连接失败，运行时拒绝启动第二个执行器，保留错误供检查。

默认权限为 `workspace-write` 和 `on-request`。每次恢复都会重新应用并核对工作目录、模型和权限；未指定模型时保存首次解析出的模型。反馈工具 `worker_feedback`、交接工具 `worker_handoff` 和插件提供的 Task MCP 工具配置为允许调用，保证后台上报无需终端逐次确认。其他审批和交互请求保留给原生客户端，同时通知 Router 打开终端处理。

Worker 仅启用本插件的反馈 MCP，在线程配置中禁用继承的其他 MCP 和插件；不会修改用户的全局 Codex 配置。模型提供方配置和登录仍使用本机 Codex 环境。每个 Worker 使用独立的 MCP 凭据，反馈校验 Worker、Session 代次和 Assignment 归属；旧代次的反馈只留档。

状态目录权限为 `0700`，SQLite、控制凭据和原生 manifest 为 `0600`。MCP 只监听 `127.0.0.1`，拒绝浏览器 Origin，限制请求体大小。首版保留消息和事件历史，尚未实现历史清理。

## Task 工具与文档

插件为每个 Router 在固定状态目录创建 `tasks.sqlite`，与 Superagent 的 `state.sqlite` 分开。Router 的 DSH 工具和已认证 Worker 的 MCP 提供同一组操作：`task_get_tree`、`task_get`、`task_get_ancestors`、`task_get_children`、`task_create_tree`、`task_add`、`task_update`、`task_move`、`task_remove`。Task 操作不触发派工，也不要求活动 Assignment。

`documents_ref` 是 `{ key, path }` 数组，类别为 `spec`、`changes`、`result`，每类最多一个本地 Markdown 入口，按需创建。更新时整组替换，省略保留，空数组清空。相对路径以 Router 工作目录解析，`task_get` 同时返回保存路径、绝对路径及未创建的建议路径。文件由 Worker 原生工具维护，删除引用或 Task 保留文件。Task 写操作暂不提供持久幂等回执；结果不确定时先查询核对，不盲目重试新增。

Router 上下文提供三个 Task skill 和派工模板的绝对路径。派工正文指定 skill、Task、代码工作目录、说明与记录路径、范围和结果要求。Worker 先读 skill 和说明，保存文件、登记变化的引用，再提交反馈；部分失败分别报告，反馈重试复用相同 key 和内容。多人写同一文档由 Router 协调，不提供文件锁或自动合并。Agent 自检和 review 不代表 Human 验收。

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
pnpm check
pnpm smoke:codex
# 可选：调用当前配置的真实模型，验证它通过 MCP 主动反馈。
DSH_SMOKE_LIVE=1 pnpm smoke:codex
# 可选：调用真实模型，验证私有交接、新会话记忆与重启恢复。
DSH_SMOKE_LIVE=1 pnpm smoke:rotation
```

`check` 包含格式检查、迁移记录检查、类型检查、行为测试和构建。测试覆盖事务回滚、幂等、排队、暂停、取消竞争、发送成功但回执未落盘、旧代次反馈、HTTP MCP 身份认证、DSH Agent Loop 唤醒与通知去重，以及运行时互斥和端口恢复。会话命令测试覆盖重复启用、多个 Router 隔离、重启恢复、失败回滚、卸载竞争和旧配置兼容。

`smoke:codex` 启动真实 Codex app-server，检查第二客户端进入同一 Thread、Adapter 重连、原生进程重启后的 Thread 恢复，以及 MCP 反馈入库。默认不调用模型。测试只终止自己创建的临时进程。

完整设计见 [技术方案](docs/technical-design.md)，实际验证范围见 [首版实现记录](docs/implementation-v1.md)。

`smoke:rotation` 使用临时工作区和真实模型，通过模拟高用量事件触发轮换，验证原生用量事件、私有 MCP 交接、后继 Thread 的上下文记忆、旧进程退出及第二代会话重启恢复。它不连接用户的 DSH profile；测试结束只清理自己创建的进程与临时状态。

真实 Task 流程验证：`DSH_SMOKE_LIVE=1 pnpm smoke:task`。此命令调用真实模型，在临时目录中验证准备、影响分析、采用变更、限定范围执行以及单任务与组合结果审查；保留文档与反馈作为核查材料。
