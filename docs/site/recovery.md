# 页面刷新后怎样恢复会话

> **通俗解释**：网页刷新会清掉正在显示的内容。只要任务进度已经保存，重新打开时就能根据记录继续处理。

事件适合更新正在打开的界面。刷新后，先用原来的 `sessionId` 读取已保存的检查点。浏览器或进程重启后要读到同一份数据，需要事先装配[持久化会话仓库](./sessions)。默认的内存仓库只在当前实例的生命周期内保留数据。

## 第一步：判断现在该显示什么

> **通俗解释**：先读保存的状态，确认是正常对话、等用户回答、等审批，还是执行尚未结束。

```ts
import { getSessionStatus } from 'smith-agent-harness'

const result = await getSessionStatus(smith.sessions, sessionId)
if (!result.ok) throw new Error(result.msg)
const state = result.data
if (state?.status === 'waiting_approval') {
  const { approvalId, preview, call } = state.pending
  // 交给宿主的审批界面。用户确认后将这个 approvalId 传给 chat.approve。
  console.log(call.name, approvalId, preview)
}
```

| 检查点 | 宿主下一步 |
| --- | --- |
| `null` | 当前仓库没有这段会话。先核对仓库和 ID，再决定是否新建 |
| `idle` | 显示历史，可以发送新消息。仍要检查 `unresolvedOperations` |
| `waiting_user_reply` | 用保存的问题重建表单，调用 `chat.resume(pending.callId, answers)` |
| `waiting_approval` | 显示保存的预览。用户操作后调用 `approve` 或 `deny`，继续按返回的状态渲染 |
| `unfinished` | 检查点记录任务仍活动。另一个窗口可能仍持有执行权；先观察进度，结合共享会话锁协调后续输入 |

状态摘要里的审批记录只公开展示与操作所需的字段。工具的前置条件令牌保存在内核快照里，宿主只需回传审批 ID。需要消息总数时传入 `{ includeMessageCount: true }`。该值包含历史里的各种角色消息，不能直接当成用户提问次数。

## 第二步：核实中断时的外部写入

> **通俗解释**：程序可能写完文件却没来得及记下结果。恢复时先查文件到底有没有改，再决定是否重试。

进程可能在工具写入成功之后、记录工具回执之前退出。`state.unresolvedOperations` 提供 `operationId` 和工具名。宿主调用 `chat.operations.check(operationId)`，注册工具的适配器负责查询结果。

| 核实结果 | 内核与宿主的处理 |
| --- | --- |
| 外层 `Result.ok === false` | 本次核实失败，显示错误。此时仍无法判断原操作是否完成 |
| `completed` | 内核把已知回执补回原历史位置，清理对应的待核实记录。回执本身也可能是业务失败 |
| `not_completed` | 可以向用户提供显式重试。传 `{ requireNotCompleted: true }` 会在重试入口再次核实 |
| `unknown` | 保留待核实项，提示用户检查目标系统。再次执行可能重复产生副作用 |

重试需要审批时，拒绝、取消或预览失败都会保留原操作的核实记录。已确认未完成的原操作在替代调用接管后退出待核实列表。如果替代调用中断，使用新操作 ID 核实。

### 写入文件后怎样核实

`write_file` 和 `edit_file` 共用每个会话最近一次成功写入的回执。对同一目标、同一组参数和同一次执行，回执可还原写入时返回的版本。随后手工修改文件不会改变这次操作的历史结果。

默认回执保存在内存中。Web 宿主把 `new FileWriteReceipts(store)` 交给文件工具，并将它登记为会话清理资源。写入和保存回执之间中断、回执被下一次写入替换、或无法核对目标时，结果保留为 `unknown`。访问权限被撤销时，核实会返回权限错误。

## 第三步：验证真的跨进程恢复了

> **通俗解释**：这个步骤用真实的临时数据库和新进程验证：旧程序退出后，新程序还能读到并继续处理任务。

在仓库根目录执行下面的命令。该测试创建临时 SQLite 数据库，在不同 Node 进程里写入待回答问题、载入旧检查点并回答，同时覆盖生成中断和排队输入的恢复。

```sh
npm run build
node --test dist/tests/sqlite-restart.js
```

[状态查询实现](https://github.com/shalom-lab/Smith/blob/83b3636/src/session/status.ts) · [副作用核实实现](https://github.com/shalom-lab/Smith/blob/83b3636/src/runtime/approval.ts) · [跨进程测试](https://github.com/shalom-lab/Smith/blob/83b3636/tests/sqlite-restart.ts)
