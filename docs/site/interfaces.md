# 公开接口索引

> 给 Smith 接一个文件系统时，先看 `WorkspaceFiles` 要求哪些方法，再选用现有驱动或写自己的实现。模型、存储和工具也按这个方式接入。

跨模块接口按职责放在 `src/interfaces/`。例如，日志字段和 `logEntrySchema` 都在 `logging.ts`，`LogEntry` 从这份规则推导。日志实现导入这份规则校验记录。宿主用下面的入口引用类型，编译后的 JavaScript 无需加载校验器。

```ts
import type { LLMAdapter, SessionStore, WorkspaceFiles } from 'smith-agent-harness/interfaces'
```

## 宿主怎样操作当前会话

打开会话得到 `agent` 后，宿主按操作对象选择入口。

| 入口 | 操作对象 | 使用场景 |
| --- | --- | --- |
| `agent.send(text)` | 用户说的话 | 空闲时开始任务，运行中作为插话，挂起时作为用户的回应 |
| `agent.command(cmd)` | 当前任务，用 `callId` 指认挂起的调用 | 回答、批准、拒绝、继续、重试、停止、恢复，以及空闲时重试某个 `operationId` |
| `agent.state()` | 当前任务 | 刷新后决定界面显示什么 |
| `agent.checkOperation(operationId)` | 一次结果未知的操作 | 中断后核实工具是否已经完成 |
| `agent.context` | 当前会话的模型请求 | 读取最近请求的用量快照，或估算草稿用量 |
| `sessions.inputQueue` | 尚未被取走的消息 ID | 查看、修改、撤回排队的消息 |

> 例如，用户在 Agent 生成时又补了一句。Web 照常调用 `send`，这句话先进输入队列，运行时在下一步开始前把它并入当前任务。被取走之前，界面可以让用户修改或撤回它。

## 从一次文件修改读懂接口

> 假设 Smith 读完了《草稿.md》，你又在另一个窗口改了一句。等你批准 Smith 的修改时，它凭什么知道手里的草稿已经过时？答案就在 `WorkspaceFiles.writeText` 的版本约定里。

1. **接口规定可以依赖的行为。** `readText` 返回正文和版本标记 `revision`。修改已有文件时，调用方把读到的版本传给 `writeText`。如果版本已变，驱动应返回 `409`，保留你刚写的那句话。
2. **实现负责兑现约定。** `BrowserDirectoryWorkspaceFiles` 访问浏览器中选定的目录，`NodeWorkspaceFiles` 访问本机目录。文件工具可以对两者调用同一个方法。
3. **调用方决定什么时候用。** 文件工具先读取原文并生成预览，获批后再调用 `writeText`。谁来审批、何时写入，是工具和运行时共同处理的流程。

读签名时，`Promise<Result<WorkspaceWrite>>` 可以拆开看：`Promise` 表示要等待，`Result` 要先判断成功或失败，成功后才从 `WorkspaceWrite` 取新版本。TypeScript 能检查参数和返回值的形状。驱动遇到版本冲突时是否真的保留原文，还需要行为测试验证。

同一目录中也有描述数据的类型。例如 `LogEntry` 规定一条日志有哪些字段，`Logger.log` 规定如何接收日志，`DiagnosticLogger` 才负责生成记录并交给日志仓库。看到一个类型名，先问「这里要传一份什么数据，还是要调用一个什么能力」，就容易找到对应的实现。

## 按领域查找

| 领域 | 主要接口 | 在一次任务中负责什么 |
| --- | --- | --- |
| [装配与执行](./runtime) | `SmithOptions`、`SmithSessionOptions`、`RuntimeOptions`、`TaskControl` | 宿主创建会话，驱动任务。 |
| [任务](./runtime) | `TaskState`、`TaskCommand`、`TaskOutcome`、`Suspension`、`SessionSnapshot` | 任务处于什么状态，宿主能发什么命令，结果是完成、挂起还是停止。 |
| [模型与上下文](./models) | `ModelBinding`、`LLMAdapter`、`ContextBuilder`、`Budget` | 把历史和工具组成请求，再交给选中的模型。 |
| [会话与输入](./sessions) | `SessionStore`、`SessionLock`、`InputQueue`、`SessionChange` | 每次状态变化一次原子提交；用户在生成期间又发一句话，由队列交给当前任务。 |
| [工具与审批](./tools) | `ToolDefinition`、`ToolAccess`、`ToolDispatcher`、`ToolContext` | 宿主为会话授权工具，可审批的写入在提交前校验用户看过的预览。 |
| [会话工作区](./workspace) | `SessionWorkspaces`、`WorkspaceMount` | 管理会话直接关联的目录，为界面和工具合并项目授权。 |
| [工作区](./workspace) | `WorkspaceFiles`、`WorkspaceDirectoryListing` | 工具按相对路径读写文件，驱动负责检查版本并保存。 |
| [存储](./sessions) | `IStorage`、`StorageChange` | 将会话和配置所用的 JSON 数据写入宿主选择的后端。 |
| [MCP](./tools) | `McpToolClient`、`McpCatalogOptions`、`McpSessionHost` | 接入远端工具时由宿主提供已连接的客户端。向外提供会话时由宿主选定会话和权限。 |
| [多 Agent 编排](./orchestration) | `Delegation`、`AgentRole`、`OrchestratorOptions` | 父 Agent 在授权范围内把任务交给子 Agent，再收取结果。 |
| [事件](./host) | `KernelEvent`、`HostEvent`、`AgentEvent`、`EventOrigin`、`EventSink` | 一条总线。内核事件报告生成、工具和等待；宿主事件报告配置和会话管理。 |
| [结果](./host) | `Result<T>` | 调用者根据 `ok` 决定读取数据还是处理失败。 |
| [日志](./host) | `Logger`、`LogStore` | 宿主可以接收诊断消息，也可以保存下来供以后查询。 |
| [宿主交互](./orchestration) | `WorkerPort`、`SlashCommand` | 让 Worker 收发消息，让宿主命令处理用户输入。 |

