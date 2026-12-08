# Smith 术语表

> **会话**回答“这是哪段对话”，**任务**回答“现在接着做哪件事”，**权限**回答“这次能怎样使用这个工具”，**审批**回答“用户是否同意眼前这一次操作”。下面记录当前内核的含义，方便讨论后续设计。

## 从一段对话看轮、步和任务

假设你打开一段空白对话，说「把这段内容存成草稿」。模型先问文件名；你回答后，它请求写入；你批准后，它回复「已保存」。假设这三次模型回复都已写入历史：

| 发生了什么 | 代码里发生了什么 | 会话累计 |
| --- | --- | --- |
| 你提出保存草稿 | 新的独立输入写入一条用户消息，并创建一个 `taskId` | 1 轮，0 步 |
| 模型问「文件叫什么？」 | 第一条助手消息带有 `ask_user` 调用。内核保存问题，等待回答 | 1 轮，1 步 |
| 你回答「草稿.md」 | `resume(callId, answers)` 把答案记为工具结果，继续原任务 | 1 轮，1 步 |
| 模型请求写入，工具需要审批 | 第二条助手消息带有 `write_file` 调用。内核保存预览，等待批准 | 1 轮，2 步 |
| 你批准，文件写入，模型回复「已保存」 | `approvals.approve(approvalId)` 处理这次写入；最后一条助手消息又计一步 | 1 轮，3 步 |

下一次你独立提出「再写一份摘要」，仍可沿用同一个 `sessionId`，新任务会得到另一个 `taskId`，累计轮数变为 2。[轮步计数](src/session/manager.ts) · [任务开始与恢复](src/kernel/runtime/turn.ts)

## 对象与计数

| 术语 | 代码对应 | 什么时候用这个词 |
| --- | --- | --- |
| 窗口、标签页 | 宿主界面；内核没有用来授权的 `windowId` | 说用户在哪里操作时用“窗口”。讨论权限时进一步说明是按标签页、会话还是项目隔离。 |
| 宿主 | 调用 `new Smith(...)` 和 `smith.open(...)` 的应用，例如 Web 端 | 它选择模型、仓库和工具授权，也负责显示问题与审批预览。 |
| 会话 | `sessionId` 是仓库查找键；`SessionMeta` 存标题等目录信息，`Session` 存历史和执行进度 | 说“重新打开昨天那段对话”时，找的是这个 ID。在同一仓库内，两个窗口可以打开同一会话。 |
| 项目 | `Project`，会话用可选的 `projectId` 加入 | 统一设置成员会话共享的目录和权限。 |
| 工作区 | `WorkspaceRecord.id` 即关联里的 `workspaceId` | 一个可以被项目或会话引用的文件空间。删除会话后仍可使用。 |
| 工作区关联 | `WorkspaceMount.id` 即工具使用的 `mountId` | 记录哪个目录在这段会话或这个项目中可读或可写。 |
| 会话控制器 | `smith.open(...)` 返回的 `AgentRuntime` 实例 | 宿主通过它发送、补充、回答或批准。每次打开都会创建控制器，重新打开已有会话可沿用原来的会话 ID。 |
| 会话输入队列 | 宿主调用 `agent.inputQueue`，由 `sessions.inputQueue` 保存条目 | 按 Enter 新增一条带独立 ID 的输入，`taskId` 初始为 `null`。编辑、删除和立即发送都用这个输入 ID。立即发送还需传入界面看到的任务 ID，成功后在同一轮继续。 |
| 任务 | `Session.taskId` 和快照中的 `active`、待办等字段 | 一次执行可以请求模型多次，也可以挂起后继续。执行状态存在会话快照里。对工具传入的 `ExecutionScope.executionId` 与当前 `taskId` 是同一个值。 |
| 对话轮 | `countConversationProgress(history).turns` | 一条独立用户消息计一轮。运行中补充的 `steer` 消息、对提问的回答和审批点击都不另计轮。轮数由历史算出，当前没有单独的 `turnId`。 |
| 模型请求轮次 | `Session.rounds`，由 `runModelRound` 更新 | 用来检查**当前任务**的模型请求预算。开始新任务时归零。“这段对话有几轮”看上一行。 |
| 对话步 | `countConversationProgress(history).steps` | 历史中一条助手消息计一步，包括只提出工具调用的消息。一条消息可以要求调用多个工具。当前没有单独的 `stepId`。 |
| 计划步骤 | `PlanSnapshot.steps` 中带说明和进度的一项 | 用来跟踪“收集资料、起草、校对”之类的待办，与界面按助手消息统计的步数分别计算。 |
| 执行动作 | `TurnAction`，由 `TurnExecution` 处理 | 源码里看到 `Turn` 时要看上下文。开始输入、回答问题、处理审批都是执行动作，处理一个动作并不一定新增一轮对话。 |
| 执行链路 | `EventOrigin.traceId`、`subTraceId`、`agentId` | 查日志时用：哪次链路、哪条子链路、哪个 Agent 发出了事件。委派给子 Agent 时可以共用父链路的 `traceId`，同时创建独立会话和 `subTraceId`。 |

