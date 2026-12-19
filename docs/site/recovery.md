# 页面刷新后怎样恢复会话

> **通俗解释**：网页刷新会清掉正在显示的内容。只要任务进度已经保存，重新打开时就能根据记录继续处理。

事件适合更新正在打开的界面。刷新后，用原来的 `sessionId` 重新 `smith.open(...)`，再读一次状态。浏览器或进程重启后要读到同一份数据，需要事先装配[持久化会话仓库](./sessions)。默认的内存仓库只在当前实例的生命周期内保留数据。

## 第一步：判断现在该显示什么

> **通俗解释**：先读保存的状态，确认是空闲、等用户决定，还是上一次执行中途失联。

```ts
const chat = smith.open({ sessionId, systemPrompt, tools })
const state = await chat.state()
if (!state.ok) throw new Error(state.msg)
if (state.data.status === 'suspended' && state.data.suspension.reason === 'approval') {
  const { callId, preview } = state.data.suspension
  // 交给宿主的审批界面。用户确认后发送 { kind: 'approve', callId }。
  console.log(callId, preview)
}
```

| 状态 | 宿主下一步 |
| --- | --- |
| `idle` | 显示历史，可以发送新消息 |
| `suspended`，原因 `question` | 用保存的问题重建表单，发送 `{ kind: "answer", callId, answers }` |
| `suspended`，原因 `approval` | 显示保存的预览，发送 `approve` 或 `deny` |
| `suspended`，原因 `budget` 或 `error` | 提供"继续"或"重试"按钮，也可以停止 |
| `running` | 另一个窗口正持有会话锁执行；观察事件，需要时发送 `stop` |
| `stalled` | 上次执行中途失联。让用户选择 `{ kind: "resume" }` 继续，或 `{ kind: "stop" }` 结束 |

失联时 `send` 返回 409，必须先恢复或停止。恢复时运行时先把已开始、但没有结果的有副作用调用记为结果未知，再从检查点继续执行；没开始的调用和只读调用直接重做。

## 第二步：核实中断时的外部写入

> **通俗解释**：程序可能写完文件却没来得及记下结果。恢复时先查文件到底有没有改，再决定是否重试。

进程可能在工具写入成功之后、记录结果之前退出，停止时宽限期内没返回的调用也一样。这些调用在历史里记为结果未知，同时进入会话快照的 `unverified` 清单，带着 `operationId` 和原调用。它们不阻止新任务：每个新任务开始前，运行时自动核实一遍。

宿主也可以手动处理：

| 方法 | 作用 |
| --- | --- |
| `chat.checkOperation(operationId)` | 任何状态下都可以调用，交给工具的 `checkOutcome` 查询 |
| `chat.command({ kind: "retryOperation", operationId })` | 空闲时重新执行这次调用，沿用原 `operationId`，便于工具去重 |

| 核实结果 | 运行时的处理 |
| --- | --- |
| 外层 `Result.ok === false` | 本次核实失败，保留待核实项，此时仍无法判断原操作是否完成 |
| `completed` | 把真实结果写回历史中原来那条消息，移出待核实清单。结果本身也可能是业务失败 |
| `not_completed` | 把原消息改为"没有生效"，移出待核实清单；宿主可以让用户决定是否重试 |
| `unknown` | 保留待核实项，提示用户检查目标系统。再次执行可能重复产生副作用 |

传入 `requireNotCompleted: true` 可要求重试前必须确认原操作未生效。重试需要审批时，拒绝、取消或预览失败都会保留原操作的核实记录。重试成功后移除待核实记录。如果替代调用中断，沿用原操作 ID 核实。

### 写入文件后怎样核实

`write_file` 和 `edit_file` 共用每个会话最近一次成功写入的回执。对同一目标、同一组参数和同一次执行，回执可还原写入时返回的版本。随后手工修改文件不会改变这次操作的历史结果。

默认回执保存在内存中。Web 宿主把 `new FileWriteReceipts(store)` 交给文件工具，并将它登记为会话清理资源。写入和保存回执之间中断、回执被下一次写入替换、或无法核对目标时，结果保留为 `unknown`。访问权限被撤销时，核实会返回权限错误。

## 第三步：验证真的跨进程恢复了

> **通俗解释**：这个步骤用真实的临时数据库和新进程验证：旧程序退出后，新程序还能读到并继续处理任务。

在仓库根目录执行下面的命令。该测试创建临时 SQLite 数据库，在不同 Node 进程里覆盖四种情况：挂起的问题在新进程里回答；执行中崩溃后用 `resume` 继续；崩溃后发消息得到 409，停止后再发送；崩溃前排队的消息在新进程里开始任务。

```sh
npm run build
node --test dist/tests/sqlite-restart.js
```

源码：`src/kernel/runtime/agent.ts`（状态与命令入口）、`src/kernel/runtime/operations.ts`（核实）、`tests/sqlite-restart.ts`（跨进程测试）。