## 接口源码

> 展开一个领域就能看到本次构建所用的 TypeScript 声明。方法上的注释也属于使用约定，例如文件被另一个窗口改动后，写入方应当收到什么结果。

::: details 装配与执行 · runtime.ts
<<< ../../src/interfaces/runtime.ts
:::

::: details 模型与上下文 · model.ts
<<< ../../src/interfaces/model.ts
:::

::: details 任务 · task.ts
<<< ../../src/interfaces/task.ts
:::

::: details 会话存储与输入队列 · persistence.ts
<<< ../../src/interfaces/persistence.ts
:::

::: details 会话目录 · session.ts
<<< ../../src/interfaces/session.ts
:::

::: details 工具与审批 · tools.ts
<<< ../../src/interfaces/tools.ts
:::

::: details 工作区 · workspace.ts
<<< ../../src/interfaces/workspace.ts
:::

::: details 项目 · project.ts
<<< ../../src/interfaces/project.ts
:::

::: details 存储 · storage.ts
<<< ../../src/interfaces/storage.ts
:::

::: details MCP · mcp.ts
<<< ../../src/interfaces/mcp.ts
:::

::: details 多 Agent 编排 · orchestration.ts
<<< ../../src/interfaces/orchestration.ts
:::

::: details 事件 · events.ts
<<< ../../src/interfaces/events.ts
:::

::: details 结果 · result.ts
<<< ../../src/interfaces/result.ts
:::

::: details 日志 · logging.ts
<<< ../../src/interfaces/logging.ts
:::

::: details 宿主交互 · host.ts
<<< ../../src/interfaces/host.ts
:::

## 导入路径

> 只使用类型时可直接导入接口入口。创建会话或安装驱动时使用对应的实现入口。

宿主需要读取某个会话的状态摘要时，使用 `getSessionStatus(sessions, sessionId)`。它返回 `Result<SessionStatus | null>`，包含任务状态、待核实操作和排队消息数，各分支及后续调用见[刷新与中断恢复](./recovery)。编写需要人类审批的工具时，可对照[完整运行示例](./approval-walkthrough)查看 `prepare` 和 `commit` 如何配合。

| 包入口 | 主要用途 |
| --- | --- |
| `smith-agent-harness` | 内核、领域、适配器与可选宿主组件的完整入口，可以在浏览器加载；Node 目录驱动不在其中 |
| `smith-agent-harness/interfaces` | 跨模块的契约类型 |
| `smith-agent-harness/kernel` | AgentRuntime、工具注册表、上下文构建、`Result` 和事件 |
| `smith-agent-harness/adapters/openai` | OpenAI 兼容适配器与协议选择 |
| `smith-agent-harness/adapters/storage` | 存储驱动与宿主存储工厂 |
| `smith-agent-harness/adapters/browser` | IndexedDB、Web Storage、Web Locks 与浏览器目录驱动 |
| `smith-agent-harness/adapters/node` | Node 本地目录驱动 |
| `smith-agent-harness/adapters/tauri` | Tauri 本地目录驱动 |

## Promise 和失败值

供宿主直接调用的异步门面通常返回 `Promise<Result<T>>`。`Result` 是判别联合，必须先判断 `ok` 才能读取 `data`。失败分支的 `data` 固定为 `null`，`code` 是非零数字，`notifyType` 提示默认使用 toast 还是需要阻断操作的 alert。

```ts
const result = await chat.send('整理这份草稿')
if (!result.ok) {
  if (result.notifyType === 'alert') await showBlockingError(result.msg)
  else showError(result.msg)
} else if (result.data.status === 'suspended' && result.data.suspension.reason === 'approval') {
  showApproval(result.data.suspension)
}
```

模型或存储适配器可以在内部抛异常；进入内核边界时会转换为 `Result`。`AbortSignal` 取消以失败值报告，提交后发生的文件或网络副作用需要单独核实。
