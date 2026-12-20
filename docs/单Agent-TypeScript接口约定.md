# Smith 单 Agent TypeScript 接口约定

这里记录实现中的公共契约。下面的名称均从 [src/index.ts](../src/index.ts) 导出。构建后生成 `dist/src/index.d.ts`。新增适配器或替换驱动时，用编译器检查与这些类型的兼容性。

## 依赖倒置与组装

`Smith` 是宿主的组装入口。`SmithOptions.currentModel` 提供模型绑定，另可注入会话仓库、工具目录、EventBus 和 Logger。`Smith.open(options)` 返回独立的 `AgentRuntime`。模型、存储等共享实例由宿主控制生命周期。调用 `smith.close()` 可以解除 Smith 安装的日志订阅。

| 业务边界 | 所依赖的契约 | 可替换的部分 |
| --- | --- | --- |
| Runtime → 模型 | `LLMAdapter.generate`、`ModelBinding` | Provider 协议、是否支持工具、窗口、计数器、采样参数 |
| Runtime → 会话 | `SessionStore.load/save`、`SessionOwnership`、可选的 `SessionStore.inputQueue` | 消息持久化、所有权和并发输入 |
| Runtime → 工具 | `ScopedTools` | 注册来源、可见性、当前授权、校验及实际 handler |
| Runtime → 上下文 | 可注入 `ContextBuilder(prompt, history, tools, selection, signal)`，支持同步或异步 Result | 消息选取、摘要与预算策略 |
| 业务 Manager → 存储 | `IStorage` | 各管理器分别注入内存、Web Storage、IndexedDB、SQLite 或宿主驱动 |
| 文件工具 → 工作区 | `WorkspaceFiles.readText(path, signal)`、`writeText(path, text, expectedRevision, signal)` | 宿主绑定的真实目录或虚拟工作区。新建时传 `null`，修改时传读取的版本。两者都返回 `Promise<Result<T>>` |
| 项目 → 目录与授权 | `ProjectManager(storage, ownership?, events?)` 持久化项目元数据。`registerProjectFileTools` 接受宿主的 `(workspaceId: string) => WorkspaceFiles` | 目录授权与底层文件驱动可独立配置，多个对话可使用同一个项目 |
| 宿主 UI / Logger ← 模块 | `EventSink.emit`、`EventBus.subscribeStandard` | 可视化、日志接收和过滤 |

依赖在构造函数或实例选项中显式传入。浏览器专用 API 封装在具体驱动中。示例和测试中的 Node API 位于宿主侧。[Smith 组装](../src/smith.ts) · [Runtime 选项](../src/runtime/agent.ts)

### 项目与任务授权

项目保存共享目录与授权。会话可独立存在，也可通过 `projectId` 继承这些目录。同时传入的 `workspaces` 保存会话直接关联的目录，每项包含 `workspaceId`、`label`、`mode`，由内核生成关联 ID。宿主通过 `chats.workspaces.list(sessionId)` 取得合并后的目录及来源，用 `attach` 和 `detach` 修改会话直接关联。项目会话需要向 `SessionManager` 注入项目管理器。删除会话保留共享文件。

