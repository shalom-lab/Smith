# 公开接口索引

公共导入路径来自此版本的 `package.json.exports`。下表按宿主的工作列出主要契约，链接指向包含完整 TypeScript 定义的文件。

| 要做的事 | 接口与实现 | 使用约定 |
| --- | --- | --- |
| 创建与复用控制器 | [SmithOptions、SmithSessionOptions、SessionModels](https://github.com/shalom-lab/Smith/blob/83b3636/src/smith.ts) | [宿主接入](./host) |
| 发送、追问、审批、取消 | [AgentRuntime](https://github.com/shalom-lab/Smith/blob/83b3636/src/runtime/agent.ts) · [Outcome](https://github.com/shalom-lab/Smith/blob/83b3636/src/runtime/types.ts) | [状态与恢复入口](./runtime) |
| 处理结果、订阅事件 | [Result](https://github.com/shalom-lab/Smith/blob/83b3636/src/core/result.ts) · [EventSink、EventBus、AgentEvent、EventOrigin](https://github.com/shalom-lab/Smith/blob/83b3636/src/core/events.ts) | [结果与事件](./host) |
| 保存会话和互斥执行 | [SessionStore、PagedSessionStore、Session](https://github.com/shalom-lab/Smith/blob/83b3636/src/session/store.ts) · [SessionOwnership](https://github.com/shalom-lab/Smith/blob/83b3636/src/session/ownership.ts) · [IStorage](https://github.com/shalom-lab/Smith/blob/83b3636/src/storage/storage.ts) | [持久化契约](./sessions) |
| 管理会话目录与输入 | [ChatSessionManager](https://github.com/shalom-lab/Smith/blob/83b3636/src/session/manager.ts) · [SessionInbox、InputRoute](https://github.com/shalom-lab/Smith/blob/83b3636/src/session/inbox.ts) | [输入与队列](./runtime) |
| 接模型、选上下文 | [LLMAdapter、ModelBinding、ModelCatalogAdapter、ModelRequest、Reply](https://github.com/shalom-lab/Smith/blob/83b3636/src/model/adapter.ts) · [ContextBuilder、Budget](https://github.com/shalom-lab/Smith/blob/83b3636/src/model/context.ts) | [预算与协议](./models) |
| 注册工具和审批 | [ToolRegistry、ScopedTools、ToolGrants、GuardedTool、OperationContext、OperationOutcome](https://github.com/shalom-lab/Smith/blob/83b3636/src/tools/registry.ts) | [注册到执行](./tools) |
| 管理文件与目录 | [WorkspaceFiles、WorkspaceDirectoryListing](https://github.com/shalom-lab/Smith/blob/83b3636/src/workspace/files.ts) · [ProjectManager、ProjectRoot、ProjectAccessSnapshot](https://github.com/shalom-lab/Smith/blob/83b3636/src/workspace/projects.ts) | [版本和权限](./workspace) |
| 委派与跨线程 | [Delegation、SpawnRequest、AgentReport](https://github.com/shalom-lab/Smith/blob/83b3636/src/orchestration/protocol.ts) · [WorkerPort、WorkerAgentClient](https://github.com/shalom-lab/Smith/blob/83b3636/src/host/worker.ts) | [宿主装配](./orchestration) |

## 导入路径

宿主需要读取某个会话当前的等待记录时，使用 `getSessionStatus(sessions, sessionId, options?)`。它返回 `Result<SessionStatus | null>`，各分支及后续调用见[检查点与恢复](./recovery)。编写需要人类审批的工具时，可对照[完整运行示例](./approval-walkthrough)查看 `GuardedTool` 两个方法如何配合。

| 包入口 | 主要用途 |
| --- | --- |
| `smith-agent-harness` | 内核、工具、项目与可选宿主组件的公共入口 |
| `smith-agent-harness/adapters/openai` | OpenAI 兼容适配器与协议选择 |
| `smith-agent-harness/adapters/storage` | 存储驱动与宿主存储工厂 |
| `smith-agent-harness/workspace/node` | Node 本地目录驱动 |

## Promise 和失败值

供宿主直接调用的异步门面通常返回 `Promise<Result<T>>`。`Result` 是判别联合，必须先判断 `ok` 才能读取 `data`。失败分支的 `data` 固定为 `null`，`code` 是非零数字，`notifyType` 提示默认使用 toast 还是需要阻断操作的 alert。

```ts
const result = await chat.send('整理这份草稿')
if (!result.ok) {
  if (result.notifyType === 'alert') await showBlockingError(result.msg)
  else showError(result.msg)
} else if (result.data.status === 'waiting_approval') {
  showApproval(result.data.pending)
}
```

模型或存储适配器可以在内部抛异常；进入内核边界时会转换为 `Result`。`AbortSignal` 取消以失败值报告，提交后发生的文件或网络副作用需要单独核实。

## 对外入口的边界

包只声明四个子路径：根入口、`/core`、`/adapters/openai`、`/adapters/storage` 与 `/workspace/node`。根入口包含完整导出，以维持嵌入式宿主接入；`/core` 是稳定运行契约；adapter 子路径用于替换模型或存储实现；Node 工作区子路径包含需要 Node 平台的文件驱动。浏览器、Tauri 和 config、MCP、编排能力目前由根入口导出。新增导出必须同时更新 package.json 的 exports 和本页索引，避免消费者导入到未发布的源码内部路径。

[公共导出](https://github.com/shalom-lab/Smith/blob/83b3636/src/index.ts) · [包入口清单](https://github.com/shalom-lab/Smith/blob/83b3636/package.json) · [内部模块交接点](./internals)
