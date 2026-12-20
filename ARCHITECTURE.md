# Smith 技术架构

Smith 的核心是一个可独立运行的 `AgentRuntime`。宿主用 `Smith` 组装依赖，运行时只通过接口使用模型、会话存储和工具。先理解一次单 Agent 任务，再看 Plan、Worker、MCP 和多 Agent 扩展。[项目介绍与启动](README.md) · [接口定义](src/interfaces/index.ts) · [公共导出](src/index.ts) · [TypeScript 接口约定](docs/单Agent-TypeScript接口约定.md)

| 部分 | 要点 | 文档 |
| --- | --- | --- |
| 执行模型 | Turn、Task、Step 三层；只有 Task 是有身份和状态的实体 | [一次任务如何执行](docs/site/runtime.md) |
| 任务生命周期 | 空闲、运行中、挂起、失联；用户消息走输入队列，按钮类操作经 `command` 直接作用于任务 | 同上 |
| 并发与持久化 | 会话锁三个方法；每次状态变化一次原子提交；有副作用的工具先记账再执行 | 同上 · [刷新与中断恢复](docs/site/recovery.md) |
| 工具系统 | 一份定义、一种注册方式；目录、授权、分发器三个概念 | [工具与权限](docs/site/tools.md) |

## 宿主如何组装 Smith

`new Smith(...)` 接收宿主提供的 `currentModel`，可选注入会话仓库、工具注册表、事件总线、日志器和按会话选模型的 `sessionModels`。`smith.open(...)` 为一个会话创建控制器，给出会话 ID、新建会话时的系统提示、工具授权和每个任务的步数预算（默认 16）。用相同 `sessionId` 打开同一仓库即可继续原有会话。[Smith 入口](src/smith.ts) · [运行时](src/kernel/runtime/agent.ts)

```mermaid
flowchart LR
    H["宿主（CLI、浏览器、桌面）"] --> R["Smith.open → AgentRuntime"]
    R --> M["ModelBinding → LLMAdapter"]
    R --> D["ToolDispatcher"]
    D --> G["ToolRegistry + ToolAccess"]
    R --> S["SessionStore（快照、输入队列、会话锁）"]
    S --> I["IStorage"]
    R -. 运行事件 .-> E["EventBus"]
    S -. 会话事件 .-> E
    G -. 注册与注销事件 .-> E
    E --> U["UI 订阅者"]
    E --> L["可选 DiagnosticLogger → StoredLogs → IStorage"]
```

`IStorage` 和 `SessionLock` 是两个独立契约：前者决定数据存在哪里，后者决定谁能同时执行。会话和日志可以各用一个驱动：

```ts
import { DiagnosticLogger, EventBus, Smith, StoredLogs, StoredSessions } from "smith-agent-harness"
import type { IStorage, ModelBinding, SessionLock } from "smith-agent-harness"

export function createSmith(currentModel: () => ModelBinding, sessionData: IStorage, logData: IStorage, lock: SessionLock) {
  const events = new EventBus()
  const sessions = new StoredSessions(sessionData, events, lock)
  const logger = new DiagnosticLogger(new StoredLogs(logData, lock))
  return new Smith({ currentModel, events, sessions, logger })
}
```

**`examples/` 是参考宿主，不是内核。** `npm run smith` 跑的 CLI 演示如何组装 Smith：`SessionManager` 新建会话，`MemorySessions` 保存对话，记忆和计划使用进程内的 `MemoryStorage`，SQLite 保存跨进程复用的提示词预设。CLI 订阅当前会话的 `tool_progress` 显示进度，挂起时按原因读取答案、批准选择或"继续/重试"。[CLI 宿主](examples/smith.ts) · [CLI 工具](examples/cli-tools.ts) · [预设存储](examples/cli-presets.ts)

### 源码分层与公共导出

源码按契约、内核、领域、适配器、宿主分层，只允许向内依赖，由 `tests/architecture.test.ts` 检查。契约集中在 `src/interfaces/`，不依赖任何实现。各层职责见[模块地图](docs/site/module-map.md)。