`smith.open({ captureToolScope })` 可为新任务提供 `Promise<Result<ToolScope>>`。项目宿主传入 `() => projects.snapshot(projectId)`，运行时将返回的 `{ id, version }` 存入任务快照，并通过 `ExecutionScope.toolScope` 传给工具。授权在每次实际访问时复核。宿主自己的文件编辑器也可调用 `projects.withMount(scope, mountId, "write", callback)`，让界面保存和模型写入使用同一条授权规则。跨标签页或跨进程写同一个项目的宿主需使用同一套 `SessionOwnership`。[项目管理接口](../src/workspace/projects.ts) · [接入示例](创建与运行Agent.md#让多个对话共用一个项目)

`WorkspaceFiles.writeText(path, text, expectedRevision, signal)` 是文件修改的统一提交入口。宿主可共享 `withWorkspaceEvents(files, workspaceId, events): WorkspaceFiles`，订阅成功提交后的 `workspace_files_changed` 事件。`edit_file` 在工具层要求已有版本和唯一的字面匹配，再通过同一个端口按版本写入。已有存储、浏览器目录、Node 或 Tauri 驱动都能复用这项能力。[端口定义](../src/workspace/files.ts) · [工具定义](../src/tools/workspace.ts)

## Result、异步与存储

```ts
import type { IStorage, JsonValue, Result } from "smith-agent-harness"

export async function readPreference(storage: IStorage): Promise<Result<JsonValue | null>> {
  return storage.get("ui:theme")
}
```

- 模型、工具、存储、会话操作使用 `Promise<Result<T>>`。结果包含 `ok`、`code`、`data`、字符串 `msg` 和 `notifyType`。成功时 `ok` 为 true，`code` 为 0，`notifyType` 为 `silent`，`success(data)` 默认使用空消息。失败时 `ok` 为 false，`code` 为有限非零数，`data` 为 null，`notifyType` 为 `toast` 或 `alert`。纯计算、注册、订阅可直接返回。
- `get(key)` 成功且 data 为 null 表示空值或缺键。读取异常是失败 Result。写入前检查 JSON 能否无损往返，类对象、稀疏数组及循环引用需要先转换。
- `IndexedDBStorage.open({name, factory?})` 异步打开数据库。`SQLiteStorage.open(database)` 要求同步建表、同步准备语句，读写方法等待语句结果。连接由宿主关闭。`openHostStorage()` 可为配置和正式记录选用不同后端。
- SQLite 保留既有 TEXT 键，包含 NUL 的旧键也可按完整名称枚举。新写入的键若含未配对的 UTF-16 代理项，驱动用独立的 BLOB 表示保存。旧版驱动若曾将这些键折叠成同一个替换字符（U+FFFD），库中已丢失的差异只能从原始数据或备份恢复。
- 在同一 JavaScript 环境，配置目录和诊断日志按底层存储协调写入。每个 MemoryStorage、Web Storage 后端对象、IndexedDB 工厂与库名都有自己的协调范围。提供 `location()` 的 SQLite 连接按实际数据库路径共享锁。宿主可向 `SQLiteStorage.open(database, coordinationId?)` 传入同一标识以协调不同桥接或路径别名，第三方驱动可提供 `IStorage.coordinationId`。无法识别后端的驱动共用保守的默认锁。跨进程或跨标签页的写入者应统一注入 `SessionOwnership`。
- 支持枚举的驱动提供 `keys(prefix): Promise<Result<string[]>>`，按区分大小写的字面前缀列出键。自定义驱动可以只实现必需的 `get/set/remove`。Web Storage 后端提供原生 `key/length`、SQLite 语句提供 `all` 时开放枚举。[驱动验收](../tests/drivers.ts)
- `StoredSessions(storage, events?, ownership?)` 组合业务仓库。审批及会话管理使用共享所有权，内存宿主使用 `MemoryOwnership`，浏览器跨标签页可使用 `BrowserOwnership`。多进程宿主自行提供覆盖全部写入者的锁。[存储](../src/storage/storage.ts) · [会话仓库](../src/session/store.ts)

## 配置、模型与上下文

- `ConfigManager.get/set/remove` 管理应用 JSON 设置，成功写入和删除会发布 `config_changed`。模型服务配置归 `ProviderManager`，可复用的提示词文本归 `PromptManager`。
- `OPENAI_COMPATIBLE_PRESETS` 为 CLI、Web、Tauri 提供只读配置模板，每项包含 `id`、`name`、`baseUrl`、`protocol`。OpenAI 预设使用 `responses`，DeepSeek 和 OpenRouter 预设使用 `chat-completions`。保存连接时可另行选择协议并分配独立的提供方 ID。模型目录按需查询。[提供方预设](../src/config/provider-presets.ts)
- `getProviderPresets()` 还提供免密的 Ollama 模板。宿主可按 ID 排序并插入自己的模板。模型请求失败时用 `classifyModelError(result)` 判断原因。[用法与兼容范围](../CHANGELOG.md)
- `new PromptManager(storage, owner?, events?, kind?)` 的 `kind` 默认为 `"system"`。另建 `"user"` 实例可管理快捷输入。两类目录共享 `create/update/delete/list/get/setDefault/getDefault` 接口，各有存储键和默认项。删除默认项后 `getDefault()` 返回空值，直到宿主再指定默认项。[预设目录](../src/config/prompts.ts)
- `ProviderPreset.id` 选模板（如 `deepseek`）。`ProviderConfig.id` 是保存后的连接 ID（如 `deepseek-my`），用于 `get(providerId)` 和 `remove(providerId)`。`ModelDefinition.id` 是传给服务商的调用 ID（如 `deepseek-chat`）。`setDefault(providerId, modelId)` 同时指定连接和模型。`sessionId` 只标识会话。
- `ProviderManager.test(config, signal)` 将同一个有效信号传给 `CredentialResolver(ref, providerId, signal?)` 和 `ConnectionProbe(info, apiKey, signal)`。配置 `timeoutMs` 后，读凭据和探测共用这段时间。旧的双参数凭据解析器仍可直接注入。取消或超时会立即结束等待，迟到的凭据无法触发探测。`save` 新建和改连接先测连。只改显示名称时允许离线保存。编辑或删除时带上原来的 `expectedRevision`，版本冲突返回 409。[保存示例](../CHANGELOG.md#离线改名和版本冲突)宿主升级时，可用 `importExisting(config)` 离线导入原来已经保存的配置，此操作校验结构、保留当前默认选项，并对已存在或已删除的 ID 返回 409。持久化记录可保存不透明的 `credentialRef`。UI 获取的 `ProviderInfo` 带 `hasCredential`。宿主通过 `bind(selection, create, signal)` 提供适配器和预算。默认 Provider、模型可通过 `setDefault/getDefault` 管理。
- `ProviderConfig.protocol` 可省略。读取旧配置时，`ProviderInfo.protocol` 返回按根地址确定的协议。显式指定的协议优先。`createOpenAIAdapter(options, info.protocol)` 按选定协议处理对话与工具调用。两种适配器均提供 `listModels(signal)`。需要验证所选模型能否回复文本时，宿主显式调用 `testModel({ model, adapter }, signal)`。它发送一次独立的生成请求，可能产生费用。[模型协议](../src/model/openai-protocol.ts) · [对话测试](../src/model/test-model.ts)
- 模型的 `id` 用于调用，`name` 是用户别名，空值回退到 ID。模型 `protocol` 缺省时继承连接协议。`capabilities.tools` 默认开启，`capabilities.vision` 默认关闭，也可以通过 `inputModalities` 声明图片输入。`run`、`send`、`inputQueue.add` 和 `context.previewUsage` 接受原来的字符串或 `{ text, images }`。推理强度和结构化输出可通过 `bind` 第四个参数设置。[图文与结构化输出](../CHANGELOG.md#图文与结构化输出) 可用 `contextWindowTokens` 和 `maxOutputTokens` 限制窗口及回复长度。[配置示例](../CHANGELOG.md)
- `LLMAdapter.generate(request, signal, onTextDelta?)` 返回 `Promise<Result<Reply>>`。Runtime 校验所有适配器返回的 Result 和 assistant 回复，再加入正式历史。assistant 的 `calls` 含 `id/name/args`，tool 用 `callId` 回填 Result。有截断标记的回复禁止发起工具。兼容服务适配器把同一取消信号传给 `getApiKey(signal)` 和请求，`timeoutMs` 包括等待凭据的时间。[回复校验](../src/model/reply.ts)
- `currentModel()` 提供完整 `ModelBinding`，包括 `model`、`adapter`、`capabilities.tools` 和 `budget`。配置 `SmithOptions.sessionModels` 后，每次请求从会话目录读取所选标识，再通过 `resolve(selection, signal)` 获取绑定。未指定会话模型时优先读取可选的 `sessionModels.getDefault()`，没有选择才使用宿主默认值。已经选择的模型无法解析或返回的标识不匹配时，本次请求失败。`open({currentModel})` 可为角色显式固定绑定。[模型选择用法](创建与运行Agent.md#在同一段聊天里切模型)
- `buildContext` 使用绑定的 `budget.count(request)` 计算系统指令、消息和当前工具定义占用的窗口。当前任务的原始输入、steer 补充和必要的最近工具交换超限时返回错误。可通过 `createSummarizingContextBuilder(summarize)` 总结已经裁去的完整旧轮次，摘要也须满足本次请求预算；两种策略都保留正式历史。[Provider](../src/config/providers.ts) · [模型接口](../src/model/adapter.ts) · [上下文](../src/model/context.ts) · [摘要策略](../src/model/summary.ts)

## 正式会话与消息

`Budget.unit` 可为 `tokens`、`bytes` 或 `units`。现有未声明单位的计数器显示为宿主计量单位。`ContextUsage` 给出 `used/window/usedPercent/reserved/remaining/breakdown`，`estimated` 标记本地估算。运行中订阅 `context_ready` 即可接收快照，重开实例后用 `context.getUsage()` 查询同一会话。宿主可用 `contextSections` 提供可信任务指导或带来源分类的参考材料。[用量接口与草稿预估](创建与运行Agent.md#查看发给模型的上下文占用)

`SessionStore.load/save` 是完整会话的读写接口。宿主可以另外实现一组分页方法。`loadRecent` 读取带 `historyOffset` 的消息后缀，`prependHistory` 在同一对象上补入上一页，`saveRecent` 提交运行状态和追加消息，`archivedCallIds` 提供跨页去重所需的工具调用标识。运行时要求四个方法全部实现或全部省略。只实现部分方法时，任务读写返回 400 并列出缺失方法。宿主可以在装配时调用 `sessionPaging(store)`，成功结果中的 `data` 为分页仓库或 `null`（完整快照）。单独查询会话状态仍可只提供 `loadRecent`。历史检索还可使用 `readPreviousHistoryPage(sessionId, snapshot, beforeOffset)` 逐页读取同一快照，释放已经扫描的正文。修改旧消息使用完整读写接口。[会话契约](../src/session/store.ts)

当预算计数器保证插入消息后计数单调不减时，宿主可声明 `Budget.monotonic: true`。默认上下文构建器据此在确定窗口后结束读取。未声明该性质的计数器保留全量选取语义；宿主注入的 `ContextBuilder`（包括摘要器）获得完整历史的独立副本。[预算与分页选取](../src/model/context.ts)

`SessionManager(metadataStorage, sessions, prompts?, resources?, events?)` 管理目录，`StoredSessions` 校验并保存运行快照。新建会话时将系统模板文本复制入 `Session.prompt`。修改模板只影响后续创建或显式 `applyPrompt(sessionId, templateId)` 的会话。修改提示词或编辑消息要求会话空闲。宿主可以把 `PlanStore` 等 `SessionResource` 加入 `resources`，会话删除时在共享锁内先清理关联数据。[会话管理](../src/session/manager.ts)

`setModel(sessionId, providerId, modelId)` 在目录中保存当前聊天的模型覆盖，`setModel(sessionId, null)` 清除覆盖，两者均可在执行期间使用。`getModel(sessionId)` 返回 `Result<ModelSelection | null>`。目录中缺少完整选择时返回 `null`。实际变更成功后，经注入的事件总线发出带 `sessionId` 的 `session_model_changed`。`getSessionStatus(sessions, sessionId)` 只读最新检查点并返回待办或执行状态，供宿主重建交互界面。[状态接口](../src/session/status.ts)

`getHistory` 返回带稳定 ID 的正式消息，旧数据在共享锁内补齐 ID。`addMessage/addMessages/deleteMessage/clearMessages` 操作同一份正式历史。删除一条工具结果会同时删除对应的 assistant 调用批次和结果，保留其他回合的有效配对。应用可将相同方法接到界面、快捷指令或受限工具上。[会话管理](../src/session/manager.ts)

## 注册、暴露与执行工具

宿主调用 `ToolRegistry.list(category?)/describe(name)` 查看目录项的功能分类、来源和审批能力。`ToolInfo.category` 是一个 1 至 64 字符的单层标识，以小写字母开头，其余字符允许小写字母、数字、`_` 和 `-`。省略分类的旧注册归 `other`。`ToolInfo.source.kind` 可以是内核的 `builtin`、宿主注册的 `local` 或远端目录的 `mcp`，最后一种同时保留 `namespace` 和 `remoteName`。`AgentRuntime.listTools(category?)` 提供当前实例启用的内建工具和授权可发现的业务工具。完整 Schema 是否随模型请求发送，还由可见性、展开状态和模型能力决定。[工具描述](../src/tools/registry.ts)

| 场景 | 实际签名或调用点 |
| --- | --- |
| 声明式工具 | `defineTool({ name, title?, description, inputSchema, outputSchema?, execute })`，条件写入使用 `prepare` 和 `executeApproved` 替换 `execute`。单个工具用 `register(definition)` |
| 成组安装本地工具 | `registerGroup({ category, tools })` 原子安装并返回 `Result<{ dispose(): void }>`。[示例](创建与运行Agent.md#自定义工具) |
| 位置参数形式 | `register(name, description, zodSchema, handler, preHook?, capabilities?)` |
| 需要具体预览的写操作 | `registerGuarded(name, description, zodSchema, { revision?, prepare, executeApproved }, capabilities?)` |
| 只读核实已派发的外部操作 | `registerOutcomeCheck(name, check)` |
| 按模块安装内核工具 | `registerHistoryTools`、`registerStatusTool`、`registerDiagnosticsTool`、`registerModelCatalogTool`、`registerPromptPresetTools` 均返回 `Result<void>`。每组原子注册，来源为 `builtin`。[参数与作用域](../ARCHITECTURE.md#工具如何暴露校验与审批) |
| 接入远程目录 | `registerMcpTools(registry, namespace, connectedClient, signal, options?)`，第五个参数兼容直接传入 `compileSchema` |
| 分类与角色授权 | `registerBuiltinGroup(category, install)` 统一声明一组的类别；本地 `register`/`registerGuarded` 的能力选项支持 `{category, capabilities?}`。MCP 使用宿主的 `options.categoryFor(remoteName)`。`createToolGrants(registry, {categories, tools})` 可用于 `Smith.open` 与 `AgentRole.grants`。[用法](创建与运行Agent.md#按工具分类给角色授权) |
| 向实例授予权限 | `registry.scope(grants, { allowNetwork, allowDelete })`，或将对应选项传给 `Smith.open` |
| 组合工具 | handler 的 `OperationContext.invoke(name, args)`，继承当前执行绑定、授权和取消信号 |
| 计划扩展 | `registerPlanTool(registry, plans)` 接受 `new PlanStore(storage, ownership)`，也可使用原有的三个参数。宿主按需授予 `plan` |

宿主使用 `{ sessionId, taskId }` 标识工具所属任务。注册表兼容旧参数 `executionId`，两个标识冲突时返回 400。注册表将同时包含两个同值字段的 `BoundExecutionScope` 传给 `prepare(args, signal, execution?)`、工具执行上下文以及 `checkOutcome(args, operationId, signal, execution?)`。审批绑定预览时的会话和执行，跨任务核实回执使用原操作保存的任务 ID。旧版审批令牌、文件回执和待核实记录沿用 `executionId` 存储字段。旧回执未记录该 ID 时，检查器收到 `undefined`；依赖作用域的检查器应保留待核实状态。

`ToolInfo` 提供 `title`、`readOnly`、`capabilities` 与 `approvalKind`。后者区分 `none`、`invocation`、`conditional`。是否需要询问由当前授权决定。模型请求中的工具定义只含 `name`、`description` 和 `inputSchema`。直接实现 `ScopedTools` 的宿主可以在启动处理器时调用 `ToolInvocation.onStart`，并用 `denied` 核对本任务已拒绝的调用。

模型适配器将工具参数 JSON 解析成值。对于 `register` 注册的工具，执行器用该工具的 Zod Schema 校验值，通过后把解析好的参数交给可选的 `preHook`。只有前置条件通过才执行 `handler`。这些检查随调用自动运行。

执行器同时校验工具回调返回的 `Result` 五个字段及其组合。成功的 `preHook` 必须给出布尔值。工具返回给模型的业务数据须能无损保存为 JSON。无返回数据的工具可显式使用 `success(undefined)`，写入会话时统一保存为 `data: null`。新调用漏掉 `data` 会被判为格式错误，读取旧版会话时仍兼容此字段缺失的成功记录。参数校验失败、前置条件拒绝或返回格式错误，都会按本次 `callId` 回填失败结果，供模型决定下一步。

`resident` 常驻完整定义，`discoverable` 先展示名称和用途，再由模型展开，`internal` 供宿主的工具组合使用。权限分别为 `allow/ask/deny`。隐藏的内部调用也要检查授权，需审批的内部操作交回顶层审批。远程客户端、传输和身份认证由宿主注入。默认 MCP Schema 编译器支持常用 JSON Schema 子集，遇到不支持的约束会拒绝注册；宿主可注入完整校验器。

- **检索与翻页**　模型可用 `search_tools({})` 浏览获准发现的注册工具，也可组合 `category` 精确筛选与 `query` 文本查询，返回 `{items, hasMore, nextCursor?}`。用相同筛选条件和新游标继续，每页默认 8 项，最多 32 项。搜索与翻页都只返回简卡，展开后才加载参数定义。已有的 `search_tools({query})` 保留数组返回值及 `msg` 续页提示。
- **批准写入**　只读 `prepare` 产生预览和目标版本。注册表将目标版本与工具来源、注册身份和修订绑定，再持久化待审批项。宿主可声明稳定的 `revision` 以便重启后验证同一实现，行为改变时应更换修订。热替换、版本不匹配或缺少跨重启身份证据都需重新预览。实际写入由工具原子比较目标版本，变化时返回 `STALE_APPROVAL`。[工具注册表](../src/tools/registry.ts)
- **MCP 接入**　`McpCatalogOptions.guardFor(remoteName)` 由可信宿主提供远程写操作的预览和条件提交。宿主可通过 `supportsApproval` 判断能否开放逐次审批。目录上限 `maxPages/maxTools` 默认为 64 页、1024 项。第四个参数 `signal` 管理本次目录发现，宿主可另传 `options.connectionSignal` 并在该连接关闭时取消它，让 Smith 移除这条连接仍持有的工具。每次重连使用新的信号。[MCP 接口](../src/tools/mcp.ts)

## 宿主斜杠命令

`SlashCommandRegistry.register({name, description, run})` 注册人类输入的命令。`dispatch(input)` 返回 `Promise<Result<SlashOutcome>>`，宿主根据 `kind` 显示本地结果（`display`）、发送一条用户消息（`send`）或退出（`exit`）。普通文本直接发送，`//help` 发送字面量 `/help`。已展开模板的文本直接作为消息消费。CLI 用 `/preset` 管系统模板、用 `/prompt` 管用户快捷提示词，两个命令都调用同一套预设 CRUD。网页也可以将按钮接到这些管理接口。[命令接口](../src/host/slash.ts) · [CLI 命令实现](../examples/cli-commands.ts)

## 输入、问答、停止和恢复

```ts
import type { AgentRuntime, Answer } from "smith-agent-harness"

export function submitAnswers(runtime: AgentRuntime, callId: string, answers: Answer[]) {
  return runtime.resume(callId, answers)
}
```

- `run(input)` 启动一次执行。`send(input)` 按运行状态选择启动或补充，忙时返回 `{status: "steered"}`。旧快照标为运行中时，通过共享会话锁区分正在执行和已经中断的任务，保持待答、待批状态。`SessionOwnership.tryRunExclusive?` 可无等待地判断当前锁能否取得。`inputQueue.add(input)` 接受单条文本或一批非空文本。内置输入队列按数组顺序一次写入整批，各条输入作为独立任务消费。自定义输入队列可实现 `appendBatch`；缺少该能力时多条入队返回 501。Web 的普通发送使用这个入口。修改和撤回通过 `inputQueue.update(inputId, text)` 和 `inputQueue.delete(inputId)`。立即发送调用 `inputQueue.steer(inputId, taskId)`，沿用原条目 ID。添加方法在输入持久入队后返回，后台消费可继续运行。`await inputQueue.drain()` 可显式等待当前可执行的队列工作；同一控制器上的并发调用共享消费任务，待答或待审批时返回。
- `ask_user` 接受一组题目。文本答案为 `{questionId, text}`，选择答案为 `{questionId, optionIds, otherText?}`。人类回答和角色回答共用结构及选项校验，未填写的可选字段在保存前移除。单选自填可替代已有选项，多选自填可补充选项。问题用 callId 恢复，每题按 questionId 核对。
- `Outcome` 区分 `done`、`truncated`、`waiting_user_reply` 和 `waiting_approval`。截断且已有正文时，历史消息带有 `stopReason: "length"`，工具调用会被丢弃。提交答案调用 `resume`，审批用 `approve/deny`。保存待办后才发布等待事件。
- `stop()` 会结束对上下文构造器和模型回复的等待，保留正式历史和已接收的输入。排队任务使用新的运行信号。`inputQueue.drain()` 遇到已持久化并结束的失败任务时继续后续独立任务，并向调用方返回首个错误。存储拒绝记下输入时，原项留下待恢复。宿主传入的外部 `abortSignal` 取消该实例的后续工作，包括新的补充和排队输入。
- Runtime 在向 handler 派发前保存 `operationId` 与调用快照。中断后通过 `operations.check(operationId)` 只读核实。`completed` 回填历史，`not_completed` 与 `unknown` 保留记录供用户决定。`operations.retry(operationId)` 显式发起一次新调用，保留旧操作的核实入口，并关联重试调用和实际派发 ID。等待重试审批时若原操作已核实完成，旧预览失效。[恢复回归](../tests/interaction.ts)

## 事件、日志与多 Agent 扩展

标准事件有 `agentId`、`traceId`、可选 `subTraceId/sessionId/callId`、`type/phase/content/isInnerThought/timestamp`。EventBus 给各订阅者独立的事件副本，隔离同步异常和异步拒绝。分发期间新注册的监听器从下一条事件起接收通知，取消句柄只对原注册生效。UI 可消费实时文本。诊断订阅跳过 `model_delta`，`done` 和 `tool_progress` 仅记录阶段名，交给宿主日志器的其他消息按规则脱敏。`StoredLogs.listPage(filter?, cursor?, limit?)` 通过绝对游标分页，`retainPages(n)` 显式保留最近 n 个存储页，每页 128 条。[标准事件](../src/core/events.ts) · [日志](../src/logging/logger.ts)

`bindWorkerAgent(port, runtime, events?)` 在 Worker 内绑定已组装的单会话实例。宿主通过 `new WorkerAgentClient(port)` 发送 run、resume、approve、deny 或 stop，请求和事件经 MessagePort 传递。客户端按发出的命令校验返回值，待答和审批状态复用会话快照的结构约束。破损回复使对应请求失败，端口仍可处理后续请求。线程内的工具白名单和模型由宿主初始化代码决定。[Worker 宿主](../src/host/worker.ts)

`Orchestrator(smith, { roles, concurrency, maxQueued?, maxDepth?, handleWaiting? })` 按宿主角色表构造子实例。为父实例注入 `delegation: orchestrator.delegation(parentGrants, roleNames)` 后开放 `spawn_agent`。每个子实例分配新 sessionId 和 subTraceId，共享根 traceId、工具目录和底层服务。授权取父实例当前权限与角色允许范围的交集。默认叶角色关闭追问和再次委派。父模型可提交单项任务或 `tasks` 数组。顶层等待队列默认上限 64，满时返回 429。角色互答使用 `ask_user.responder`，可用 `context` 显式附加最多 4000 个字符的背景，按序讨论使用 `discuss`。[编排实现](../src/orchestration/orchestrator.ts) · [多角色验收](../tests/orchestration.ts)
