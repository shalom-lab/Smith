# 多 Agent 与 Worker

> **通俗解释**：多 Agent 是把工作分给不同角色。Worker 是把执行放到另一个线程，两者解决的是不同问题。

委派解决一个任务由哪些角色执行；Worker 解决控制器在哪个执行环境运行。两项能力可以分别装配。

## 委派契约

> **通俗解释**：主 Agent 可以按角色派出子 Agent，每个子 Agent 拿到自己的任务和允许使用的工具，再汇报结果。

`Delegation.roles` 列出可用角色。`spawn?(request, context)` 接收任务说明和 `DelegationContext`（父链路、取消信号、父授权、授权范围和子会话 ID），返回 `Promise<Result<AgentReport>>`，报告包含 `agentId`、`sessionId`、`subTraceId` 与文本。需要让另一个角色回答结构化问题时，用 `answer?` 返回 `Answer[]`。`outcome?` 在父任务停止或崩溃后按子会话 ID 核实子任务是否已经完成。

子会话 ID 由父调用的 `operationId` 推出，所以同一次委派重试或核实时总能找到同一个子会话。`Orchestrator` 根据 `AgentRole` 选择提示、工具授权规则、可继续委派的角色和步数预算，授权与父 Agent 的授权求交集。`OrchestratorOptions` 控制并发数、队列和最大深度。池满时顶层请求可以排队，嵌套委派会被拒绝，避免父任务占住所有槽位后等待子任务。子任务挂起时由宿主配置的 `handleSuspended` 决定怎样继续，不提供时停止子任务并报告失败。[协议](https://github.com/shalom-lab/Smith/blob/main/src/interfaces/orchestration.ts) · [编排器](https://github.com/shalom-lab/Smith/blob/main/src/host/orchestration/orchestrator.ts) · [编排测试](https://github.com/shalom-lab/Smith/blob/main/tests/orchestration.ts)

## Worker 边界

> **通俗解释**：Worker 让模型和工具在后台线程工作，界面通过消息接收结果和进度。

宿主侧使用 `WorkerAgentClient`（`send`、`command`、`state`、`checkOperation`），Worker 侧用 `bindWorkerAgent(port, runtime, events?)` 绑定已有的控制器。`WorkerPort` 提供消息传递和事件监听。模型凭据、存储驱动和工具实现由实际执行控制器的一侧装配，调用方接收可传输的结果与事件。示例展示了如何连接两端。[Worker 接口](https://github.com/shalom-lab/Smith/blob/main/src/host/worker.ts) · [参考宿主](https://github.com/shalom-lab/Smith/blob/main/examples/smith-worker.ts)
