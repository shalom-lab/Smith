# Smith 单 Agent TypeScript 接口约定

这里记录公共契约。下面的名称均从 [src/index.ts](../src/index.ts) 导出，构建后生成 `dist/src/index.d.ts`。新增适配器或替换驱动时，用编译器检查与这些类型的兼容性。行为规则见[一次任务如何执行](site/runtime.md)和[工具与权限](site/tools.md)。

## 依赖倒置与组装

`Smith` 是宿主的组装入口。`SmithOptions.currentModel` 提供默认模型绑定，另可注入 `sessions`、`registry`、`events`、`logger` 和 `sessionModels`。`smith.open(options)` 返回独立的 `AgentRuntime`。模型、存储等共享实例由宿主控制生命周期；`smith.close()` 解除 Smith 安装的日志订阅。

| 业务边界 | 内核定义的契约 | 可替换的部分 |
| --- | --- | --- |
| 运行时 → 模型 | `LLMAdapter.generate`、`ModelBinding`、`ModelSource` | Provider 协议、是否支持工具、窗口、计数器、采样参数 |
| 运行时 → 会话 | `SessionStore`：`read`、`commit`、`replace`、`readHistory`，加 `lock` 和 `inputQueue` | 持久化后端、会话锁 |
| 运行时 → 工具 | `ToolCatalog`（目录）、`ToolAccess`（授权数据）、`ToolDispatcher`（分发） | 工具来源、授权规则、实际实现 |
| 运行时 → 上下文 | 可注入 `ContextBuilder(prompt, history, tools, binding, signal)`，同步或异步返回 `Result<ModelRequest>` | 消息选取、摘要与预算策略 |
| 运行时 → 协作 | `Delegation`：`roles`、`spawn?`、`answer?`、`outcome?` | 多 Agent 编排 |
| 业务管理器 → 存储 | `IStorage`、`SessionLock` | 内存、Web Storage、IndexedDB、SQLite 或宿主驱动 |
| 文件工具 → 工作区 | `WorkspaceFiles.readText(path, signal)`、`writeText(path, text, expectedRevision, signal)` | 真实目录或虚拟工作区。新建时传 `null`，修改时传读取到的版本 |
| 宿主 UI / 日志 ← 模块 | `EventSink.emit`、`EventBus.subscribe` / `subscribeStandard` | 可视化、日志接收和过滤 |

依赖在构造函数或实例选项中显式传入。可选依赖统一放在选项对象里，例如 `new SessionManager(metadata, sessions, { prompts, resources, events, projects })`、`new ProjectManager(storage, { lock, events, sessions })`。浏览器专用 API 封装在具体驱动中。[Smith 组装](../src/smith.ts) · [运行时选项](../src/interfaces/runtime.ts)

### 项目与任务授权

项目保存共享目录与授权。会话可以独立存在，也可以通过 `projectId` 继承项目目录；创建会话时传入的 `workspaces` 是会话直接关联的目录。宿主用 `chats.workspaces.list(sessionId)` 取得合并后的目录及来源，用 `attach`、`detach`、`update` 修改直接关联。删除会话不删除共享文件。

