# Smith 技术架构

Smith 的核心是一个可独立运行的 `AgentRuntime`。宿主用 `Smith` 组装依赖，运行时通过接口使用模型、会话和工具。先理解一次单 Agent 执行，再看后面的 Plan、Worker、MCP 和多 Agent 扩展。[项目介绍与启动](README.md) · [接口定义](src/interfaces/index.ts) · [公共导出](src/index.ts) · [完整 TypeScript 接口约定](docs/单Agent-TypeScript接口约定.md)

## 设计决策（重建中）

运行时和工具系统正在按下面五块重建。本文其余部分描述当前代码；切换完成后，这里的设计会替换对应章节。

| 部分 | 要点 | 文档 |
| --- | --- | --- |
| 执行模型 | Turn、Task、Step 三层；只有 Task 是有身份和状态的实体 | [运行时设计](docs/design/runtime.md#一执行模型) |
| 工具系统 | 一份工具定义、一种注册方式；目录、授权、分发器三个概念；按变化原因拆分子模块 | [工具系统设计](docs/design/tools.md) |
| 任务生命周期 | 空闲、运行中、挂起三种状态；用户消息走输入队列，按钮类操作直接作用于任务 | [运行时设计](docs/design/runtime.md#二任务生命周期) |
| 并发控制 | 会话锁三个方法；先支持单窗口，契约给多程序留余地 | [运行时设计](docs/design/runtime.md#三并发控制) |
| 持久化一致性与崩溃恢复 | 每次状态变化一个事务；有副作用的工具先记账再动手 | [运行时设计](docs/design/runtime.md#四持久化一致性与崩溃恢复) |

## 宿主如何组装 Smith

`new Smith(...)` 接收宿主提供的 `currentModel`，并可注入会话仓库、工具注册表、事件总线和日志器。`smith.open(...)` 为一次打开的会话创建运行控制器，指定会话 ID、系统提示词、工具授权和模型请求上限。用相同 `sessionId` 打开同一仓库可以读取原有会话。[Smith 入口](src/smith.ts) · [运行时](src/kernel/runtime/agent.ts)

```mermaid
flowchart LR
    H["宿主（CLI、浏览器、桌面）"] --> R["Smith.open → AgentRuntime"]
    R --> M["ModelBinding → LLMAdapter"]
    R --> T["ToolRegistry 提供的授权工具集"]
    R --> S["SessionStore"]
    S --> SS["StoredSessions"]
    SS --> I["IStorage"]
    R -. 运行事件 .-> E["EventBus"]
    SS -. 会话事件 .-> E
    G["ToolRegistry"] --> T
    G -. 注册与注销事件 .-> E
    E --> U["UI 订阅者"]
    E --> L["可选 DiagnosticLogger"]
    L --> LS["StoredLogs"]
    LS --> I
```

图中的 `IStorage` 是契约。会话和日志可以各用一个驱动。下面的宿主工厂也把写入协调策略作为依赖传入，业务层无需知道底层数据库的类型。

```ts
import { DiagnosticLogger, EventBus, Smith, StoredLogs, StoredSessions } from "smith-agent-harness"
import type { IStorage, ModelBinding, SessionOwnership } from "smith-agent-harness"

export function createSmith(
  currentModel: () => ModelBinding,
  sessionData: IStorage,
  logData: IStorage,
  ownership: SessionOwnership
) {
  const events = new EventBus()
  const sessions = new StoredSessions(sessionData, events, ownership)
  const logger = new DiagnosticLogger(new StoredLogs(logData, ownership))
  return new Smith({ currentModel, events, sessions, logger })
}
```

**`examples/` 是参考宿主，不是内核。** `npm run smith` 跑的 CLI 演示如何组装 Smith；产品代码应复制其装配思路，而不是依赖 `examples` 目录。当前 CLI 由 `SessionManager` 新建会话 ID，`MemorySessions` 保存对话，`SessionNotes` 和 `PlanStore` 使用进程内的 `MemoryStorage`，SQLite 保存跨进程复用的提示词预设。CLI 订阅当前会话的 `tool_progress` 并显示进度。离线演示的 `append_note` 只服务统计审批路径；正式宿主请用内核 `registerNoteTools` 的 `save_note` / `list_notes` / `read_note`。两者可共用同一 `SessionNotes` 实例，但不要再增加第三套笔记工具。诊断日志与多模型目录由需要它们的宿主装配。[CLI 宿主](examples/smith.ts) · [CLI 工具](examples/cli-tools.ts) · [预设存储](examples/cli-presets.ts)

### 源码分层与公共导出

源码按契约、内核、领域、适配器、宿主分层，只允许向内依赖，由 `tests/architecture.test.ts` 检查。契约集中在 `src/interfaces/`，它不依赖任何实现，也不声明类；只有某个驱动使用的平台类型写在驱动文件里。各层职责见[模块地图](docs/site/module-map.md)。

| 边界 | 推荐引入 | 内容 |
| --- | --- | --- |
| 契约 | `smith-agent-harness/interfaces` | `LLMAdapter`、`SessionStore`、`IStorage`、`WorkspaceFiles`、`Delegation` 等类型 |
| 内核 | `smith-agent-harness/kernel` | `AgentRuntime`、`ToolRegistry`、上下文构建、`Result`、`EventBus` |
| 适配器 | `smith-agent-harness/adapters/openai`、`.../adapters/storage`、`.../adapters/browser`、`.../adapters/node`、`.../adapters/tauri` | 模型与平台驱动 |
| 完整入口 | `smith-agent-harness` | 以上全部，加 `Smith` 组合根、会话、工作区、项目和宿主组件 |

### 错误与事件约定

- **公共门面**（`Smith`、`AgentRuntime`、`SessionStore`、`ToolRegistry` 等）对外返回 `Result`，不把未捕获异常交给宿主。
- **平台适配器内部**可以 `throw`；进入公共门面时用 `describe` / `failure` / `alertFailure` 收敛。`notifyType: "alert"` 表示阻断或高危失败（如会话并发冲突、模型路由变更），普通业务失败用 `"toast"`。
- **事件**：宿主应优先订阅 `EventBus.subscribe` 拿到的结构化 `AgentEvent`（含 `callId`、`contextUsage` 等字段）。`AgentStandardEvent` 是面向简单 UI 的薄映射，由总线在 `emit` 时同步生成；新代码不要再发明第三套事件形状。Worker 通道转发 `{ event: AgentEvent, standard: AgentStandardEvent }`。
- **执行权与任务状态**：`AgentRuntime` 负责会话锁、控制器、取消和队列调度。取得执行权后，直接调用和输入队列消费都向 `TurnExecution` 提交同一种命令。每次命令独享事件来源和已启动任务标识。执行器负责读取检查点、推进状态、调用工具和模型，以及失败后的中断处理；执行器只接收取消信号，锁和控制器由调用方管理。[会话控制器](src/kernel/runtime/agent.ts) · [命令契约](src/kernel/runtime/types.ts) · [任务执行器](src/kernel/runtime/turn.ts)
- **宿主查询**：工具列表和上下文预览从 `session-view.ts` 读取，预览与正式生成共用请求构建和模型选择。实际生成在 `model-round.ts`，工具批次、审批和操作核实分别在 `tool-batch.ts`、`approval.ts` 和 `operations.ts`。

### 配置、提示词预设和斜杠命令

| 边界 | 所有者 | 使用方式 |
| --- | --- | --- |
| 应用设置 | `ConfigManager` 经宿主注入的 `IStorage` 读写 JSON，并发布配置变更事件 | CLI 的服务地址和密钥仍由环境配置提供 |
| 系统预设 | `PromptManager` 的 system 目录 | 新会话复制默认预设的文本。`/preset apply` 显式更改当前空闲会话 |
| 用户快捷提示词 | `PromptManager` 的 user 目录，有独立的增删改查、默认值和存储键 | `/prompt use` 读取模板，作为一条用户消息发送，可附加本次输入 |
| 斜杠命令 | 宿主使用 `SlashCommandRegistry` 解析人类输入 | `/help`、`/tools` 直接显示信息，`/prompt use` 产生消息，`/exit` 退出 |

普通文本直接进入会话。输入 `//help` 可以将字面量 `/help` 发给模型。模板展开后只发送一次，正文中的斜杠不会再次触发命令。未知命令向用户报告。等待回答或审批时，CLI 专门读取答案或批准选择。[命令协议](src/host/slash.ts) · [CLI 路由](examples/cli-commands.ts)

Provider 测连与持久化分两步进行。保存前会再次核对同一个 Provider 的修订。在测连期间，若另一宿主已修改或删除了这项配置，保存返回 `409`，界面可以重新读取并展示当前配置。[配置管理](src/host/config/providers.ts)

## 一条消息如何跑完

以离线演示中输入 `Smith` 为例，一次任务会依次经历选择统计方式、执行统计、批准写笔记和返回结果。用户在中途回答问题时，仍在同一次任务中。[可运行的 CLI 场景](tests/cli-chat.ts)

1. 宿主调用 `runtime.run(text)`。运行时读取会话，创建 `taskId`，保存用户输入。每次请求模型前，Smith 解析本次模型绑定，按其预算组装历史、系统指令和可见工具。接入 `sessionModels` 的宿主通过 `SessionManager.setModel` 保存单个聊天的模型选择，新建控制器或换标签页后仍可读取。默认每次任务最多请求模型 16 次，宿主可用 `maxModelRequests` 调整。[切换模型](docs/创建与运行Agent.md#在同一段聊天里切模型) · [上下文构建](src/kernel/model/context.ts)
2. 模型可以给出最终文本，也可以返回工具调用。运行时按 `callId` 把工具结果写回对话，再请求模型。`ask_user` 能发起文本、单选、多选问题，选择题可以允许自填。等待问题或审批前先保存待办。[提问与答案校验](src/kernel/tools/questions.ts) · [问答恢复测试](tests/scenario.ts)
3. 宿主先检查外层 `Result.ok`。失败时读取 `msg`，成功时按 `data.status` 处理下表。若用持久化驱动，重启后可以读取待办，用原 ID 恢复。[会话快照](src/session/store.ts) · [审批测试](tests/approval.ts)

| `data.status` | 宿主接下来做什么 |
| --- | --- |
| `done` | 显示 `data.text`，等待下一条输入 |
| `truncated` | 显示已保存的部分正文和输出上限提示，允许用户在原会话继续 |
| `waiting_user_reply` | 展示 `pending.questions`，收集各题答案后调用 `resume(pending.callId, answers)` |
| `waiting_approval` | 展示 `pending.preview`，用 `approvals.approve(pending.approvalId)` 或 `approvals.deny(pending.approvalId)` 提交决定 |

同一会话可以依次完成多个任务。运行中用 `inputQueue.steer(inputId, taskId)` 补充当前任务，`send(text)` 会按当前状态选择启动或补充，`inputQueue.add(text)` 显式排入后续任务，`stop()` 取消执行。`queue` 成功即表示输入已持久接收，消费在后台继续。需要等待本次消费结束或进入待办状态时，使用同一控制器的 `await inputQueue.drain()`。后续唤醒或消费失败通过错误事件报告，可调用 `inputQueue.drain()` 恢复。运行于同一 JS 环境、共享同一所有权对象的宿主可互相取消；另一环境持有支持非阻塞探测的锁时，停止请求返回 409。输入队列和消费记录支持恢复排队输入，宿主可用 `inputQueue.drain()` 唤醒空闲队列。[输入与恢复测试](tests/interaction.ts)

## 模型接入与替换

多窗口宿主可将界面选中的连接传给 `open({ requireExisting: true, expectedModel })`。内核在会话锁内检查会话是否存在，在提交用户输入前解析第一轮模型绑定，并核对后续每次生成的目标。模型菜单更改时，宿主通过 EventBus 的会话事件通知其他窗口重新读取目录和视图。[模型与会话锁回归](tests/managed-turns.test.ts)

`ModelBinding` 把模型、采样参数、`LLMAdapter`、工具能力和上下文预算绑定在一起。`AgentRuntime` 只接受 `currentModel()` 或 `resolveModel()` 注入完整绑定，不再支持把 `model` 与 `budget` 拆开传入。运行时统一调用 `adapter.generate(request, signal, onTextDelta)`。宿主通过 `createOpenAIAdapter(options, protocol?)` 选择协议。OpenAI 官方 API 根地址默认走 Responses，其他地址默认走 Chat Completions；两者都可以显式覆盖。已有连接在读取时使用相同规则。[适配器接口](src/interfaces/model.ts) · [协议选择](src/adapters/openai/protocol.ts)

Responses 适配器使用 `store: false`，从 Smith 会话历史构造每次请求。工具返回时按 `call_id` 配对；推理模型所需的加密续接数据随工具批次保存，只有原连接和模型可以取回。切换模型、转为纯文本对话或生成历史摘要时，内核会过滤这部分数据。CLI 按序列化字节估算预算，宿主也可以注入适合模型的 token 计数器。[Responses 适配器](src/adapters/openai/responses.ts) · [上下文构建](src/kernel/model/context.ts)

提供方配置中的 `textOnlyModels` 可声明仅支持文本的模型。保存配置时，宿主可以用 `listModels` 验证模型目录；要验证某个模型能生成文本，可显式调用 `testModel(binding, signal)`，它会单独发送一条短消息。HTTP 错误报告请求路径和状态，并在服务端返回已识别的错误代码或参数时显示它们。[提供方管理](src/host/config/providers.ts) · [文本对话测试](src/kernel/model/test-model.ts)

一次对话可以产生远大于模型窗口的文件。下一轮追问时，默认上下文构建器先尝试带上完整历史。已完成的旧工具轮超出预算时，会尝试保留用户要求、最终回复和小型工具回执，例如成功写入的文件路径与版本。完整参数和正文仍留在会话与工作区里。宿主可授权 `search_history` 浏览近期发言，并用 `read_file` 分段回读文件。[长文件追问回归](tests/artifact-followup.ts)

### 上下文构建与用量

`src/kernel/model/context.ts` 提供可独立使用的构建策略；Runtime 为每次模型请求选定绑定、权限内的工具和本会话的历史，构建完毕再交给 `LLMAdapter.generate`。会话中保存的全部消息、笔记和文件，与此次实际入模的材料各有自己的生命周期。模型适配器负责供应商协议和私有续接数据。[上下文构建](src/kernel/model/context.ts) · [运行时](src/kernel/runtime/agent.ts)

| 输入 | 默认选择与预算 |
| --- | --- |
| 系统提示、宿主任务指导 | 始终纳入。指导必须来自宿主信任的配置。 |
| 当前输入、补充指令与工具交换 | 保住当前输入和最近必须配对的调用及结果；放不下时报告超限。 |
| 近期对话 | 优先保留紧邻的上一轮，必要时使用带文件路径和版本的工具回执。 |
| 记忆、任务计划和工作区材料 | 宿主通过 `contextSections` 显式提供。使用参考资料消息，按宿主顺序整段试放，超过剩余预算时跳过该段。更早的历史继续使用剩余空间。 |
| 工具定义 | 计入实际发给模型的工具 schema，包括本轮按需展开的工具；纯文本绑定使用空工具表。 |

OpenAI 两个适配器发送工具回执时只包含 `ok`、`code`、`data`、`msg`。宿主历史保留通知策略；按序列化大小估算预算的宿主可用 `modelMessage` 获取一致的消息视图。

供应商返回输入和输出 token 数时，适配器会在 `Reply.usage` 提供 `inputTokens`、`outputTokens`。宿主按每轮 `model_end.usage` 读取实报值；缺报时字段省略。Chat Completions 在官方端点默认请求流末用量帧，支持该选项的兼容端点可设置 `includeStreamUsage: true`。

`measureContextUsage(request, budget)` 通过宿主计数器度量最终请求。默认分项按顺序计算增量。昂贵的 tokenizer 可设置 `budget.usageBreakdown: false`，用一次完整请求计数得到总量，分项显示为未细分。消息结构与模型字段产生的开销单列。无法可靠分摊时保留总数并标为未细分。工具调用消息里的正文和供应商续接信息计入工具调用组。预算单位可以是 tokens、UTF-8 字节或宿主计量单位。字节预算中的回复预留也采用字节；供应商的输出 token 限制通过适配器独立发送。

预估跟随草稿和模型选择变化，在内存中使用。实际请求的统计按 `sessionId` 隔离，只随原有会话检查点保存最近一份，包含计数、模型标识和时间。进程在请求中途硬退出时，重开会话可读到最近一次成功保存的快照。[宿主用法](docs/创建与运行Agent.md#查看发给模型的上下文占用)

OpenAI 的会话指南说明了输入、输出和推理对模型窗口的占用。Anthropic 的工程实践展示了保留文件路径、按需回读正文的做法。Vercel AI SDK 的逐步准备接口允许每次请求分别调整消息与工具。Smith 采用这些边界，宿主可以替换模型、存储和材料来源。[OpenAI 会话窗口](https://developers.openai.com/api/docs/guides/conversation-state) · [Anthropic 上下文工程](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents) · [AI SDK 逐步控制](https://ai-sdk.dev/docs/agents/loop-control)

Windows 上如果浏览器走手动代理，而 CLI 报 `fetch failed`，可在本机 `.env` 让 Node 使用同一个代理。以下配置适用于已验证的 Node.js 22.23.2，请把端口替换为系统代理的实际值。终端已有 `NODE_OPTIONS` 时，将参数追加到原值。[Node.js 代理启动参数](https://nodejs.org/download/release/v22.21.0/docs/api/cli.html#--use-env-proxy)

```dotenv
NODE_OPTIONS=--use-env-proxy
HTTPS_PROXY=http://127.0.0.1:实际端口
NO_PROXY=localhost,127.0.0.1,::1
```

每次模型请求都使用独立的历史与工具定义快照，适配器可按供应商协议转换这些数据。兼容服务声明返回 JSON 或 SSE 时，适配器按响应的媒体类型解析。请求的取消和超时覆盖取凭据、等待响应头和读取正文。宿主模型回调即使忽略取消信号，Runtime 也会停止等待并丢弃迟到的结果。[模型运行时](src/kernel/runtime/agent.ts) · [协议测试](tests/provider.ts)

## 存储、会话与日志

`IStorage` 提供异步的 `get`、`set`、`remove`，存储值限于可无损表示的 JSON。驱动可实现 `keys(prefix)`，按字面前缀枚举数据。`StoredSessions`（实现 `PagedSessionStore`）保存提示词快照、消息、剩余工具调用和待办。`Session` 快照直接描述持久化字段，待办互斥约束由 `SessionPending` 表达。追问、待审批和已派发但未提交结果的调用三者互斥。快照解码、运行时读写及状态查询遇到冲突会返回 409，保留原记录供宿主检查。宿主可以给设置、会话、日志分别传入驱动，也可用 `openHostStorage()` 选择配置和记录后端。[存储契约](src/kernel/storage/storage.ts) · [宿主选择逻辑](src/adapters/open-storage.ts)

会话历史按每页 32 条消息存放。运行时追加消息时，先写满页，再用一次写入同时提交页索引、尾页和运行状态。重启后从已提交的位置恢复。旧版单键会话可直接读取，下次保存时转为分页格式。`load()` 和 `getHistory()` 可读取完整历史。核实旧工具结果时也会读取完整历史，按原消息位置回填。[分页存储](src/session/history-pages.ts) · [恢复测试](tests/runtime-history.ts)

对于分页存储，`SessionManager` 追加消息或应用系统提示词时只更新尾页。清空历史和删除会话时，管理器在会话锁内核对最近的执行状态，再按页索引回收数据。旧页损坏时，宿主仍可对状态明确为空闲的会话提供清理操作。清空历史前须先处理尚待核实的工具操作。[会话管理回归](tests/session-directory-index.ts)

CLI 按最近轮次向前取页，并为模型输出预留空间。当前轮的用户输入和补充要求、工具调用及对应结果都参与上下文选取。一次执行跨很多页时可能需要一直回读到该轮开头。工具调用 ID 的去重索引也会随调用数增长。要复测会话读写量与完整回合的耗时，先执行 `npm run build`，再执行 `node scripts/bench-history.mjs`。[上下文实现](src/kernel/model/context.ts) · [长会话基准](scripts/bench-history.mjs)

| 驱动 | 数据放在哪里 | 典型用法 |
| --- | --- | --- |
| [MemoryStorage](src/kernel/storage/storage.ts) | 当前实例的内存 | CLI 临时会话、测试 |
| [WebStorage](src/adapters/browser/web-storage.ts) | 宿主传入的 `localStorage` 或 `sessionStorage` | 浏览器设置、偏好，生命周期跟随传入对象 |
| [IndexedDBStorage](src/adapters/browser/indexeddb.ts) | 浏览器 IndexedDB 数据库 | 浏览器持久化会话、消息和日志 |
| [SQLiteStorage](src/adapters/sqlite.ts) | 宿主提供的 SQLite 连接 | CLI 或桌面应用用数据库文件跨重启续聊 |

`SessionOwnership` 协调对同一会话的并发写入和审批领取。单进程可用 `MemoryOwnership`，同源页面可用相同命名空间的 `BrowserOwnership`。多个进程写同一个库时，宿主需要提供所有写入方共用的锁机制。[写入协调接口](src/interfaces/session.ts) · [驱动测试](tests/drivers.ts)

`EventBus` 发布运行、会话、工具和配置事件。结构化宿主优先 `subscribe` 消费 `AgentEvent`；简单 UI 可用 `subscribeStandard` 只看标准化字段。同步抛错和异步失败都隔离在各自的订阅者内。配置 `logger` 后，`Smith` 把它接为订阅者。诊断订阅跳过流式文本，只为最终回复和工具进度记录阶段名。`DiagnosticLogger` 依赖日志仓库的 `append` 接口。`StoredLogs` 通过 `IStorage` 写入，提供过滤、分页、导入导出和按页清理。恢复对话从会话仓库读取。[事件定义](src/interfaces/events.ts) · [日志实现](src/host/logging/logger.ts) · [日志测试](tests/logging.ts)

旧版诊断日志在读取和导出时也会隐藏这些阶段的正文。已有数据库文件和备份可能仍含升级前写入的片段。宿主可用 `StoredLogs.retainPages(n)` 清理保留范围外的日志页，并按自身策略处理旧备份。

## 工具如何暴露、校验与审批

内核为下列模块提供可选工具。宿主注册一组工具后，可以对组内每个工具分别授权。标记为 `discoverable` 时，模型先检索工具，再按需获取其参数定义。

| 模块与注册入口 | 模型能做什么 | 范围 |
| --- | --- | --- |
| 会话 · `registerHistoryTools(registry, reader)` | `search_history` 按字面检索，`read_message` 按稳定 ID 分段读正文 | 当前会话中用户和助手的文本，含已裁出模型上下文的消息 |
| 笔记 · `registerNoteTools(registry, notes)` | `save_note` 追加笔记，`list_notes` 翻页看标题，`read_note` 读取正文 | 当前会话，跨任务可读。保存支持逐次审批及按操作 ID 核实回执 |
| 工作区 · `registerFileTools(registry, files)` | `list_files` 按层列目录，`read_file` 分段读文本，`edit_file` 在指定版本上替换唯一匹配的原文，`write_file` 新建或替换全文 | 宿主绑定一个根目录并分别授权。CLI 与 Smith Web 默认对两种修改请求审批。列目录取决于驱动是否提供 `listDirectory`。 |
| 会话 · `registerSessionFileTools(registry, chats.workspaces, sessionId, resolveWorkspace, binding?)` | 文件工具使用会话的有效目录 | 项目目录优先，会话直接关联可扩展范围。新任务调用 `chats.workspaces.snapshot(sessionId)`，文件访问时复查权限。 |
| 项目 · `registerProjectFileTools(registry, projects, projectId, resolveWorkspace, binding?)` | 上述文件工具可选传 `mountId`，`list_mounts` 分页列出本任务可用的目录和权限 | 项目会话保存 `projectId`，宿主将获准根目录的 `workspaceId` 解析为 `WorkspaceFiles`。省略 `mountId` 时使用该项目的主目录。 |
| 进度 · `registerStatusTool(registry)` | `report_status` 把一句进度说明交给本次调用的进度回调 | 运行时发布 `tool_progress` 并携带真实链路和调用 ID |
| 日志 · `registerDiagnosticsTool(registry, logs)` | `read_diagnostics` 按级别分页，默认查错误 | 当前会话的时间、级别、已知阶段及工具结果码。原始日志由宿主管理 |
| 模型 · `registerModelCatalogTool(registry, providers)` | `list_models` 分页查看已配置的 Provider 和模型名称 | 宿主提供的目录。凭据解析和切换模型走宿主 API |
| 用户快捷提示词 · `registerPromptPresetTools(registry, prompts)` | `list_prompt_presets` 搜索名称与说明，`read_prompt_preset` 分段读取指定或默认预设 | 宿主显式授权的用户目录；系统预设另由宿主管理。返回的正文作为普通工具结果 |
| 计划 · `registerPlanTool(registry, plans)` | `plan` 读取步骤并按版本更新 | 当前会话中的本次执行 |

文件工具与宿主编辑器可以共享 `withWorkspaceEvents(files, workspaceId, events)` 返回的端口。底层驱动成功提交后，端口发布 `workspace_files_changed`，其中的 `workspaceId` 标识实际文件空间。浏览器宿主把这个 ID 通知到同站点的其他标签页，各页面按当前授权重新读文件列表或正文。新建、局部编辑和整文替换都走同一个 `writeText` 提交点。[文件端口](src/workspace/files.ts) · [宿主示例](docs/创建与运行Agent.md#给-agent-一个工作区)

CLI 默认装配了会话、笔记、进度、用户快捷提示词和计划。用户快捷提示词使用当前用户跨会话共享的目录，子 Agent 只有获得相应工具授权后才能读取。其他宿主可把笔记接到自己的 `IStorage`，把同一 `SessionNotes` 实例加入 `SessionManager` 的资源列表，删除会话时一起清理。[宿主接入示例](docs/创建与运行Agent.md#给-agent-开放会话历史与笔记)

工具目录按「功能分类 → 工具」组织，每个工具只有一个 `category`。例如 `file` 收录工作区读写，`history` 收录历史检索，`note` 收录会话笔记。宿主可以声明新的单层分类，旧注册默认归 `other`。`source.kind` 独立记录实现来源，包括 Smith 内置 `builtin`、宿主本地 `local` 和保留命名空间及原始工具名的 `mcp`。同一类可以包含多种来源。MCP 分类由宿主在安装时指定。[工具注册表](src/kernel/tools/registry.ts) · [MCP 注册](src/adapters/mcp/client.ts)

宿主用 `registry.list("file")` 查已安装的文件工具，用 `agent.listTools("file")` 查当前实例可发现的文件工具。模型用 `search_tools({ category: "file" })` 获取已授权的目录简卡，继续翻页时沿用分类和搜索词，选中具体工具后再展开参数。`createToolGrants` 能把类别规则和按名称的例外组合成实例或角色的授权；类别规则只覆盖创建授权时的注册实例。子 Agent 的实际可用范围仍取角色、父 Agent 与本次委派的交集。[按分类授权示例](docs/创建与运行Agent.md#按工具分类给角色授权)

- **默认能力**　支持工具调用的模型可以看到 `search_tools`、`expand_tool`，以及默认开启的 `ask_user`。业务工具先注册到宿主的 `ToolRegistry`，再由 `smith.open({ grants, … })` 授予当前实例。模型要读取设置、日志或其他数据时，同样需要宿主提供并授权相应工具。[内建工具定义](src/kernel/tools/builtins.ts) · [运行时派发](src/kernel/runtime/tool-builtins.ts) · [工具注册表](src/kernel/tools/registry.ts)
- **渐进披露**　`resident` 工具直接出现在模型请求中。`discoverable` 工具可先检索名称和说明，再展开本次执行需要的完整参数定义。`internal` 工具供已授权的工具在内部调用。`allow / ask / deny` 控制执行权限，`allowNetwork`、`allowDelete` 可进一步禁止声明了相应能力的工具。工具实际可访问的资源由宿主控制。[授权与可见性](src/kernel/tools/registry.ts)
- **输入和输出**　本地工具用 Zod 定义参数，同时生成给模型的 JSON Schema。派发时先解析参数，普通工具可再用 `preHook` 校验当前业务条件。工具异步返回 `Promise<Result<T>>`，外层字段统一为 `ok / code / data / msg / notifyType`。成功时 `code = 0`，失败时 `data = null`。边界会校验返回形状，格式错误会成为该 `callId` 的失败结果。[Result 类型](src/kernel/result.ts) · [工具返回规范化](src/kernel/tools/results.ts)
- **需要确认的写操作**　用 `registerGuarded` 注册，配上 `ask` 权限。`prepare` 只读地产生预览和版本标记，批准时复核授权，工具提交时须原子校验版本。目标变化后重新生成预览和 `approvalId`。若派发后发生中断，可通过 `operations.check(operationId)` 核实结果。结果不明时由宿主决定是否显式重试。[审批与恢复](tests/approval.ts) · [中断与重试](tests/interaction.ts)

## 对象与 ID 对照

| 字段 | 标识什么 | 什么时候用 |
| --- | --- | --- |
| `sessionId` | 一段可多轮续聊的会话 | 加载历史、查找当前待办 |
| `projectId` | 多个对话共享的一组根目录与访问规则 | 项目会话关联同一份项目配置，仍各自保存历史和笔记 |
| `mountId` / `workspaceId` | 一个目录在项目中的挂载标识 / 宿主给底层文件空间分配的标识 | 文件工具接受前者，宿主用后者找到 IndexedDB 空间、目录句柄或桌面文件驱动 |
| `agentId` | 事件来源的 Agent，单 Agent 默认取 `sessionId`，子 Agent 取角色名 | 识别发言或执行的角色，同一角色可以有多个实例 |
| `taskId` / `executionId` | 会话内的一次任务，进入工具上下文后以 `executionId` 传递同一个值 | 补充输入、问答恢复、关联 Plan 步骤 |
| `InputRoute` / `routeKey` | `{ providerId, modelName, routeKey? }`，标识会话绑定的模型路由 | 排队输入、切模型核对；`routeKey` 区分同模型不同端点 |
| `traceId` / `subTraceId` | 根链路 / 子 Agent 链路 | 把一次执行的事件和日志串起来，区分并行子实例 |
| `messageIds` / `StoredMessage.id` | 正式历史中每条消息的稳定 ID | 查询消息、编辑历史 |
| `ToolCall.id` / `callId` | 模型发起的一次工具调用 | 把调用和返回值配对，也用于恢复 `ask_user` |
| `questionId` / `optionIds` | 一组提问中的题目及所选选项 | 提交单选、多选与自填答案 |
| `approvalId` / `operationId` | 一次预览的审批凭据 / 一次实际派发 | 前者用于批准或拒绝，后者用于中断后核实副作用 |
| `InputQueueEntry.id` / `consumedInputIds` | 输入队列输入及消费记录 | 恢复后识别已经处理的输入 |
| `LogEntry.id` | 单条诊断日志 | 日志导入去重。标准事件通过链路与调用字段关联 |

[会话结构](src/session/store.ts) · [消息管理](src/session/manager.ts) · [输入队列](src/session/input-queue.ts) · [事件与链路](src/kernel/events.ts)

## 可选模块与开发依据

| 模块 | 何时接入 |
| --- | --- |
| [配置、提示词、Provider 管理](src/host/config/index.ts) | 宿主需要设置管理、提示词模板、服务连接测试或模型切换时。Provider 保存凭据引用，实际密钥由宿主解析 |
| [Plan 工具](src/session/tools/plan.ts) | 任务需要显式保存步骤时注册，以会话和执行 ID 关联计划。将同一个 `PlanStore` 传入 `SessionManager` 的资源列表即可随会话清理计划 |
| [Worker 宿主](src/host/worker.ts) | 需要在独立 Worker 中执行时，通过 MessagePort 驱动运行时。构建后可运行 `node dist/examples/smith-worker.js` |
| [MCP 工具接入](src/adapters/mcp/client.ts) · [服务示例](examples/mcp-stdio.ts) | 可接入已连接的 MCP 客户端，也可把宿主授权的能力开放为服务。构建后，stdio 示例的启动命令为 `node`，参数为 `dist/examples/mcp-stdio.js` 的绝对路径 |
| [多 Agent 编排](src/host/orchestration/orchestrator.ts) | 单 Agent 需要委派任务时接入。编排器用同一个 `Smith.open` 创建子运行时，共享基础设施，分配独立会话和子链路。角色、父级授权和请求共同限定工具范围，并发数和深度由宿主控制。子 Agent 默认关闭追问和再委派 |

架构的原始出发点见 [01 原始架构开发文档](01-原始架构开发文档.md)，讨论背景保存在 [02 豆包原始对话 · 70 问](docs/references/02-豆包原始对话-提问70.md)。核对已确认的产品行为时看 [单 Agent 开发设计](docs/单Agent开发设计.md)，查类型签名时看 [TypeScript 接口约定](docs/单Agent-TypeScript接口约定.md)。