通常一个独立提问会同时开启一轮对话和一个任务，所以两者看起来很像。一个能区分它们的例子是**重试中断的工具操作**：内核可分配新的 `taskId`，而历史中没有新增独立用户消息，轮数就不增加。[会话定义](src/interfaces/session.ts) · [控制器装配](src/smith.ts) · [执行动作](src/kernel/runtime/types.ts) · [操作重试](src/kernel/runtime/operations.ts) · [子任务链路](src/host/orchestration/orchestrator.ts)

## 工具、授权与审批

| 术语 | 代码对应 | 它回答的问题 |
| --- | --- | --- |
| 工具与工具调用 | `ToolSpec` 描述工具，`ToolCall` 描述一次调用 | `write_file` 是工具名；“用这些参数写入草稿”是一次调用。调用的 `id` 在回传结果时叫 `callId`，用来把请求与结果配对。 |
| 可见性 | `Visibility` | 模型怎样发现工具？`resident` 常驻，`discoverable` 可搜索后展开，`internal` 供工具内部调用。 |
| 授权规则 | `Grant`、`ToolGrants` | 宿主给这个控制器的工具配置了什么？例如 `read_file` 常驻且允许，`write_file` 常驻但需要先问。 |
| 有效权限 | `ScopedTools.permission(name)` 返回 `Permission` | 此刻能怎样调用这个已注册工具？`allow` 直接执行，`ask` 需要审批，`deny` 拒绝。注册表还会检查联网、删除等限制。 |
| 任务的资源范围 | `ToolScope`，可保存在 `Session.toolScope` | 这次任务针对哪个范围、哪个版本？例如文件工具用它核对项目目录权限。它和按工具名查询的授权各管一层。 |
| 向用户提问 | 内置工具 `ask_user` → `Session.pending` → `resume(callId, answers)` | “文件名是什么？”答案补充任务所需的信息。宿主用 `allowAskUser` 控制是否开放这项能力。 |
| 请求审批 | `PendingApproval` → `Session.approval` → `approvals.approve(approvalId)` 或 `approvals.deny(approvalId)` | “同意这次写入吗？”`approvalId` 指向这份预览。目标变化导致预览过期时，需要重新确认。 |
| 操作标识 | `operationId` | 工具已经派发、任务却中断时，用它核实外部操作有没有完成，避免把同一次写入又做一遍。 |

**说“拒绝”时要说清对象。** “把工具权限设为 `deny`”会持续拒绝该工具，直到授权改变。“拒绝本次审批”会记入当前任务的 `Session.denied`：同一工具用相同参数重试会被拦下；新任务清除这项记录。如果授权仍是 `ask`，下次遇到需审批的操作还会再问。[权限计算](src/kernel/tools/registry.ts) · [提问与审批分支](src/kernel/runtime/tool-batch.ts) · [审批决定](src/kernel/runtime/approval.ts)

**说“始终允许”时要说清范围和期限。** 当前内核由宿主在 `smith.open({ sessionId, grants, ... })` 时传入授权，执行时再查询。`approvals.approve()` 只处理一次调用。若产品决定“仅此会话始终允许，刷新后仍有效”，宿主需要按会话保存并恢复该工具的授权；两个控制器共用同一张可变授权表时，修改会影响两者。这是后续需要对齐的产品选择。[会话授权装配](src/smith.ts) · [授权查询接口](src/interfaces/tools.ts) · [授权快照](src/kernel/tools/grants.ts)