| 边界 | 推荐引入 | 内容 |
| --- | --- | --- |
| 契约 | `smith-agent-harness/interfaces` | `LLMAdapter`、`SessionStore`、`IStorage`、`ToolDefinition`、`WorkspaceFiles`、`Delegation` 等类型 |
| 内核 | `smith-agent-harness/kernel` | `AgentRuntime`、`ToolRegistry`、`defineTool`、上下文构建、`Result`、`EventBus` |
| 适配器 | `smith-agent-harness/adapters/openai`、`.../adapters/storage`、`.../adapters/browser`、`.../adapters/node`、`.../adapters/tauri` | 模型与平台驱动 |
| 会话与内核 | `smith-agent-harness/core` | `Smith`、内核、会话、工作区与项目 |
| 宿主 | `smith-agent-harness/host` | Worker 通信与动态工具权限 |
| 可选服务 | `smith-agent-harness/mcp`、`smith-agent-harness/orchestration` | MCP 连接、角色和委派 |
| 完整入口 | `smith-agent-harness` | 以上全部（Node 目录驱动除外，它只从 `adapters/node` 引入，保证根入口能在浏览器加载），加 `Smith` 组合根、会话、工作区、项目和宿主组件 |

### 错误与事件约定

- **公共门面**（`Smith`、`AgentRuntime`、`SessionStore`、`ToolRegistry` 等）返回 `Result`，不把未捕获异常交给宿主。不合法的任务命令返回 409 并附上当前状态。
- **平台适配器内部**可以 `throw`；进入公共门面时用 `describe` / `failure` / `alertFailure` 收敛。`notifyType: "alert"` 表示阻断或高危失败，普通业务失败用 `"toast"`。
- **事件**：一条总线。`KernelEvent` 是任务执行和工具目录，`HostEvent` 是配置、项目、工作区和会话管理；订阅方拿到的 `AgentEvent` 是两者的并集。`AgentStandardEvent` 是面向简单 UI 的薄映射，由总线在 `emit` 时同步生成。Worker 通道转发 `{ event, standard }`。
- **运行时内部**：`agent.ts` 是入口，负责会话锁、停止和命令路由；`commands.ts` 校验命令并生成状态变化；`runner.ts` 驱动步循环；`step.ts` 执行一步模型请求；`tool-calls.ts` 执行工具调用；`stop.ts` 收尾；`operations.ts` 核实结果未知的操作。[运行时目录](src/kernel/runtime/)

### 配置、提示词预设和斜杠命令

| 边界 | 所有者 | 使用方式 |
| --- | --- | --- |
| 应用设置 | `ConfigManager` 经宿主注入的 `IStorage` 读写 JSON，并发布配置变更事件 | CLI 的服务地址和密钥由环境配置提供 |
| 系统预设 | `PromptManager` 的 system 目录 | 新会话复制默认预设的文本。`/preset apply` 显式更改当前空闲会话 |
| 用户快捷提示词 | `PromptManager` 的 user 目录 | `/prompt use` 读取模板，作为一条用户消息发送 |
| 斜杠命令 | CLI 示例使用 `SlashCommandRegistry` 解析人类输入 | `/help`、`/tools` 直接显示信息，`/prompt use` 产生消息，`/exit` 退出 |

输入 `//help` 可以将字面量 `/help` 发给模型。模板展开后只发送一次，正文中的斜杠不会再次触发命令。[命令协议](examples/cli-slash.ts) · [CLI 路由](examples/cli-commands.ts)

Provider 测连与持久化分两步进行。保存前再次核对 Provider 的修订，测连期间另一宿主已修改或删除这项配置时返回 409。[配置管理](src/host/config/providers.ts)

## 一条消息如何跑完

以离线演示中输入 `Smith` 为例：模型先问统计方式，执行统计，请求批准写记忆，最后回复。回答问题和批准都发生在同一个任务里。[可运行的 CLI 场景](tests/cli-chat.ts)

1. 宿主调用 `runtime.send(text)`。消息先进输入队列；会话空闲时，运行时取出它开始任务：核实遗留的待核实操作，解析模型并把连接绑定到任务，取得授权范围，然后在一次提交里把消息写进历史、建立检查点。
2. 每一步开始前并入插话，按模型预算组装历史、系统提示和可见工具，请求模型。回复和待执行的调用一起提交。
3. 工具调用交给分发器。开头连续的只读调用并行执行，有副作用的调用先记"已开始"再执行。`ask_user` 和需要审批的调用让任务挂起。
4. 宿主先检查外层 `Result.ok`，再按 `data.status` 处理：