`smith.open({ captureToolScope })` 在新任务开始时取得 `ToolScope`，运行时把它存进任务检查点，经 `ctx.task.toolScope` 传给工具；任务恢复时沿用已保存的范围。项目宿主传入 `() => projects.snapshot(projectId)`，会话宿主传入 `() => chats.workspaces.snapshot(sessionId)`。授权在每次实际访问时复核，宿主自己的编辑器也可以调用 `withMount(scope, mountId, "write", callback)`，与模型写入走同一条规则。[项目管理](../src/project/manager.ts) · [接入示例](创建与运行Agent.md#让多个对话共用一个项目)

`WorkspaceFiles.writeText` 是文件修改的唯一提交入口。`withWorkspaceEvents(files, workspaceId, events)` 包装后，成功提交会发布 `workspace_files_changed`。`edit_file` 在工具层要求已有版本和唯一的字面匹配，再通过同一个端口写入。[端口定义](../src/workspace/files.ts) · [工具定义](../src/workspace/tools.ts)

## Result、异步与存储

```ts
import type { IStorage, JsonValue, Result } from "smith-agent-harness"

export async function readPreference(storage: IStorage): Promise<Result<JsonValue | null>> {
  return storage.get("ui:theme")
}
```

- 模型、工具、存储、会话操作返回 `Promise<Result<T>>`，字段为 `ok`、`code`、`data`、`msg`、`notifyType`。成功时 `code` 为 0、`notifyType` 为 `silent`；失败时 `code` 为有限非零数、`data` 为 null、`notifyType` 为 `toast` 或 `alert`。纯计算、注册、订阅可以直接返回。
- `IStorage` 必须实现 `get`、`set`、`remove` 和 `applyBatch`；`keys(prefix)` 可选，按区分大小写的字面前缀枚举。`get` 成功且 data 为 null 表示缺键。写入前检查 JSON 能否无损往返。
- `IndexedDBStorage.open({ name, factory? })` 异步打开数据库。`SQLiteStorage.open(database, coordinationId?)` 要求同步建表和准备语句，连接由宿主关闭。`openHostStorage()` 可以为配置和正式记录选用不同后端。
- SQLite 保留既有 TEXT 键；新写入的键若含未配对的 UTF-16 代理项，用独立的 BLOB 表示保存。
- 同一 JavaScript 环境内，配置目录和诊断日志按底层存储协调写入：每个存储对象有自己的协调范围，SQLite 按实际数据库路径共享，第三方驱动可以提供 `IStorage.coordinationId`。
- `SessionLock` 有 `run`、`tryRun`、`isHeld` 三个方法。单进程用 `MemoryLock`，浏览器多标签页用 `BrowserLock`。跨进程写同一个库的宿主自行提供覆盖全部写入者的锁。[驱动验收](../tests/drivers.ts)
- `StoredSessions(storage, events?, lock?)` 是会话仓库。`BrowserSessions` 预装了 `BrowserLock`，`MemorySessions` 用于测试和临时会话。[会话仓库](../src/session/store.ts)

## 配置、模型与上下文

- `ConfigManager.get/set/remove` 管理应用 JSON 设置，成功写入和删除会发布 `config_changed`。模型服务配置归 `ProviderManager`，可复用的提示词文本归 `PromptManager`。
- `OPENAI_COMPATIBLE_PRESETS` 提供只读的服务模板，每项包含 `id`、`name`、`baseUrl`、`protocol`。[提供方预设](../src/host/config/provider-presets.ts)
- `new PromptManager(storage, lock?, events?, kind?)` 的 `kind` 默认为 `"system"`，另建 `"user"` 实例管理快捷输入。两类目录共享 `create/update/delete/list/get/setDefault/getDefault`。[预设目录](../src/host/config/prompts.ts)
- `ProviderManager.test(config, signal)` 把同一个信号传给凭据解析和连接探测，`timeoutMs` 覆盖两者。`saveAfterTest` 只在测连成功后提交；`importExisting(config)` 离线导入已保存的配置。持久化记录只保存不透明的 `credentialRef`，`ProviderInfo.hasCredential` 告诉界面是否已配置。
- `ProviderConfig.protocol` 可省略，此时按根地址确定协议。模型可覆盖协议，并通过 `capabilities.tools` 和 `capabilities.vision` 声明工具和图片输入能力。[提供方配置](../src/host/config/providers.ts)
- `LLMAdapter.generate(request, signal, onTextDelta?)` 返回 `Promise<Result<Reply>>`。运行时校验返回的 Result 和助手回复再写入历史。截断的回复不能发起工具调用。[回复校验](../src/kernel/model/reply.ts)
- `ModelSource` 二选一：`currentModel()` 直接提供绑定，或 `resolveModel(signal, route?)` 异步解析。任务开始时不带 `route` 解析一次，把结果的连接记为任务的 `route`；之后每一步都带上它，解析方据此返回同一个模型。配置 `SmithOptions.sessionModels` 后，Smith 按会话目录里的选择解析；`open({ currentModel })` 可以为角色固定绑定。[模型选择用法](创建与运行Agent.md#在同一段聊天里切模型)
- 默认上下文构建是 `buildPagedContext`：按 `budget.count(request)` 从近期窗口向前分页选取。宿主注入 `buildContext` 时拿到完整历史；`createSummarizingContextBuilder(summarize)` 可以总结裁去的旧轮次。两种策略都不修改正式历史。旧工具轮放不下时，运行时把分发器的 `receipt` 交给默认构建器；工具未提供时只留工具名、成败和错误码。[上下文](../src/kernel/model/context.ts) · [摘要策略](../src/kernel/model/summary.ts)
- `Budget.unit` 可为 `tokens`、`bytes` 或 `units`。`ContextUsage` 给出 `used/window/usedPercent/reserved/remaining/breakdown`。`runtime.context.getUsage()` 读取随回复保存的用量，`previewUsage(draft?)` 预估草稿，运行中订阅 `context_ready` 接收实时值。宿主可以用 `contextSections` 提供可信指导或带来源分类的参考材料。[用量接口](创建与运行Agent.md#查看发给模型的上下文占用)

## 会话与消息

`SessionStore` 是运行时唯一依赖的会话契约：

| 方法 | 作用 |
| --- | --- |
| `read(sessionId)` | 读取近期窗口：系统提示、最近的消息、任务检查点、待核实操作、审批规则和输入队列 |
| `commit(sessionId, change)` | 原子提交一次状态变化；传函数时在短锁内按最新记录决定变化 |
| `replace(sessionId, snapshot)` | 整体写入，用于创建会话和编辑历史 |
| `readHistory(sessionId, before, limit)` | 向前分页读取更早的历史 |
| `lock`、`inputQueue` | 会话锁；输入队列的 `list`、`edit`、`remove` |

`SessionManager` 管理会话目录：`create`、`list`、`get`、`rename`、`delete`、`setProject`、`applyPrompt`、`getHistory`、`addMessage(s)`、`deleteMessage`、`clearMessages`。新建会话时把系统模板文本复制进快照，修改模板只影响之后创建或显式 `applyPrompt` 的会话。这些编辑用 `lock.tryRun` 执行，任务运行中返回 409。删除一条工具结果会连同对应的调用批次一起删除。宿主可以把 `PlanStore`、`StoredMemory` 等资源放进 `resources`，删除会话时一起清理。[会话管理](../src/session/manager.ts)

`setModel(id, { providerId, modelId })` 保存当前聊天的模型选择，`setModel(id, null)` 清除，参数经 schema 校验。`getModel(id)` 返回 `Result<ProviderSelection | null>`。实际变更后发出 `session_model_changed`。

`getSessionStatus(sessions, id)` 只读地返回 `{ state, unverified, contextUsage?, messageCount, queued }`，会话不存在时返回 `success(null)`，供宿主重建界面。[状态接口](../src/kernel/session/status.ts)

## 工具

| 场景 | 调用 |
| --- | --- |
| 定义工具 | `ToolDefinition<A, R>` 描述工具。`registry.register({ name, description, inputSchema, execute, ... })` 直接推导参数类型。写入依赖外部版本时，改用 `prepare` 和 `executeApproved`。`outputSchema` 可选 |
| 注册 | `registry.register(def)` 或 `registry.registerGroup({ tools, source?, category?, connection? })`。整批原子注册，成功后可用 `result.data.dispose()` 卸载本次安装 |
| 领域工具 | `fileTools`、`sessionFileTools`、`projectFileTools`、`historyTools`、`memoryTools`、`planTool`、`diagnosticsTool`、`modelCatalogTool`、`promptPresetTools` 返回定义，`reportStatusTool` 是单个定义 |
| 远端目录 | `registerMcpTools(registry, namespace, client, signal, options?)` |
| 构建授权 | `registry.access({ tools?, categories? }, { allowNetwork?, allowDelete? })` 成功后将 `result.data` 作为 `smith.open` 的 `tools`。角色的 `grants` 接收授权规则 |
| 收窄授权 | `narrowAccess(parent, child)` |
| 查看目录 | `registry.list(category?)`、`registry.describe(name)` |

`ToolInfo.category` 是 1 至 64 字符的单层标识，以小写字母开头，其余字符允许小写字母、数字、`_` 和 `-`。`ToolInfo.source.kind` 是 `builtin`、`local` 或 `mcp`（带 `namespace`）。[工具注册表](../src/kernel/tools/registry.ts)

`ToolContext` 提供 `task.sessionId`、`task.taskId`、`operationId`、`signal`、`allowNetwork` 和 `reportProgress(text)`。`ToolDispatcher` 核对权限，用 `inputSchema` 校验参数后才请求审批。执行后检查 `Result`、可选的 `outputSchema` 和结果大小。`execute` 可以返回 `{ suspend: ask }` 请求等用户回答。

`search_tools` 返回 `{ items, hasMore, nextCursor? }`，可组合 `category` 和 `query`，每页默认 8 项、最多 32 项，只返回简卡；`expand_tool` 展开后本任务的请求都带上完整定义。

## CLI 示例中的斜杠命令

`SlashCommandRegistry.register({ name, description, run })` 注册人类输入的命令。`dispatch(input)` 返回 `Promise<Result<SlashOutcome>>`，宿主按 `kind` 显示本地结果（`display`）、发送一条用户消息（`send`）或退出（`exit`）。`//help` 发送字面量 `/help`。[命令接口](../examples/cli-slash.ts) · [CLI 命令实现](../examples/cli-commands.ts)

## 任务控制

```ts
import type { AgentRuntime, Answer } from "smith-agent-harness"

export function submitAnswers(runtime: AgentRuntime, callId: string, answers: Answer[]) {
  return runtime.command({ kind: "answer", callId, answers })
}
```

| 方法 | 作用 |
| --- | --- |
| `send(text, route?)` | 用户说的话：写进输入队列，按状态开始任务、并入插话或解除挂起；失联时返回 409 |
| `command(cmd)` | 按钮类操作：`stop`、`answer`、`approve`、`deny`、`continue`、`retry`、`resume`、`retryOperation`，不合法时返回 409 |
| `state()` | `idle`、`running`、`suspended`（带 `suspension`）、`stalled` |
| `checkOperation(operationId)` | 核实一个结果未知的操作，结果写回历史 |
| `listApprovalRules()`、`revokeApprovalRule(rule)` | 管理"本会话不再询问"的规则 |

`send` 和 `command` 返回 `Result<TaskOutcome>`：`done`（`text`、`truncated?`）、`suspended`（`suspension`）、`stopped`（`drafts`）。截断且已有正文时，历史消息带 `stopReason: "length"`，工具调用被丢弃。宿主传入的 `abortSignal` 等同于停止。

`ask_user` 接受一组题目。文本答案为 `{ questionId, text }`，选择答案为 `{ questionId, optionIds, otherText? }`，人类回答和角色回答共用同一套校验。[提问与答案校验](../src/kernel/tools/questions.ts)

## 事件、日志与多 Agent 扩展

标准事件有 `agentId`、`traceId`、可选 `subTraceId/sessionId/callId`，以及 `type/phase/content/isInnerThought/timestamp`。EventBus 给各订阅者独立的事件副本，隔离同步异常和异步拒绝。诊断订阅跳过 `model_delta`。`StoredLogs.listPage(filter?, cursor?, limit?)` 按绝对游标分页，`retainPages(n)` 保留最近 n 页，每页 128 条。[标准事件](../src/kernel/events.ts) · [日志](../src/host/logging/logger.ts)

`bindWorkerAgent(port, runtime, events?)` 在 Worker 内绑定已组装的会话实例。宿主通过 `new WorkerAgentClient(port, onEvent?)` 调用 `send`、`command`、`state`、`checkOperation`，请求和事件经 MessagePort 传递，客户端按请求校验返回值。[Worker 宿主](../src/host/worker.ts)

`new Orchestrator(smith, { roles, concurrency, maxQueued?, maxDepth?, handleSuspended? })` 按宿主角色表构造子运行时。为父运行时注入 `delegation: orchestrator.delegation(roleNames)` 后开放 `spawn_agent`。子会话 ID 由父调用的 `operationId` 推出，核实时据此找到子会话；子任务共享根 `traceId`、工具目录和底层服务，授权取父授权与角色规则的交集。父模型可以提交单项任务或 `tasks` 数组，顶层等待队列默认上限 64，满时返回 429。角色互答使用 `ask_user` 的 `responder`，可以用 `context` 附加最多 4000 字符的背景；按顺序讨论用 `discuss`。[编排实现](../src/host/orchestration/orchestrator.ts) · [多角色验收](../tests/orchestration.ts)
