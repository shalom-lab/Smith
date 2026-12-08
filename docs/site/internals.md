# 内部协作接口

> **通俗解释**：这里讲 Smith 内部模块怎样传递任务和结果，适合想改内核的人顺着调用关系读代码。

维护者可以按下面的调用路径定位代码。表内的模块路径相对于 `src/`。这些内部函数由运行时连接，宿主可通过[公开入口](./interfaces)获得相应能力。

## 消息进入执行循环

> **通俗解释**：新消息、回答问题和批准操作最后都会交给同一个任务执行流程处理。

| 调用方 → 被调用方 | 传入与返回 | 状态归属 |
| --- | --- | --- |
| `AgentRuntime.start → executeAction → advance` | 内部 `Action` 携带用户输入、追问答案、审批决定、重试请求或补充输入恢复指令，结果为 `Promise<Result<Outcome>>` | 控制器取得执行权后推进指定会话。每一类动作核对其对应的等待记录 |
| `advance → loop` | 当前 `Session`、取消信号及可选初始模型绑定 | 消费剩余工具调用或组织下一次模型请求，以模型请求预算限制循环 |
| `agent → session-io.readRecent/loadForUpdate` | `SessionIoOptions { sessions, sessionId, requireExisting? }`，可选事件来源；返回快照或空值 | 常规读取使用近期历史；若需要更新的快照有在途调用或待核实操作，则读取完整历史 |
| `session-io.saveSession` | 当前快照、I/O 选项、可选 `SaveHooks`，返回 `Result<void>` | 按快照类型完整保存或增量保存。活动任务的检查点写入成功后才通知补充输入可以入队 |

[运行循环](https://github.com/shalom-lab/Smith/blob/83b3636/src/kernel/runtime/agent.ts) · [快照读写](https://github.com/shalom-lab/Smith/blob/83b3636/src/kernel/runtime/session-io.ts)

## 工具执行前后

> **通俗解释**：调用外部工具前后要记录进度，这样遇到取消或程序退出时，回来才能判断做到哪一步。

`RuntimeServices` 为审批、提问和输入队列模块提供 `sessionId`、`sessions`、`tools`、事件出口，以及可选的委派和交互能力。`origin` 关联本次链路，`startedTask` 约束操作所对应的活动任务。`wakeAfterOwner()` 通知控制器在现有执行者释放后继续处理输入。

| 内部模块 | 交接点 | 失败或恢复时的行为 |
| --- | --- | --- |
| `ask-user` | `handleAskUser` 把工具提问交给宿主或允许的委派目标 | 等待用户时保存带 `callId` 的问题 |
| `approval` | `waitForApproval` 准备等待记录，`decide` 消费决定，`markOperation` 标记副作用，`recordResult` 记录结果 | `reconcile` 对照操作身份查询执行结果，避免盲目重放 |
| `input-queue` | 追加输入、读取并消费回执、唤醒后续任务 | 校验目标任务或模型路由，避免补充输入进入错误会话进度 |
| `interruption` | 通过会话仓库和保存回调记录中断 | 保留待核实操作的信息，供宿主重新载入检查 |

[运行时服务](https://github.com/shalom-lab/Smith/blob/83b3636/src/kernel/runtime/services.ts) · [审批](https://github.com/shalom-lab/Smith/blob/83b3636/src/kernel/runtime/approval.ts) · [输入调度](https://github.com/shalom-lab/Smith/blob/83b3636/src/runtime/inbox-queue.ts) · [中断](https://github.com/shalom-lab/Smith/blob/83b3636/src/kernel/runtime/interruption.ts)