| `data.status` | 宿主接下来做什么 |
| --- | --- |
| `done` | 显示 `data.text`；`truncated` 为真时提示达到输出上限 |
| `suspended` | 按 `suspension.reason` 展示问题、审批预览、"继续"或"重试"，再发送对应命令 |
| `stopped` | 把 `drafts` 放回输入框 |

同一会话可以依次完成多个任务。运行中再 `send` 的消息作为插话并入当前任务；挂起时 `send` 的消息作为用户回应解除挂起。`command({ kind: "stop" })` 停止任务。[任务执行规则](docs/site/runtime.md)

## 模型接入与替换

`ModelBinding` 把模型、采样参数、`LLMAdapter`、工具能力和上下文预算绑定在一起。运行时只接受 `currentModel()` 或 `resolveModel(signal, route?)` 注入完整绑定，并统一调用 `adapter.generate(request, signal, onTextDelta)`。任务开始时解析一次模型，把连接记在检查点的 `route` 上，之后每一步都按它取回同一个模型；会话中途改选的模型从下一个任务开始生效。接入 `sessionModels` 的宿主通过 `SessionManager.setModel` 保存单个聊天的模型选择。[适配器接口](src/interfaces/model.ts) · [模型解析](src/kernel/runtime/model.ts)

宿主通过 `createOpenAIAdapter(options, protocol?)` 选择协议。OpenAI 官方 API 根地址默认走 Responses，其他地址默认走 Chat Completions，两者都可以显式覆盖。[协议选择](src/adapters/openai/protocol.ts)

Responses 适配器使用 `store: false`，从 Smith 会话历史构造每次请求。推理模型所需的加密续接数据随工具批次保存，只有原连接和模型可以取回；切换模型、转为纯文本对话或生成历史摘要时会过滤这部分数据。[Responses 适配器](src/adapters/openai/responses.ts)

服务商的 `models` 保存每个模型的调用 ID、别名、协议和能力。`capabilities.tools: false` 关闭工具调用。`listModels` 查询远端目录，`testModel(binding, signal)` 发送一条短消息验证生成。只改别名时沿用已有连接。[提供方管理](src/host/config/providers.ts) · [文本对话测试](src/kernel/model/test-model.ts)

每次模型请求使用独立的历史与工具定义快照。取消和超时覆盖取凭据、等待响应头和读取正文；宿主模型回调即使忽略取消信号，运行时也会停止等待并丢弃迟到的结果。[协议测试](tests/provider.ts)

