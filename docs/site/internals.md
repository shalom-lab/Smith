# 内部协作接口

> **通俗解释**：这里讲 Smith 内部模块怎样传递任务和结果，适合想改内核的人顺着调用关系读代码。

维护者可以按下面的调用路径定位代码。模块路径相对于 `src/kernel/runtime/`。这些内部函数由运行时连接，宿主通过[公开入口](./interfaces)获得相应能力。

## 消息和命令进入执行

> **通俗解释**：用户的话和按钮操作走两条入口，最后都变成一次提交，再交给同一个步循环。

| 调用方 → 被调用方 | 传入与返回 | 状态归属 |
| --- | --- | --- |
| `AgentRuntime.send → sessions.commit` | 把消息加进输入队列，返回 `Result<TaskOutcome>` | 入队即持久化；随后在会话锁下按状态开始任务、并入插话或解除挂起 |
| `AgentRuntime.command → commands.resolveCommand` | 命令和当前会话记录，返回要提交的 `SessionChange` 或 409 | 命令合法性只在这里判断；`stop` 单独由 `stop.ts` 处理，不需要等锁 |
| `runner.startTask → prepareTask` | 解析模型、取得授权范围、核实遗留操作，再提交"取出消息、写入历史、建立检查点" | 启动阶段已登记为活动任务，期间停止会把消息作为草稿退回 |
| `runner.runTask → step.modelStep` | 会话记录、检查点、取消信号 | 每步开始前并入插话；预算用完、出错、需要审批或提问时提交挂起并返回 |
| `runner.runTask → tool-calls.executePending` | 检查点里的 `pending` 调用 | 开头连续的只读调用并行；有副作用的调用先提交 `started` 再分发 |

[运行时入口](https://github.com/shalom-lab/Smith/blob/main/src/kernel/runtime/agent.ts) · [命令规则](https://github.com/shalom-lab/Smith/blob/main/src/kernel/runtime/commands.ts) · [步循环](https://github.com/shalom-lab/Smith/blob/main/src/kernel/runtime/runner.ts)

## 工具执行前后

> **通俗解释**：调用外部工具前后要记录进度，这样遇到取消或程序退出时，回来才能判断做到哪一步。

运行时只通过 `ToolDispatcher` 接触工具：`describe(expanded)` 给出本任务可见的定义，`dispatch(call, ctx)` 返回 `done`、`suspend`（工具请求等用户回答）或 `approval`（需要用户批准，带预览和凭据），`checkOutcome(call, ctx)` 核实结果未知的调用。`ask_user` 和 `spawn_agent` 作为运行时本地工具交给分发器，与业务工具走同一条路径。

| 内部模块 | 交接点 | 失败或恢复时的行为 |
| --- | --- | --- |
| `tool-calls.ts` | 分发调用，把结果按调用顺序写进历史 | 超时或宽限期内没返回的有副作用调用记为结果未知，进入待核实清单 |
| `commands.ts` | `answer`、`approve`、`deny` 按 `callId` 解除挂起 | 批准时带凭据再分发一次；凭据过期由分发器重新预览，任务再次挂起 |
| `stop.ts` | 中止进行中的生成和工具，等待 `STOP_GRACE_MS` | 已开始的调用记为结果未知，未取走的消息作为草稿退回 |
| `operations.ts` | 新任务开始前和 `checkOperation` 时核实 | 已完成或未完成时改写历史中原来那条消息；仍无法确认时保留 |

[工具调用](https://github.com/shalom-lab/Smith/blob/main/src/kernel/runtime/tool-calls.ts) · [分发器](https://github.com/shalom-lab/Smith/blob/main/src/kernel/tools/dispatch.ts) · [停止](https://github.com/shalom-lab/Smith/blob/main/src/kernel/runtime/stop.ts) · [核实](https://github.com/shalom-lab/Smith/blob/main/src/kernel/runtime/operations.ts)
