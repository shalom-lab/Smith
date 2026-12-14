# 一次任务如何执行

> **通俗解释**：一次任务从用户发话开始。Smith 会反复询问模型、运行获准的工具，直到答完或需要人来接手。

在当前公开版本中，`AgentRuntime` 持有取消控制器、会话执行权和模型循环。一次用户输入可能要调用多次模型，期间可以暂停等待人类决定。

## 输入与恢复入口

> **通俗解释**：这张表是运行中的操作指南。根据当前停在回答、审批、排队还是运行，调用相应入口继续。

| 当前状态 | 调用 | 调用方应处理什么 |
| --- | --- | --- |
| 会话空闲 | `send(text)` 或 `run(input)` | 读取 `Result`，再按 `Outcome.status` 分支 |
| 修改或撤回待发消息 | `inputQueue.list()`、`inputQueue.update(inputId, text)`、`inputQueue.delete(inputId)` | 只操作尚未被领取的条目 |
| 把待发消息立即交给当前任务 | `inputQueue.steer(inputId, taskId)` | 模型生成中会中断本次请求，工具执行中会等到安全边界。原任务已结束时返回冲突，仍待发的条目保留原位 |
| 后面还有独立任务 | `inputQueue.add(text)`、`inputQueue.drain()` | 输入存入输入队列；排队成功和任务完成是两个时间点 |
| `waiting_user_reply` | `resume(callId, answers)` | 使用待回答记录的调用 ID 和结构化答案 |
| `waiting_approval` | `approvals.approve(approvalId)` 或 `approvals.deny(approvalId)` | 显示保存的预览，并回传同一审批 ID |
| 操作结果待核实 | `operations.check(operationId)` | 先确认副作用，再决定是否调用 `operations.retry(operationId)` |
| 需要停止 | `stop()` | 处理取消结果；已提交的外部操作仍可能需要核实 |

`run(input)` 返回当前任务的执行结果。`stop()` 返回停止请求的处理结果，后续任务的失败由队列报告。后续排队任务独立推进，需要等待这一轮消费结束时使用 `await runtime.inputQueue.drain()`。

`done` 返回最终文本。`truncated` 返回被截断的文本，宿主应显示截断状态。模型请求预算耗尽会走失败分支。等待回答和等待审批都属于成功返回的运行状态。

## 轮、任务与调用怎样对应

> **通俗解释**：会话像一本长期对话本，任务像其中一次要完成的工作，调用 ID 用来认领某个问题、工具或审批。

重新打开应用后，可按[会话恢复步骤](./recovery)区别等待审批、等待回答、执行未结束和副作用待核实这几种情况。

| 标识或计数 | 含义 |
| --- | --- |
| `sessionId` | 持续对话的身份，多次用户输入可以复用 |
| `Session.taskId` | 当前任务；工具读到的 `ExecutionScope.executionId` 与之相同 |
| `traceId`、`subTraceId` | 关联执行事件以及子 Agent 的链路 |
| `rounds` | 当前任务的模型轮次计数；一次模型回复可以提出多个工具调用 |
| `callId`、`approvalId`、`operationId` | 分别配对工具调用与结果、某次审批、需要核实的副作用 |

统计界面的“步数”时应声明采用模型轮次还是工具调用次数。用于恢复追问的参数是 `callId`，审批入口使用 `approvalId`。本页所依据的版本没有公开的 `resumeTask(taskId)` 方法。

[运行控制器](https://github.com/shalom-lab/Smith/blob/83b3636/src/runtime/agent.ts) · [Outcome 定义](https://github.com/shalom-lab/Smith/blob/83b3636/src/runtime/types.ts) · [审批与副作用核实](https://github.com/shalom-lab/Smith/blob/83b3636/src/runtime/approval.ts)

## 关闭执行器

调用 `await runtime.dispose()` 会关闭当前控制器并停止它的队列消费。已保存的提问、审批和排队输入仍归会话所有。重新打开会话后，由宿主决定何时继续。Worker 端口断开使用这一入口。

界面首次展示使用 `chats.getHistoryWindow(id)`。返回值包含近期消息、窗口之前的消息数 `offset` 和可用时的全局统计 `progress`。传入更大的最少消息数可以向前扩展窗口。旧索引缺少统计时，界面标明只统计已加载的消息。
