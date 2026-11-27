# Smith 单 Agent TypeScript 接口约定

这里记录实现中的公共契约。下面的名称均从 [src/index.ts](../src/index.ts) 导出。构建后生成 `dist/src/index.d.ts`。新增适配器或替换驱动时，用编译器检查与这些类型的兼容性。

## 依赖倒置与组装

`Smith` 是宿主的组装入口。`SmithOptions.currentModel` 提供模型绑定，另可注入会话仓库、工具目录、EventBus 和 Logger。`Smith.open(options)` 返回独立的 `AgentRuntime`。模型、存储等共享实例由宿主控制生命周期。调用 `smith.close()` 可以解除 Smith 安装的日志订阅。

| 业务边界 | 所依赖的契约 | 可替换的部分 |
| --- | --- | --- |
| Runtime → 模型 | `LLMAdapter.generate`、`ModelBinding` | Provider 协议、是否支持工具、窗口、计数器、采样参数 |
| Runtime → 会话 | `SessionStore.load/save`、`SessionOwnership`、可选 inbox | 消息持久化、所有权和并发输入 |
| Runtime → 工具 | `ScopedTools` | 注册来源、可见性、当前授权、校验及实际 handler |
| Runtime → 上下文 | 可注入 `ContextBuilder(prompt, history, tools, selection, signal)`，支持同步或异步 Result | 消息选取、摘要与预算策略 |
| 业务 Manager → 存储 | `IStorage` | 各管理器分别注入内存、Web Storage、IndexedDB、SQLite 或宿主驱动 |
| 宿主 UI / Logger ← 模块 | `EventSink.emit`、`EventBus.subscribeStandard` | 可视化、日志接收和过滤 |

依赖在构造函数或实例选项中显式传入。浏览器专用 API 封装在具体驱动中。示例和测试中的 Node API 位于宿主侧。[Smith 组装](../src/smith.ts) · [Runtime 选项](../src/runtime/agent.ts)

## Result、异步与存储

```ts
import type { IStorage, JsonValue, Result } from "smith-agent-harness"

export async function readPreference(storage: IStorage): Promise<Result<JsonValue | null>> {
  return storage.get("ui:theme")
}
```

- 模型、工具、存储、会话操作使用 `Promise<Result<T>>`。结果包含 `ok`、`code`、`data`、字符串 `msg` 和 `notifyType`。成功时 `ok` 为 true，`code` 为 0，`notifyType` 为 `silent`，`success(data)` 默认使用空消息。失败时 `ok` 为 false，`code` 为有限非零数，`data` 为 null，`notifyType` 为 `toast` 或 `alert`。纯计算、注册、订阅可直接返回。
- `get(key)` 成功且 data 为 null 表示空值或缺键。读取异常是失败 Result。写入前检查 JSON 能否无损往返，类对象、稀疏数组及循环引用需要先转换。
- `IndexedDBStorage.open({name, factory?})` 异步打开数据库。`SQLiteStorage.open(database)` 接受宿主的连接。可分别给配置和会话选用不同驱动。`openHostStorage()` 可按宿主能力选择配置与正式记录的后端，返回实际选择的 backend 及释放函数。
- `StoredSessions(storage, events?, ownership?)` 组合业务仓库。审批及会话管理使用共享所有权，内存宿主使用 `MemoryOwnership`，浏览器跨标签页可使用 `BrowserOwnership`。多进程宿主自行提供覆盖全部写入者的锁。[存储](../src/storage/storage.ts) · [会话仓库](../src/session/store.ts)

## 配置、模型与上下文

- `ConfigManager.get/set/remove` 管理应用 JSON 设置。`PromptManager.create/update/delete/list/get/setDefault/getDefault` 管理提示词模板。
- `ProviderManager.saveAfterTest(config, signal)` 使用宿主注入的 `CredentialResolver` 与 `ConnectionProbe` 测试配置。持久化记录可保存不透明的 `credentialRef`。UI 获取的 `ProviderInfo` 带 `hasCredential`。宿主通过 `connect` 组装 Adapter。默认 Provider、模型可通过 `setDefault/getDefault` 管理。
- `LLMAdapter.generate(request, signal, onTextDelta?)` 返回 `Promise<Result<Reply>>`。消息分 system、user、assistant、tool。assistant 的 `calls` 含 `id/name/args`，tool 用 `callId` 回填 Result。有截断标记的回复禁止发起工具。
- `currentModel()` 每次请求返回一份完整 `ModelBinding`，包括 `model`、`adapter`、`supportsTools` 和 `budget`。会话中切换模型从下一次请求生效。
- `buildContext` 使用绑定的 `budget.count(request)` 计算系统指令、消息和当前工具定义占用的窗口。当前任务的原始输入、steer 补充和必要的最近工具交换超限时返回错误。可通过 `createSummarizingContextBuilder(summarize)` 总结已经裁去的完整旧轮次，摘要也须满足本次请求预算；两种策略都保留正式历史。[Provider](../src/config/providers.ts) · [模型接口](../src/model/adapter.ts) · [上下文](../src/model/context.ts) · [摘要策略](../src/model/summary.ts)

## 正式会话与消息

`ChatSessionManager(metadataStorage, sessions, prompts?)` 管理目录；`StoredSessions` 管运行快照。新建会话时将模板文本复制入 `Session.prompt`。修改模板只影响后续创建或显式 `applyPrompt(sessionId, templateId)` 的会话。编辑要求会话空闲。

`getHistory` 返回带稳定 ID 的正式消息，旧数据在共享锁内补齐 ID。`addMessage/addMessages/deleteMessage/clearMessages` 操作同一份正式历史。删除一条工具结果会同时删除对应的 assistant 调用批次和结果，保留其他回合的有效配对。应用可将相同方法接到界面、快捷指令或受限工具上。[会话管理](../src/session/manager.ts)

