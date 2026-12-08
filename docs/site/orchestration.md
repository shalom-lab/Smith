# 多 Agent 与 Worker

> **通俗解释**：多 Agent 是把工作分给不同角色。Worker 是把执行放到另一个线程，两者解决的是不同问题。

委派解决一个任务由哪些角色执行；Worker 解决控制器在哪个执行环境运行。两项能力可以分别装配。

## 委派契约

> **通俗解释**：主 Agent 可以按角色派出子 Agent，每个子 Agent 拿到自己的任务和允许使用的工具，再汇报结果。

`Delegation.roles` 列出可用角色。`spawn?(request, origin, signal, caller?, scope?)` 接收任务、角色、父链路、取消信号以及可选调用方权限和任务范围，返回 `Promise<Result<AgentReport>>`。报告包含 `agentId`、`sessionId`、`subTraceId` 与文本。需要让另一个角色回答结构化问题时，使用 `answer?` 返回 `Answer[]`。

`Orchestrator` 根据 `AgentRole` 选择提示、工具授权、可继续委派的角色和模型请求上限。`OrchestratorOptions` 控制并发数、队列和最大深度。池满时顶层请求可以排队，嵌套委派会被拒绝，避免父任务占住所有槽位后等待子任务。等待人类输入时由宿主配置的 `handleWaiting` 决定怎样继续。[协议](https://github.com/shalom-lab/Smith/blob/83b3636/src/host/orchestration/protocol.ts) · [编排器](https://github.com/shalom-lab/Smith/blob/83b3636/src/host/orchestration/orchestrator.ts) · [编排测试](https://github.com/shalom-lab/Smith/blob/83b3636/tests/orchestration.ts)

## Worker 边界

> **通俗解释**：Worker 让模型和工具在后台线程工作，界面通过消息接收结果和进度。

宿主侧使用 `WorkerAgentClient`，Worker 侧用 `bindWorkerAgent(port, runtime, events?)` 绑定已有的控制器。`WorkerPort` 提供消息传递和事件监听。模型凭据、存储驱动和工具实现由实际执行控制器的一侧装配，调用方接收可传输的结果与事件。示例展示了如何连接两端。[Worker 接口](https://github.com/shalom-lab/Smith/blob/83b3636/src/host/worker.ts) · [参考宿主](https://github.com/shalom-lab/Smith/blob/83b3636/examples/smith-worker.ts)
