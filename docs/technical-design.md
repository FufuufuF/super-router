# DSH Superagent 技术方案

更新日期：2026-11-28。状态：架构设计；Worker 自动轮换已实现，当前行为见 [README](../README.md#worker-自动会话轮换)，具体范围和验证结果见 [首版实现记录](implementation-v1.md)。

本文整理已经达成的共识，并为尚未确定的接口和运行策略给出建议。标为「建议」或「待验证」的内容，不代表已经定案或已获代码验证。

## 要做什么

开发一个 DeepSeek Harness 插件，让 DSH 中的 Router 调度本地 Codex Worker。每个 Worker 都有可持续交互的原生会话；用户需要深入讨论时，直接打开对应的 Codex CLI 终端。Worker 将必要的结论、问题和结果反馈给 Engine，由 Engine 异步通知 Router。

插件独立管理协作过程，不依赖 Task 树。临时调查、方案讨论、代码修改都可以直接分配给 Worker。本轮不设计 Task 插件，也不引入 Compiler、Executor 等需求节点角色。

### 这一版的使用过程

1. 用户在 DSH 主会话中提出工作，Router 判断如何拆分、由谁承担。
2. Router 调用工具创建或复用 Worker，分派工作；工具确认受理后，Router 告知用户并结束当前轮次。
3. Engine 在后台创建或恢复 Codex 会话，发送工作说明，记录运行状态。
4. 用户需要深入讨论时，从 Worker 信息中打开对应终端，进入同一个 Codex 会话。
5. 用户和 Worker 直接对话。Worker 通过 MCP 提交需要同步的结论、求助或工作结果。
6. Engine 持久化反馈，安排向 Router 投递。Router 在被唤醒后决定如何继续。

用户输入可以来自 DSH 主会话，也可以来自 Worker 的原生会话。这取代了早期「所有新信息只能来自主会话」的限制。

### 要解决的痛点

| 痛点 | 本插件承担的能力 |
| --- | --- |
| Router 容易自己做完所有工作 | 提供明确的分派工具，并通过 Router 指令和 Skill 约束职责 |
| 看不懂工作怎么拆、派给了谁 | 展示工作说明、分派理由、Worker 和当前进度 |
| 深度讨论污染 Router 上下文 | 在 Worker 原生会话中讨论，只回传必要信息 |
| Router 派工后一直等待或轮询 | 运行时跟踪执行，反馈到达后异步唤醒 Router |
| Worker 状态不直观 | 展示运行状态、最近活动、阻塞原因和终端入口 |
| 权限配置和恢复不稳定 | 保存执行配置，恢复或换会话时重新应用并验证 |
| 上下文耗尽后需要手动接续 | 支持会话轮换和交接记录，具体触发机制仍需验证 |

工作拆得是否合理、是否足够细，主要由 Skill 和 Router 的指令决定。Engine 负责保存分派、验证状态并执行调度，不承担语义层面的拆分判断。

### 本轮范围

优先支持 Codex CLI。Codex App 的同会话打开或接管能力作为后续验证项，不作为首版交付前提。DSH 桌面端可承载 Router 会话，但首版不在其中重建 Codex 聊天界面。

本轮不接入 GitHub、飞书或其他外部消息渠道，不实现统一聊天窗口、前台对话对象切换、Codex 全量对话镜像和通用订阅系统。需求级上下文、需求树和逐节点评审留待另一轮设计。

## 总体架构

```mermaid
flowchart TB
    U[用户] --> R[DSH Router 会话]
    U --> T[Worker 原生 CLI]
    R --> RT[Router Tools]
    RT --> E[Engine]
    E --> S[(SQLite 状态与 Effects)]
    S --> D[Effects Dispatcher]
    D --> A[Codex App Server Adapter]
    A --> C[Codex app-server / Worker Thread]
    T <--> C
    C -->|运行事件| A
    A -->|状态回调| E
    C -->|工具调用| M[本地 Worker MCP]
    M --> E
    D --> I[DSH Inbox Adapter]
    I --> R
```

Engine 是确定性的协作状态核心。它接收命令和运行事件，检查状态，写入记录，并安排下一步动作。LLM 负责理解工作、提出方案和判断结果；Engine 保证这些决定可以可靠执行和追踪。

建议沿用原型的 TypeScript 和 Harness 插件组织方式，采用 SQLite 保存状态。具体依赖版本、构建方式和包名在实现前确定。

### 组件职责

| 组件 | 职责 |
| --- | --- |
| Router | 理解用户意图、分派工作、处理反馈、向用户解释进展 |
| Router Tools | 提供创建、分派、发送消息、查询和控制 Worker 的入口 |
| Engine | 管理 Worker、工作分派、消息、生命周期和状态转换 |
| Store | 保存状态、事件、消息及待执行的 Effects，提供事务 |
| Effects Dispatcher | 在事务提交后执行外部动作，处理并发、重试和恢复 |
| Codex Adapter | 管理 app-server 连接和进程，创建或恢复 Thread，发送输入，接收事件 |
| Worker MCP | 接收 Codex 的显式反馈，认证 Worker 身份，调用 Engine |
| DSH Inbox Adapter | 将需要 Router 处理的反馈送入主会话，处理去重和会话忙碌情况 |
| Worker 查询与终端入口 | 显示当前状态，提供进入同一个原生会话的命令或打开动作 |

建议由 Harness 插件进程承载 Engine、Effects 和本地 MCP 服务。Codex app-server 独立运行。进程退出、重连以及孤立进程的处理策略仍需通过原型验证。

## Engine 保存哪些对象

以下是建议的数据模型，字段名和枚举尚未冻结。

| 对象 | 含义 | 主要信息 |
| --- | --- | --- |
| RouterBinding | 反馈应送往哪个 DSH 会话 | Router 会话标识、工作区、连接状态 |
| Worker | 持续存在的协作者身份 | ID、名称、用途、所属 Router、当前 Session、执行配置 |
| Assignment | 一次明确的工作分派 | ID、Worker、工作说明、输入、预期产物、状态、结果引用 |
| SessionBinding | Worker 与原生 Codex 会话的绑定 | Thread ID、app-server 连接信息、会话代次、前一会话、恢复信息 |
| Message | Router 与 Worker 之间的消息 | ID、发送者、接收者、关联分派、回复关系、内容、投递状态 |
| Effect | 尚待执行的外部动作 | ID、类型、业务键、载荷、重试次数、下次执行时间、错误 |
| RuntimeEvent | 用于解释运行过程的事件 | Worker、Session、事件类型、时间、关联操作 |

Worker、Assignment 和原生 Session 分开保存。这样一次工作结束后仍能继续和 Worker 讨论；Worker 换会话时，也能继续原有工作并保留历史。工作记录只是协作运行数据，不承担需求黑板的职责。

建议首版限制每个 Worker 同时执行一个 Assignment。Worker 空闲时可以直接讨论，讨论本身不必创建分派；切换到另一份工作时要显式变更关联，避免把结果记错。

状态也应分开：Worker 的在线情况、Codex 是否正在执行、Assignment 是否完成，是不同事实。Codex 一轮回复结束，只能说明该轮运行结束；Assignment 完成需要显式结果或明确的结束操作。

## 双向通信

### Router 向 Worker 发送消息

Router 调用工具后，Engine 在事务中保存分派或消息，同时写入待执行的 Effect。提交成功后，工具返回受理结果及可查询的标识，后台继续投递。

Codex Adapter 使用 app-server 协议创建或恢复 Thread，并通过 `turn/start` 发送输入。活跃轮次中的 `turn/steer` 是可用的协议能力，但何时使用应由调度规则决定，不能把所有新消息都默认作为打断指令。

建议首版对普通 Router 消息按 Worker 顺序排队，等当前轮次结束再发送。中断和紧急修正使用显式操作。用户从原生 CLI 输入时，仍须处理它与 Engine 投递竞争的情况，不能仅凭本地缓存判断 Thread 空闲。

### Worker 向 Engine 提交反馈

Worker 使用配置到 Codex 会话中的本地 MCP 工具。MCP 接口把反馈交给 Engine；Engine 持久化反馈及通知 Effect 后，再返回确认。

MCP 返回成功只表示 Engine 已受理，不表示 Router 已读、已决策或已回复。Router 的后续答复仍走 app-server 投递链路。

建议反馈分为进展、问题、阻塞和结果。普通进展默认只更新状态，问题、阻塞和结果通常需要通知 Router。具体唤醒规则还需定稿，避免每个运行事件都启动一次 Router 推理。

一次反馈工具调用应同时完成保存和通知安排。Worker 不需要先写一份报告，再调用另一个工具重复发送相同内容。

### 运行状态通过 app-server 事件返回

运行开始、轮次结束、异常和连接中断由 Adapter 接收并更新 Engine。业务结论则由 Worker 显式提交。即便 MCP 汇报没有发生，Engine 也应能告诉用户 Worker 当前是否仍在运行。

不把全部 token 流和完整聊天记录转发给 Router。Router 默认接收工作状态及必要结论，需要核实细节时再按需读取。

### 完整消息时序

```mermaid
sequenceDiagram
    actor U as 用户
    participant R as DSH Router
    participant E as Engine / Store
    participant F as Effects
    participant C as Codex Adapter / Thread
    participant T as Worker CLI
    participant M as Worker MCP
    U->>R: 提出工作
    R->>E: 分派给 Worker
    E->>E: 事务保存分派和 launch Effect
    E-->>R: 已受理，返回 Worker / Assignment ID
    R-->>U: 说明分派，结束本轮
    F->>C: 创建或恢复会话，发送工作
    C-->>E: 运行事件与投递回执
    U->>T: 打开同一 Worker 会话，深入讨论
    T->>C: 用户直接输入
    C->>M: 提交结论、问题或结果
    M->>E: 认证后提交反馈
    E->>E: 事务保存反馈和 Router 通知 Effect
    E-->>M: 已持久化受理
    M-->>C: 返回反馈 ID
    F->>R: 通过 DSH inbox 投递反馈
    R->>E: 必要时回复 Worker 或继续分派
```

### 为什么首版使用 MCP

app-server 负责驱动 Codex 会话；MCP 提供 Worker 主动调用 Engine 的工具入口。Router 和 Engine 迁移到 Harness，并不要求移除 Worker 一侧的 MCP。

前期也考察过 app-server dynamic tools。基于本地 Codex 0.166.0 的协议与源码检查，动态工具涉及实验能力和客户端回调；多个客户端订阅同一 Thread 时，还需要处理工具调用的响应归属。考虑到用户会接入原生 CLI，首版采用 MCP，暂不以 dynamic tools 作为主反馈通道。

建议 MCP 仅在本地监听，为 Worker 分配独立凭据。服务端从凭据解析 Worker 身份，校验其 Session 代次和 Assignment 归属，不信任请求正文自行声明的发送者。凭据不进入状态展示、日志正文或可复制的终端命令。

## Effects 如何保证后台执行

Effect 是持久化的待执行动作。例如「给 Worker 发送消息」和「通知 Router」都是 Effect。它与业务状态在同一个 SQLite 事务中写入，事务提交后才执行实际 I/O。

这样可以避免状态已经写入、进程却在发消息前退出导致动作丢失。重启后，运行时读取剩余队列继续执行。

首版建议保留启动或恢复 Worker、投递 Worker 消息、通知 Router、停止运行等动作类型。原型中的外部渠道回复、候选工作评估等类型不纳入。

### 投递保证与失败处理

- 同一 Worker 的消息有序投递，不同 Worker 可并发运行。
- 消息使用稳定 ID，并保存投递回执与可用的原生 Turn ID。
- 临时忙碌应延后投递；明确失败记录原因并按策略重试。
- 外部调用已成功、本地尚未保存回执时崩溃，会产生结果不确定的窗口。恢复时先核对原生状态；无法确认就标记待核实，避免盲目重复启动工作。
- 通知使用稳定业务 ID，通过 DSH inbox 的去重机制防止重复唤醒。
- 取消分派时，要分别处理未执行 Effect 和已开始的原生运行；从队列删除记录不能替代中断操作。

Effects 队列本身不能保证 exactly-once。Effect 执行成功也不代表工作完成。例如发送消息成功，只能说明投递动作完成。

原型会合并同类型、同 key 的待执行 Effect。复用时必须区分可合并的状态刷新和不可覆盖的独立消息；消息应按独立 ID 保存，不能因为复用 Worker ID 就覆盖前一条输入。

## 原生会话与运行管理

### 打开同一个 Worker

用户打开的是 Engine 已经绑定的 Codex Thread，必须能看到此前分派和讨论内容。创建另一个相似会话不能满足这个需求。

旧项目已有基于远程 app-server 的 CLI 接入路径，形式为 `codex resume --remote ... THREAD_ID`。新插件需重新验证当前 Codex 版本的连接、认证、恢复和多客户端行为；文中的命令形式不是可直接执行的完整命令。

首版至少提供可复制的安全接入命令。自动打开终端属于同一入口的体验完善。Codex App 的接入能力待单独验证。

### 用户直聊期间如何协调

原生会话承接后续讨论，Router 无须逐条转发，因而暂不需要原型那样的 thread/issue 订阅系统。

仍需解决 Engine 与用户同时发言的问题。建议提供显式的「暂停自动投递 / 恢复自动投递」能力。暂停时 Router 消息保留在队列，Worker 仍可反馈结果。仅观察到终端已打开，不足以推断用户何时结束讨论。

这一机制和忙碌消息策略一起验证后再定案，不在首版引入自动猜测用户意图的切换逻辑。

### 权限与执行配置

保存 Worker 的工作目录、模型、必要指令、权限策略、MCP 配置及版本信息。恢复和轮换时重新应用配置，并将不兼容项报告为明确错误。

是否默认使用 bypass mode 尚未确定。当前方案不把 bypass 写成默认值，也不允许恢复会话时静默改变权限策略。原生审批请求由哪个客户端处理、没有终端接入时如何提示，是首个集成验证中的必要项目。

### 上下文轮换

以下保留原始设计方向。2026-11-28 的实现将 Worker 轮换放在 Engine / Dispatcher，交接正文不经过 Router；Router 自身轮换暂缓。当前配置、空闲边界、暂停规则和失败处理以 README 为准。

目标是上下文不足时能够自动换用新会话，保留 Worker 身份和正在进行的 Assignment。

建议轮换过程为：暂停新投递，生成并保存交接内容，创建后继 Thread，注入工作目标、约束、当前结论、产物位置及未决问题，验证恢复成功后更新绑定并继续投递。旧会话保留可查。

轮换需要维护 Session 代次，防止旧会话的迟到反馈覆盖新状态，也要明确提示用户终端入口已变化。旧会话的反馈可以留档，但不能继续驱动当前工作。

自动触发的信号、阈值、与 Codex 自身压缩机制的关系，以及来不及总结时的恢复策略都待确定。不能把「能启动新 Thread」等同于「已实现可靠的自动接续」。

### 状态与重启恢复

Worker 列表至少显示名称、当前工作、执行状态、最近活动、阻塞原因、待投递消息数和原生会话入口。查看详情时可以追踪分派、反馈及其投递情况。

启动时先恢复本地记录，再检查 app-server 进程、连接和 Thread，核对进行中的工作，然后恢复队列。连接断开时显示状态未知或恢复中，不能直接认定工作失败。

恢复期间不得因旧 PID 或旧回执存在就假定会话可用。进程识别、会话持久化目录、终端退出与 Worker 停止之间的关系，需要形成可重复验证的规则。

## 建议的工具边界

下面使用的是能力名称，最终工具名和参数另行定稿。

| 调用者 | 能力 | 返回或效果 |
| --- | --- | --- |
| Router | 创建 Worker | Worker ID、当前初始化状态 |
| Router | 分派工作 | Assignment ID、受理状态 |
| Router | 发送消息 | Message ID、投递状态 |
| Router | 查询 Worker / 工作 | 运行状态、最近反馈、消息状态、会话入口 |
| Router / 用户 | 暂停、恢复投递或停止运行 | 明确区分队列控制和原生运行控制 |
| Worker | 反馈进展、问题、阻塞或结果 | 持久化回执，并按类别安排通知 |
| 用户 | 打开 Worker | 接入同一原生 Thread 的命令或打开动作 |

创建和投递工具不能等待整份工作结束才返回。关键写操作需要幂等键；同一请求重试应返回原记录，不能多建一个 Worker 或多启动一次工作。

Worker 的工具权限只覆盖自己的协作范围。首版不要求 Worker 再创建下级 Worker，也不要求任意 Worker 之间直接通信。

## 如何复用现有项目

### dsh-superagent-prototype

该原型围绕单个 GitHub 仓库的工作流程组织，主要路径为：外部 Source 产生 Trigger，Engine 组织评估与 Router 决策，再创建 Ticket 和 Assignment，由 DshExecutor 驱动 DSH Worker。

它已经具备异步通知、独立 Worker 上下文、订阅后直接向 Worker 投递，以及用户在 Worker 会话中直接输入的能力。它并非把所有 Worker 对话都交给 Router 转发。

| 部分 | 处理建议 |
| --- | --- |
| SQLite 事务与 Effects | 选择性复用，实现持久化动作和重试 |
| Router 侧 inbox 投递与去重 | 复用并适配新消息模型 |
| Harness 插件注册、健康检查、关闭处理 | 复用组织方式及适用代码 |
| DshExecutor | 参考接口，新增 Codex Adapter |
| Ticket 与 Worker 生命周期绑定 | 改为独立的 Worker、Assignment、Session |
| GitHub 启动检查、外部 Trigger、PR 关闭规则 | 不纳入本插件 |
| DSH Worker 专用工具和会话装饰 | 拆出 Router 所需部分，Worker 改走 MCP |

仅替换 Executor 可以支持原型原有的接单和执行流程，但还不能实现本方案完整的 Worker 生命周期。原型的会话创建、工具授权和工作结束规则也依赖 Ticket 及 DSH，需要一起调整。

原型中的 Ticket 是内部工作记录，不能直接当作需求 Task。本方案也需要 Assignment，只是不沿用原型的外部接单规则。

### super-agent-router

旧项目已有 app-server 启动、Thread 创建和恢复、MCP 配置注入、原生 CLI 连接等实现，可作为 Codex Adapter 的参考。通用 Adapter 中不应保留旧项目固定注入的 Compiler / Executor 指令和黑板依赖。

新仓库先建立模块边界，再选择性移植。首版已建立独立的 Engine、SQLite Store、Effects、Codex Adapter、Worker MCP 和 DSH 接入模块。

## 实施顺序与验收

### 先验证最小通信链路

先完成 Router 派工、创建持久 Codex Thread、打开同一 CLI 会话、用户直接讨论、Worker 通过 MCP 反馈、Router 被异步唤醒，以及重启恢复。

这一步优先验证最有可能影响方案的假设：同会话多客户端接入、审批响应归属、DSH inbox 唤醒、进程恢复和消息去重。遇到限制后再调整接口，避免先铺开完整工具集。

### 再补齐协作运行能力

在通信链路可用后补齐工作和消息状态、查询展示、忙碌排队、暂停投递、取消、配置恢复及错误处理。最后完成上下文轮换；自动轮换仍属于目标范围，但不能在验证前承诺其可用性。

### 验收场景

| 场景 | 通过标准 |
| --- | --- |
| Router 派工 | 工具返回受理结果后 Router 可以结束轮次，Worker 继续运行 |
| 终端直聊 | 用户进入同一 Thread，能看到此前内容，输入无需 Router 转发 |
| Worker 主动反馈 | MCP 返回持久化回执，必要反馈能送达并唤醒 Router |
| Worker 一轮结束 | 运行状态更新，但不误判整个 Assignment 完成 |
| Worker 忙碌或用户在讨论 | Router 输入有明确排队或暂停行为，不静默丢弃 |
| 重复请求和崩溃恢复 | 已知完成的操作不重复执行；不确定结果可见并可核查 |
| 运行配置恢复 | 工作目录、模型、权限和 MCP 配置符合保存记录 |
| 上下文轮换 | 新会话接续同一工作，旧反馈不污染当前状态，入口更新可见 |

测试重点放在真实失败边界，包括事务提交后的退出、远程成功但回执未落盘、CLI 和 Engine 同时输入、MCP 重复上报以及旧会话迟到反馈。文档阶段不声称这些场景已经通过。

## 待定事项

| 事项 | 当前方向 | 需要确定的细节 |
| --- | --- | --- |
| Worker / Assignment 生命周期 | 身份和工作分开保存 | 状态枚举、复用和结束规则 |
| MCP 契约 | 本地认证、持久化反馈、自动安排通知 | 工具名、参数、幂等键、凭据更新 |
| 人机同时输入 | 普通消息排队，讨论时可暂停自动投递 | 竞争处理和恢复入口 |
| app-server 进程管理 | 独立进程，由 Adapter 管理 | 每 Worker 独立还是共享、退出与重连 |
| 权限策略 | 显式保存并恢复 | bypass 默认值、审批客户端归属 |
| Router 通知 | 关键反馈唤醒，普通进展留档 | 忙碌时投递、去重及通知合并规则 |
| 上下文轮换 | 保持 Worker 身份，替换 Thread | 触发信号、交接内容、失败回退 |
| Codex App 入口 | 后续验证 | 是否可以打开同一受管会话 |

这些问题应在实现相应模块前解决。当前文档固定的是架构边界和通信方向，接口细节仍允许根据集成验证调整。

## 设计依据

方案依据本次会话中的产品决策，以及此前对以下本地代码的检查。路径记录用于追溯，不是新仓库的运行依赖。

原型仓库：`/Users/bytedance/Desktop/project/dsh-superagent-prototype`，检查版本为 `a459b4b0522051f0f00c71f68595c69616025e01`。

- `src/core/engine.ts`：Engine 入口和内部职责。
- `src/core/ports.ts`：Executor 等接口。
- `src/app/effects.ts`、`src/app/store.ts`：Effects 队列与事务。
- `src/app/delivery.ts`、`src/app/sessions.ts`：DSH 投递、去重和会话管理。
- `src/executor/dsh.ts`：DSH Worker 驱动及直接用户输入。
- `src/deployment.ts`：原型启动时的 GitHub 依赖。

旧项目：`/Users/bytedance/Desktop/personal-project/super-agent-router`。

- `internal/adapter/codex/adapter.go`：app-server、Thread 和 MCP 配置。
- `internal/adapter/codex/rpc.go`：原生客户端请求处理边界。
- `internal/transport/mcp/server.go`：Worker 反馈入口。
- `docs/2026-11-23-usage-review.md`：使用过程复盘。

Codex 协议参考：[App Server 官方文档](https://developers.openai.com/codex/app-server/)。此前协议检查基于本地 Codex 0.166.0；实现时应固定并验证实际使用的版本，不能据此推断所有版本和客户端行为一致。