## 注册、暴露与执行工具

| 场景 | 实际签名或调用点 |
| --- | --- |
| 本地工具 | `register(name, description, zodSchema, handler, preHook?, capabilities?)` |
| 需要具体预览的写操作 | `registerGuarded(name, description, zodSchema, { prepare, executeApproved }, capabilities?)` |
| 只读核实已派发的外部操作 | `registerOutcomeCheck(name, check)` |
| 接入远程目录 | `registerMcpTools(registry, namespace, connectedClient, signal, compileSchema?)` |
| 向实例授予权限 | `registry.scope(grants, { allowNetwork, allowDelete })`，或将对应选项传给 `Smith.open` |
| 组合工具 | handler 的 `OperationContext.invoke(name, args)`，继承当前执行绑定、授权和取消信号 |
| 计划扩展 | `registerPlanTool(registry, storage, ownership)`，创建实例时再授予 `plan` |

模型适配器将工具参数 JSON 解析成值。对于 `register` 注册的工具，执行器用该工具的 Zod Schema 校验值，通过后把解析好的参数交给可选的 `preHook`。只有前置条件通过才执行 `handler`。这些检查随调用自动运行。

执行器同时校验工具回调返回的 `Result` 五个字段及其组合。成功的 `preHook` 必须给出布尔值。工具返回给模型的业务数据须能无损保存为 JSON。无返回数据的工具可显式使用 `success(undefined)`，写入会话时统一保存为 `data: null`。新调用漏掉 `data` 会被判为格式错误，读取旧版会话时仍兼容此字段缺失的成功记录。参数校验失败、前置条件拒绝或返回格式错误，都会按本次 `callId` 回填失败结果，供模型决定下一步。

`resident` 常驻完整定义，`discoverable` 先展示名称和用途，再由模型展开，`internal` 供宿主的工具组合使用。权限分别为 `allow/ask/deny`。隐藏的内部调用也要检查授权，需审批的内部操作交回顶层审批。远程客户端、传输和身份认证由宿主注入。默认 MCP Schema 编译器支持常用 JSON Schema 子集，遇到不支持的约束会拒绝注册；宿主可注入完整校验器。

`ask` 写工具的只读 `prepare` 产生预览和不透明版本标记。批准时从持久化会话一次性领取该调用。工具应把预期版本作为**实际提交操作的条件**，资源变化返回 `STALE_APPROVAL` 触发重新预览。被拒绝的同一操作在该任务内不会反复弹窗。[工具注册表](../src/tools/registry.ts)

## 输入、问答、停止和恢复

```ts
import type { AgentRuntime, Answer } from "smith-agent-harness"

export function submitAnswers(runtime: AgentRuntime, callId: string, answers: Answer[]) {
  return runtime.resume(callId, answers)
}
```

- `run(input)` 启动一次执行。`send(input)` 是 UI 的普通发送入口，忙时返回 `{status: "steered"}`。`steer(input)` 明确补充当前任务，`queue(input)` 将新任务持久化，`runQueued()` 可在重开时恢复空闲队列。
- `ask_user` 接受一组题目。文本答案为 `{questionId, text}`；选择答案为 `{questionId, optionIds, otherText?}`。单选最多选一项，开放“其他”时可以自填；多选允许在勾选选项后补充自填。问题用 callId 恢复，每题按 questionId 核对。
- `Outcome` 区分 `done`、`waiting_user_reply` 和 `waiting_approval`。提交答案调用 `resume`，审批用 `approve/deny`。保存待办后才发布等待事件。
- `stop()` 停止当前执行，保留正式历史和已接收的输入。排队任务使用新的运行信号。宿主传入的外部 `abortSignal` 取消该实例的后续工作。
- Runtime 在向 handler 派发前保存 `operationId` 与调用快照。中断后通过 `checkOperation(id)` 只读核实。`completed` 回填历史并移除待核实项，`not_completed` 与 `unknown` 保留记录供用户决定。显式 `retryOperation(id)` 使用新的操作 ID，重新检查授权并执行。[恢复回归](../tests/interaction.ts)

## 事件、日志与多 Agent 扩展

标准事件有 `agentId`、`traceId`、可选 `subTraceId/sessionId/callId`、`type/phase/content/isInnerThought/timestamp`。阶段事件用于展示模型增量、工具进度、等待和结束。`DiagnosticLogger` 接收这些事件，可按会话和链路查询，凭据字段及常见凭据格式在落盘前脱敏。[标准事件](../src/core/events.ts) · [日志](../src/logging/logger.ts)

`bindWorkerAgent(port, runtime, events?)` 在 Worker 内绑定已组装的单会话实例。宿主通过 `new WorkerAgentClient(port)` 发送 run、resume、approve、deny 或 stop，请求和事件经 MessagePort 传递。线程内的工具白名单和模型由宿主初始化代码决定。[Worker 宿主](../src/host/worker.ts)

`Orchestrator(smith, { roles, concurrency, maxDepth?, handleWaiting? })` 按宿主角色表构造子实例。为父实例显式注入 `delegation: orchestrator.delegation(parentGrants, roleNames)` 才会开放 `spawn_agent`。每个子实例分配新 sessionId 和 subTraceId，共享根 traceId、工具目录和底层服务。授权取父实例当前权限与角色允许范围的交集。默认叶角色关闭追问和再次委派。父模型可提交单项任务或 `tasks` 数组。角色互答使用 `ask_user.responder`，按序讨论使用 `discuss`。[编排实现](../src/orchestration/orchestrator.ts) · [多角色验收](../tests/orchestration.ts)