Windows 上如果浏览器走手动代理，而 CLI 报 `fetch failed`，可在本机 `.env` 让 Node 使用同一个代理。终端已有 `NODE_OPTIONS` 时，将参数追加到原值。[Node.js 代理启动参数](https://nodejs.org/download/release/v22.21.0/docs/api/cli.html#--use-env-proxy)

```dotenv
NODE_OPTIONS=--use-env-proxy
HTTPS_PROXY=http://127.0.0.1:实际端口
NO_PROXY=localhost,127.0.0.1,::1
```

### 上下文构建与用量

每次请求按模型预算从最近的历史页向前选取。系统提示、宿主的 `contextSections` 和当前任务必须配对的调用及结果始终保留。已经结束的旧工具轮放不下时，用工具自己的 `receipt` 留一张短纸条（文件工具留下路径和版本），完整参数和正文仍留在会话与工作区里，模型可以用 `search_history`、`read_file` 回读。发给模型的内容是投影，不另存一份。[上下文构建](src/kernel/model/context.ts) · [长文件追问回归](tests/artifact-followup.ts)

| 输入 | 默认选择与预算 |
| --- | --- |
| 系统提示、宿主任务指导 | 始终纳入。指导必须来自宿主信任的配置 |
| 当前任务的消息与工具交换 | 保住当前输入和必须配对的调用及结果；放不下时报告超限 |
| 近期对话 | 优先保留紧邻的上一轮，必要时使用工具回执 |
| 记忆、计划和工作区材料 | 宿主通过 `contextSections` 显式提供，按顺序整段试放，超过剩余预算时跳过 |
| 工具定义 | 计入实际发给模型的工具 schema，包括本任务已展开的工具 |

`measureContextUsage(request, budget)` 用宿主计数器度量最终请求。每次模型回复提交时，运行时把这次请求的用量一起写进会话快照：度量不了时清为空，适配器出错时保留上一次的值。`runtime.context.getUsage()` 读取已保存的用量，`previewUsage(draft)` 按当前草稿和模型预估，实时值通过 `context_ready` 事件推送。供应商实报的 token 数在 `model_end.usage` 里。[用量度量](src/kernel/model/context-usage.ts) · [宿主用法](docs/创建与运行Agent.md#查看发给模型的上下文占用)

## 存储、会话与日志

`IStorage` 提供异步的 `get`、`set`、`remove` 和必需的 `applyBatch`，可选 `keys(prefix)` 按前缀枚举。存储值限于可无损表示的 JSON。宿主可以给设置、会话、日志分别传入驱动，也可用 `openHostStorage()` 选择后端。[存储契约](src/interfaces/storage.ts) · [宿主选择逻辑](src/adapters/open-storage.ts)

`StoredSessions` 把一个会话存为一条头记录和若干封存的历史页：头记录保存系统提示、最近的消息、任务检查点、输入队列、待核实操作和审批规则；写满 32 条的消息封存为不可变的页。每次提交把新页、头记录和活动索引放进同一次批量写入。[会话存储](src/session/store.ts)

`SessionManager` 管理会话目录：新建、改标题、追加消息、清空和删除。这些宿主编辑用 `lock.tryRun` 进行，任务正在执行时返回 409。删除会话时一起清理记忆、计划等注册给它的资源。[会话管理](src/session/manager.ts)

| 驱动 | 数据放在哪里 | 典型用法 |
| --- | --- | --- |
| [MemoryStorage](src/kernel/storage/storage.ts) | 当前实例的内存 | CLI 临时会话、测试 |
| [WebStorage](src/adapters/browser/web-storage.ts) | 宿主传入的 `localStorage` 或 `sessionStorage` | 浏览器设置、偏好 |
| [IndexedDBStorage](src/adapters/browser/indexeddb.ts) | 浏览器 IndexedDB 数据库 | 浏览器持久化会话、消息和日志 |
| [SQLiteStorage](src/adapters/sqlite.ts) | 宿主提供的 SQLite 连接 | CLI 或桌面应用跨重启续聊 |

会话锁：单进程用 `MemoryLock`，同源多标签页用 `BrowserLock`（Web Locks）。多个进程写同一个库时，宿主需要提供所有写入方共用的锁。[会话锁](src/kernel/session/lock.ts) · [驱动测试](tests/drivers.ts)

`EventBus` 发布运行、会话、工具和配置事件，订阅者的同步抛错和异步失败都隔离在各自的订阅者内。配置 `logger` 后，`Smith` 把它接为订阅者；诊断订阅跳过流式文本。`StoredLogs` 通过 `IStorage` 写入，提供过滤、分页、导入导出和按页清理（`retainPages(n)`）。[事件定义](src/interfaces/events.ts) · [日志实现](src/host/logging/logger.ts)

## 工具

宿主用 `registry.register(def)` 或 `registry.registerGroup({ tools, category, source })` 安装工具，再用 `registry.access(rules, policy)` 创建会话授权。`ToolDispatcher` 对所有调用先校验参数，再按授权决定是否询问。[工具与权限](docs/site/tools.md)

| 模块与定义函数 | 模型能做什么 | 范围 |
| --- | --- | --- |
| 会话 · `historyTools(reader)` | `search_history` 按字面检索，`read_message` 按稳定 ID 分段读正文 | 当前会话，含已裁出模型上下文的消息 |
| 记忆 · `new Smith({ currentModel, memory: { store } })` | `search_memory` 检索，`save_memory` 保存，`delete_memory` 删除 | 默认按会话隔离。宿主另行授权，写入前可预览，按 `operationId` 核实 |
| 工作区 · `fileTools(files, approvalScope?)` | `list_files`、`read_file`、`edit_file`（在指定版本上替换唯一匹配）、`write_file` | 宿主绑定的一个根目录。修改类工具支持审批 |
| 会话目录 · `sessionFileTools(...)` | 文件工具使用会话的有效目录 | 项目目录优先，任务开始时由 `captureToolScope` 取得授权范围 |
| 项目 · `projectFileTools(...)` | 文件工具可选传 `mountId`，`list_mounts` 列出可用目录和权限 | 项目会话的挂载点 |
| 进度 · `reportStatusTool` | `report_status` 报告一句进度 | 运行时发布 `tool_progress` |
| 日志 · `diagnosticsTool(logs)` | `read_diagnostics` 按级别分页 | 当前会话的诊断记录 |
| 模型 · `modelCatalogTool(providers)` | `list_models` 分页查看已配置的模型 | 宿主提供的目录 |
| 快捷提示词 · `promptPresetTools(prompts)` | `list_prompt_presets`、`read_prompt_preset` | 宿主显式授权的用户目录 |
| 计划 · `planTool(plans)` | `plan` 读取步骤并按版本更新 | 当前会话的当前任务 |

文件工具与宿主编辑器可以共享 `withWorkspaceEvents(files, workspaceId, events)` 返回的端口，成功写入后发布 `workspace_files_changed`，其他标签页据此刷新。[文件端口](src/workspace/files.ts)

工具目录按「功能分类 → 工具」组织，每个工具只有一个 `category`。`source.kind` 独立记录来源：Smith 提供的 `builtin`、宿主本地的 `local`、远端的 `mcp`。宿主用 `registry.list(category)` 和 `registry.describe(name)` 查看目录。[工具注册表](src/kernel/tools/registry.ts)

## 对象与 ID 对照

| 字段 | 标识什么 | 什么时候用 |
| --- | --- | --- |
| `sessionId` | 一段可多轮续聊的会话 | 打开会话、读取状态 |
| `taskId` | 会话内的一个任务 | 关联计划、审批凭据和授权范围 |
| `projectId` | 多个对话共享的一组目录与访问规则 | 项目会话共享配置，各自保存历史和记忆 |
| `mountId` / `workspaceId` | 目录在项目或会话中的挂载 / 底层文件空间 | 文件工具接受前者，宿主用后者找到驱动 |
| `agentId` | 事件来源的 Agent，单 Agent 默认取 `sessionId` | 识别发言或执行的角色 |
| `ModelRoute` | `{ providerId, modelId, routeKey? }` | 任务绑定的模型连接 |
| `traceId` / `subTraceId` | 根链路 / 子 Agent 链路 | 串起一次执行的事件和日志 |
| `StoredMessage.id` | 历史中每条消息的稳定 ID | 查询消息 |
| `QueuedMessage.id` | 输入队列中的一条消息 | 修改、撤回尚未被取走的消息 |
| `callId` | 模型发起的一次工具调用 | 配对调用和结果；回答、批准、拒绝时指认调用 |
| `questionId` / `optionIds` | 一组提问中的题目及所选选项 | 提交单选、多选与自填答案 |
| `operationId` | 一次有副作用的调用 | 中断后核实或重试 |
| `LogEntry.id` | 单条诊断日志 | 日志导入去重 |

## 可选模块与开发依据

| 模块 | 何时接入 |
| --- | --- |
| [配置、提示词、Provider 管理](src/host/config/index.ts) | 宿主需要设置管理、提示词模板、服务连接测试或模型切换时。Provider 保存凭据引用，实际密钥由宿主解析 |
| [Plan 工具](src/session/tools/plan.ts) | 任务需要显式保存步骤时注册。把同一个 `PlanStore` 传入 `SessionManager` 的资源列表即可随会话清理 |
| [Worker 宿主](src/host/worker.ts) | 需要在独立 Worker 中执行时，通过 MessagePort 驱动运行时。构建后可运行 `node dist/examples/smith-worker.js` |
| [MCP 工具接入](src/adapters/mcp/client.ts) · [服务示例](examples/mcp-stdio.ts) | 接入已连接的 MCP 客户端，或把已绑定的会话开放为服务 |
| [多 Agent 编排](src/host/orchestration/orchestrator.ts) | 需要委派时接入。编排器用同一个 `Smith.open` 创建子运行时，子会话 ID 由父调用的 `operationId` 推出；角色、父授权和请求共同限定工具范围，并发数和深度由宿主控制。子任务挂起时交给宿主的 `handleSuspended` |

术语见[术语表](term.md)。架构的原始出发点见 [01 原始架构开发文档](01-原始架构开发文档.md)，讨论背景保存在 [02 豆包原始对话 · 70 问](docs/references/02-豆包原始对话-提问70.md)。核对产品行为看 [单 Agent 开发设计](docs/单Agent开发设计.md)，查类型签名看 [TypeScript 接口约定](docs/单Agent-TypeScript接口约定.md)。
