# 创建与运行 Agent

把 Smith 接入应用时，先用 `new Smith({ currentModel, ... })` 配置宿主共用的模型、会话仓库和工具注册表，再用 `smith.open({ sessionId, systemPrompt, ... })` 创建一个 Agent。**`open()` 同步返回 `AgentRuntime`；调用 `await agent.run(用户输入)` 才开始执行任务。**

## 跑通第一轮对话

下面的 TypeScript 示例使用本地适配器回显输入，可以离线运行。在 Smith 仓库根目录执行 `npm ci` 和 `npm run build`，将示例保存为根目录下的 `hello.mts`，再执行 `node --experimental-strip-types hello.mts`。项目的开发环境使用 Node.js 22.16 或更高版本。

```ts
import { Smith, success, type ModelBinding } from "smith-agent-harness"

const binding: ModelBinding = {
  model: { providerId: "local", modelId: "echo" },
  capabilities: { tools: false, vision: false },
  budget: {
    window: 16000,
    reserve: 1024,
    count: request => new TextEncoder().encode(JSON.stringify(request)).length,
  },
  adapter: {
    async generate(request) {
      const input = request.messages.at(-1)
      const text = input?.role === "user" ? input.content : ""
      return success({ role: "assistant", content: `收到「${text}」` })
    },
  },
}

const smith = new Smith({ currentModel: () => binding })
const agent = smith.open({
  sessionId: "chat-001",
  systemPrompt: "你是 Smith，用中文回答。",
})

const result = await agent.run("你好")
if (!result.ok) throw new Error(result.msg)
if (result.data.status === "done") console.log(result.data.text)
```

运行后会输出 `收到「你好」`。接入真实模型时，将 `binding` 换成宿主配置的模型绑定即可。示例按序列化字节数估算上下文大小，接入模型时可提供对应的 token 计数器。[CLI 的模型绑定示例](../examples/smith.ts) · [接入大模型](../README.md#接入大模型)

## 宿主配置 · `new Smith(options)`

通常一个应用创建一个 `Smith`，再用它打开多个会话。只有 `currentModel` 必填。

| 参数 | 用途和默认行为 |
| --- | --- |
| **`currentModel`** | 提供默认的 `ModelBinding`。`model` 指定 `providerId`、`modelId` 和可选采样参数，`adapter`、`capabilities.tools`、`budget` 指定调用实现、工具支持情况和上下文预算。 |
| `sessionModels` | 可选。通过 `directory` 读取每段聊天保存的模型选择，通过 `resolve` 把该选择变成可调用的模型绑定。 |
| `sessions` | 会话仓库，默认是 `MemorySessions`。要跨重启续聊，把 IndexedDB 或 SQLite 驱动交给 `StoredSessions`，再将这个仓库传给 Smith。 |
| `registry` | 工具注册表。省略时 Smith 创建一个，可通过 `smith.registry` 注册工具。每个 Agent 的使用权限由下面的 `grants` 指定。 |
| `events` | 共享事件总线。省略时 Smith 创建一个，CLI 和 Web UI 都可以通过 `smith.events` 订阅。 |
| `logger`、`onLogFailure` | 可选的日志器和日志写入失败回调。提供 `logger` 后，Smith 会将它接到事件总线上。 |

当前 CLI 用内存保存聊天历史，用 SQLite 保存提示词预设。开发自己的宿主时，可以分别选择这两类数据的存储方式。[宿主装配与存储注入示例](../ARCHITECTURE.md#宿主如何组装-smith) · [模型绑定接口](../src/model/adapter.ts)

## Agent 配置 · `smith.open(options)`

| 参数 | 用途和默认行为 |
| --- | --- |
| **`sessionId`**（必填） | 指定这段对话。重新打开相同的会话仓库和 ID，可继续已有对话。独立对话应使用不同的 ID。 |
| **`systemPrompt`**（必填） | 初始化新会话的系统提示词。已有会话继续使用仓库里保存的提示词。 |
| `requireExisting` | 打开已由宿主创建的会话。快照已删除时运行返回 404。使用 `SessionManager` 作为模型目录会默认开启，自定义目录可以显式指定。 |
| `expectedModel` | 发送时传入界面显示的 `providerId` 和 `modelId`。若还需核对服务地址，可提供与模型绑定一致的 `routeKey`，例如由端点和协议组成的公开标识。该约束可随会话和排队输入持久化，请勿包含凭据。首轮不匹配时返回 409，宿主可保留未交付的草稿。 |
| `grants` | 按工具名授权，默认是空表。例如 `new Map([["text_stats", "resident"]] as const)` 会向这个 Agent 开放已注册的 `text_stats`。工具可设置为常驻、按需发现或仅内部调用。 |
| `allowNetwork`、`allowDelete` | 设为 `false` 时，拒绝声明了对应网络或删除能力的工具。宿主注册工具时应标明这些能力。 |
| `maxModelRequests` | 一次任务最多请求模型多少次，默认 `16`。可以为子 Agent 设置更小的上限。 |
| `currentModel`、`buildContext` | 可为本实例单独选择模型绑定，或定制每次发给模型的上下文。省略时使用宿主的模型绑定和默认上下文构建器。 |
| `contextSections` | 按需补充任务指导、记忆、计划或工作区资料。可传数组，也可传按会话和本轮任务读取资料的函数。 |
| `captureToolScope` | 在新任务第一次请求模型前捕获授权，恢复时沿用。会话文件工具使用 `() => chats.workspaces.snapshot(sessionId)`。 |
| `abortSignal`、`allowAskUser` | 宿主可通过 `AbortSignal` 取消执行。`allowAskUser` 默认开启，设为 `false` 后关闭内建的 `ask_user`。 |
| `agentId`、`traceId`、`subTraceId` | 分别标识 Agent、根链路和子链路，用于关联事件与日志。普通单 Agent 可以省略。 |
| `delegation` | 注入委派能力。当 `roles` 含有可用角色且提供 `spawn` 时，本实例开放内建的 `spawn_agent`。 |

## Plan 与 Build

默认模式为 `execute`（Web 显示 Build）。使用同一会话的不同控制器即可切换模式。规划阶段先让模型在最终回复中列出方案，供后续任务从对话历史读取。内置 `plan` 工具记录的是单次任务的进度。

```ts
const session = { sessionId: "chat-001", systemPrompt: "协助整理项目", grants }
const plan = smith.open({ ...session, mode: "plan" })
const result = await plan.run("分析项目结构，给出改动方案")
if (result.ok && result.data.status === "done") console.log(result.data.text)
// 用户审阅后再使用 build.run(...)，切换模式本身不执行任务。
const build = smith.open({ ...session, mode: "execute" })
```

- Plan 限制 Agent 的工具调用，保留内置查询、追问和计划记录，关闭委派。手动编辑文件和宿主操作不受此限制。Build 沿用已有授权与审批规则。
- 自定义工具默认不开放给 Plan。宿主核实只读后可在注册选项中传 `{ readOnly: true }`，MCP 使用 `readOnlyFor(remoteName)`。声明属于宿主信任边界，内核无法检查实现内部的副作用。删除能力始终禁用。自定义 `ScopedTools` 未实现 `forPlan()` 时，规划模式不使用注册工具。
- 未完成任务和排队消息绑定提交模式。恢复、审批和消费时模式不符将返回 409，原记录保留。旧记录及省略模式的状态按执行模式处理。自定义队列需实现 `appendPlan` 才能保存规划输入。

## 查看发给模型的上下文占用

```ts
const agent = smith.open({
  sessionId: "chat-001",
  systemPrompt: "你是中文写作助手。",
  contextSections: [
    { kind: "instructions", content: "核对引用时，先读取作者指定的文件。" },
    { kind: "workspace", content: "当前工作区保存 UTF-8 文本，路径相对于项目根目录。" },
  ],
})

const preview = await agent.context.previewUsage("请核对刚才那篇文章的引用")
if (preview.ok) {
  const { used, window, unit, usedPercent, reserved, remaining, breakdown } = preview.data
  console.log({ used, window, unit, usedPercent, reserved, remaining, breakdown })
}

await agent.run("请核对刚才那篇文章的引用")
const last = await agent.context.getUsage()
if (last.ok && last.data) console.log(last.data.modelId, last.data.usage)
```

草稿预估适用于空闲会话和内置构建器。它从当前模型绑定、可见工具及会话历史重新选取材料，只在内存中计算。带外部摘要等副作用的自定义构建器可在实际运行后读取快照。动态材料函数会收到 `{ sessionId, taskId, mode, signal }`，请让预览分支只读取本地材料，并响应取消。

每次实际模型请求的 `context_ready` 事件提供同一份统计。宿主重新打开会话时，可用 `getSessionContextUsage(smith.sessions, sessionId)` 或 `agent.context.getUsage()` 读取最近快照。空会话或升级前从未记录用量的会话返回 `success(null)`。快照按会话保存；清空对话会清除它。回复预留与已用量分别计算，各分项百分比的分母均为该次请求的配置窗口。

## 给 Agent 开放会话历史与记忆

在内核创建时传入 `memory.store` 即可装配会话记忆。省略 `memory` 时不注册相关工具，也不读取会话记忆。模型绑定沿用上文的 `binding`，调用工具需要支持工具的模型。

```ts
import { Smith, MemoryStorage, StoredMemory, SessionHistoryReader,
  registerHistoryTools, standardToolGrants } from "smith-agent-harness"

const memory = new StoredMemory(new MemoryStorage())
const app = new Smith({ currentModel: () => binding, memory: { store: memory } })
const registered = registerHistoryTools(app.registry, new SessionHistoryReader(app.sessions))
if (!registered.ok) throw new Error(registered.msg)
const agent = app.open({ sessionId: "chat-001", systemPrompt: "你是 Smith。", grants: standardToolGrants() })
```

`save_memory({ key, value })` 保存或更新一个键，`delete_memory({ key })` 遗忘一条。默认都需审批。键区分大小写，键和值去掉首尾空白后最多分别为 80 和 512 个 UTF-16 代码单元。`search_memory({ query, cursor, limit })` 对键和值做不区分大小写的子串匹配，省略 query 时按最近变更排序。每页默认 8 条，最多 16 条。

允许模型直接检索时，内核从会话、项目和用户的授权范围内按相关性最多取 3 条，作为可裁剪的参考资料。切到其他模型时，这些资料也会随请求发给新提供方。将检索改为询问、禁用或仅内部使用会关闭自动召回。Plan 只允许检索。清空历史保留记忆，删除记忆不会抹去历史消息中的原文。

持久化宿主可使用 `new StoredMemory(storage, owner, events)`，把同一实例加入 `SessionManager` 的资源列表，以便删除会话时清理。多窗口使用共享锁。存储保留最近 64 次变更的操作标识和摘要，无法核实的旧操作返回 unknown。宿主可订阅 `memory_changed`，事件只携带范围标识和动作。

## 自定义工具

工具作者用 `defineTool` 写名称、输入、可选的结果约束和业务逻辑。宿主集中安装，再按会话授权。下面的示例让模型直接查询，收藏时先取得用户批准。示例用一个内存集合演示条件提交。

```ts
import { z } from "zod"
import { createToolGrants, defineTool, failure, STALE_APPROVAL, success, type Smith } from "smith-agent-harness"

export function installVocabulary(smith: Smith, words: Set<string>) {
  const inputSchema = z.object({ word: z.string().trim().min(1) })

  const lookup = defineTool({
    name: "lookup_word", title: "查询单词", description: "查询单词是否已收藏",
    readOnly: true, inputSchema, outputSchema: z.object({ saved: z.boolean() }),
    execute({ word }) {
      return success({ saved: words.has(word) })
    }
  })

  const save = defineTool({
    name: "save_word", title: "收藏单词", description: "将新单词加入单词本",
    inputSchema,
    prepare({ word }) {
      if (words.has(word)) return failure("已收藏")
      return success({ preview: "收藏单词「" + word + "」", preconditionToken: "absent" })
    },
    executeApproved({ word }, token, ctx) {
      ctx.signal.throwIfAborted()
      if (token !== "absent" || words.has(word)) return failure("单词状态已变化", STALE_APPROVAL)
      words.add(word)
      return success({ saved: true })
    }
  })

  const installed = smith.registry.registerGroup({ category: "vocabulary", tools: [lookup, save] })
  if (!installed.ok) throw new Error(installed.msg)
  const grants = createToolGrants(smith.registry, {
    categories: { vocabulary: { visibility: "resident", permission: "ask" } },
    tools: { [lookup.name]: "resident" }
  })
  const agent = smith.open({
    sessionId: "study", systemPrompt: "协助用户学习单词", grants,
    allowAskUser: false, allowToolDiscovery: false
  })
  return { agent, uninstall: installed.data.dispose }
}
```

- **注册与卸载**　单个工具用 `smith.registry.register(lookup)`。组内有重名、分类冲突或无效定义，整组都不会安装。`uninstall()` 只移除这次安装的工具。组可供多个会话共享，关闭单个对话无需卸载。重新安装后要重建分类授权，按工具名指定的规则仍按名称匹配。
- **权限**　工具默认没有授权。`resident` 这个简写包含直接执行许可。希望用户每次确认时须显式设置 `permission: "ask"`。普通工具也可以使用 `ask` 确认参数。涉及目标状态的写入用 `prepare` 和 `executeApproved`，即使授权为 `allow` 也要核对目标。数据库实现应在同一事务或条件写入中核对版本并提交。
- **交互**　`agent.run(...)` 返回 `waiting_approval` 时，展示 `pending.preview`，用户决定后调用 `agent.approvals.approve(pending.approvalId)` 或 `deny(...)`。继续检查返回状态，目标变更可能产生新审批。未接入主动提问的宿主可关掉 `allowAskUser`。关闭 `allowToolDiscovery` 会关闭检索和展开入口，需要直接提供给模型的工具请设为 `resident`。
- **执行与结果**　`ctx` 包含 `signal`、`reportProgress`、`invoke`、`operationId`、`sessionId`、`taskId` 和 `toolScope`。预览只能取得取消信号和任务范围。`tool_call` 表示模型提出调用，`tool_start` 表示开始执行，`tool_progress` 和 `tool_result` 通过 `callId` 关联。`outputSchema` 校验成功结果的 `data`，不会回滚已经发生的外部写入。写入工具应按 `operationId` 做幂等处理。
- **输入**　使用可重复的同步 Zod 校验和转换，审批参数要能无损保存为 JSON。内核按校验后的值生成预览和判断等价调用。用户拒绝后，同一任务内仅空格、字段顺序或默认值不同且解析结果相同的调用不会再次弹窗。`readOnly` 是宿主对规划模式可用性的声明，工具自身仍应遵守实际资源权限。

## 按工具分类给角色授权

先把工具注册到宿主目录，再给角色配置规则。下面的编辑角色可以检索会话历史，读取文件可以直接执行，文件写入需要审批。

```ts
import { createToolGrants, type AgentRole } from "smith-agent-harness"

const editorRole: AgentRole = {
  systemPrompt: "你是项目编辑。根据用户要求修改工作区文稿。",
  maxModelRequests: 8,
  grants: createToolGrants(smith.registry, {
    categories: { file: { visibility: "discoverable", permission: "ask" }, history: "discoverable" },
    tools: { read_file: "discoverable" },
  }),
}
```

这份 `grants` 可以传给 `smith.open`，也可以随角色传给 `Orchestrator`。分类规则绑定当时已安装的工具实例；新安装的工具或同名替换的实现需要宿主重新构造授权。`tools` 中显式指定的名称优先，沿用逐工具授权的原有语义。子角色还受父 Agent 的权限约束。`ask_user` 和 `spawn_agent` 继续由 `allowAskUser` 与 `delegation` 控制。

`smith.registry.list("file")` 给出宿主的文件工具，`agent.listTools("file")` 给出当前实例可见的文件工具。两者的每张卡片都包含功能分类和实现来源。宿主可复用 `smithToolCategories` 的内置分类标识，也可以使用自定义标识。

## 给 Agent 一个工作区

只需使用一个目录时，宿主将工具注册表绑定到一个工作区，再按 Agent 授予读写权限。下面的例子沿用已创建的 `smith`，让 Web 宿主把虚拟文件保存在 IndexedDB。

```ts
import { IndexedDBStorage, StorageWorkspaceFiles, registerFileTools, withWorkspaceEvents, type Grant } from "smith-agent-harness"

const opened = await IndexedDBStorage.open({ name: "smith-web" })
if (!opened.ok) throw new Error(opened.msg)
const workspaceId = "project-42"
const driver = new StorageWorkspaceFiles(opened.data, workspaceId)
const files = withWorkspaceEvents(driver, workspaceId, smith.events)
const installed = registerFileTools(smith.registry, files)
if (!installed.ok) throw new Error(installed.msg)
const grants = new Map<string, Grant>([
  ["list_files", "discoverable"],
  ["read_file", "discoverable"],
  ["write_file", { visibility: "discoverable", permission: "ask" }],
  ["edit_file", { visibility: "discoverable", permission: "ask" }]
])
const editor = smith.open({ sessionId: "chat-001", systemPrompt: "你是项目助手。", grants })
```

需要刷新后继续审批的宿主，可在注册文件工具时传入 `{ approvalScope }`，记忆使用 `memory.approvalScope`。标识须绑定实际数据库及工作区，更换目标时随之更改。内核还会核对工具修订、会话、执行、内容和文件版本。省略时，重建注册表后将重新预览。

文件编辑器也应通过上例中的 `files.writeText` 保存。每次成功写入后，订阅 `smith.events.subscribe(...)` 的宿主可按 `event.type === "workspace_files_changed" && event.workspaceId === workspaceId` 刷新当前目录。事件只提示重新读取，文件内容和文件名留在工作区。在项目中，这里的 ID 取挂载记录的 `workspaceId`，模型选择目录时传挂载记录的 `id` 作为 `mountId`。

| 宿主 | 注入给 `registerFileTools` 的实现 |
| --- | --- |
| CLI / Node | 从 `smith-agent-harness/workspace/node` 导入 `NodeWorkspaceFiles`，传入 `new NodeWorkspaceFiles(projectRoot)`。CLI 中对应 `npm run smith -- --workspace .` |
| Web 虚拟工作区 | `new StorageWorkspaceFiles(storage, workspaceId)`。每个完整路径对应一条独立记录，例如 `docs` 与 `docs/guide.md` 可以同时存在。浏览器跨标签页写入使用 Web Locks，其他多进程宿主可通过第三个参数提供共享锁 |
| Web 本地文件夹 | 在用户点击时调用 `showDirectoryPicker({ mode: "readwrite" })`，把返回的目录句柄传入 `new BrowserDirectoryWorkspaceFiles(handle, workspaceId)`。宿主用原生 IndexedDB 单独保存句柄，恢复访问时检查浏览器授权。文件正文直接在授权目录内读写。|
| Tauri 桌面目录 | 从 `smith-agent-harness` 导入 `TauriWorkspaceFiles`，从 `@tauri-apps/plugin-fs` 导入 `* as fs`，传入 `new TauriWorkspaceFiles(selectedDirectory, fs)`。应用为已选目录配置插件作用域以及打开、读取、写入、查询状态、重命名和清理临时文件的权限。[Tauri 文件插件](https://v2.tauri.app/reference/javascript/fs/) |

Tauri 的 capability 需要 `fs:allow-open`、`fs:allow-read`、`fs:allow-write`、`fs:allow-lstat`、`fs:allow-fstat`、`fs:allow-exists`、`fs:allow-rename`、`fs:allow-remove` 和 `core:resources:allow-close`。路径作用域包括授权根本身及其允许访问的文件。在启用 `requireLiteralLeadingDot` 的平台上，还需显式允许授权目录中的 `.smith-workspace.lock` 和 `.smith-workspace-*.tmp`，用于协调写入、暂存与清理。[Tauri 文件系统作用域](https://v2.tauri.app/plugin/file-system/)

文件工具接受以 `/` 分隔的相对路径和不超过 1 MiB 的 UTF-8 文本。`read_file({ path, offset?, length?, revision? })` 返回文本片段、版本和 `nextOffset`。翻页时原样传回版本和偏移量，偏移量按 UTF-16 码元计数。`write_file({ path, text, expectedRevision? })` 会替换整份文本。编辑已有内容时，传刚读到的 `revision`；仅新建时传 `null`。省略时，审批绑定到预览那一刻的版本。如果指定的版本已过期，工具返回 `409` 供模型重新读取。[工具定义](../src/tools/workspace.ts)

只改一处文字时，先用 `read_file` 获取原文和版本，再调用 `edit_file({ path, expectedRevision, oldText, newText })`。例如将一条任务标为完成，可以传 `oldText: "- [ ] 核对引用"` 和 `newText: "- [x] 核对引用"`。原文须逐字匹配一次，包括空格和换行。找不到原文或存在多处匹配时返回 `422`，可以补上相邻文字缩小范围。传空字符串作为 `newText` 会删除匹配的片段。版本过期返回 `409`，成功写入返回新的 `revision`。项目中的文件还可传 `mountId`。

本机适配器在已有父目录内创建文件，会拒绝遍历、符号链接以及 `.git`、`.env` 等受保护路径。CLI 和 Tauri 用同目录写锁协调 Smith 写入，并在发布前复核目标。对于同时使用其他编辑器的项目，复核与操作系统替换之间仍有一个竞争窗口。Tauri 对硬链接的检测取决于原生插件提供的元数据，Windows 插件没有硬链接计数。应把本机适配器绑定到用户信任的项目，并在 Tauri 原生端限制目录权限。[本机路径策略](../src/workspace/native-policy.ts) · [Tauri 文件元数据](https://v2.tauri.app/reference/javascript/fs/#fileinfo)

`WorkspaceFiles.listDirectory` 是可选能力。具备它的驱动注册 `list_files({ directory?, cursor?, limit? })`，可用根目录的空路径或子目录的相对路径来分页浏览直接子项。它返回路径、类型和续页游标。Tauri 宿主还需提供 `readDir` 并授予 `fs:allow-read-dir` 才能使用目录浏览。

独立会话默认可以纯聊天。宿主需要给会话加目录时，调用 `chats.workspaces.attach(sessionId, { workspaceId, label, mode })`。同一工作区可供多个会话使用。删除会话后，工作区清单和底层文件继续保留。

浏览器目录驱动提交前复查内容版本和目标句柄；外部编辑器与最终提交之间仍可能存在竞争。浏览器创建文件时可能先建立空条目，中断或失败时可留下空文件。如果 CLI 或 Tauri 的写入进程被强制终止，可能留下 `.smith-workspace.lock` 或同目录的 `.smith-workspace-*.tmp`。Tauri 在新建文件发布前还会短暂独占目标名，中断时可能留下空文件。确认相关写入进程都已退出后，先核对目标正文，再清理遗留文件、重试。

## 让多个对话共用一个项目

举个写作的例子。项目的主目录保存文稿，附加的资料目录只允许读取。两个项目对话都能看到同一份文稿，各自保留独立的消息、记忆和待审批操作。下面的函数接受宿主的模型绑定，在内存中组装完整的项目会话。

```ts
import { SessionManager, EventBus, MemoryOwnership, MemoryStorage, ProjectManager,
  Smith, StorageWorkspaceFiles, StoredSessions, createToolGrants, registerSessionFileTools,
  type ModelBinding, type Result } from "smith-agent-harness"

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.msg)
  return result.data
}

export async function openWritingProject(currentModel: () => ModelBinding) {
  const store = new MemoryStorage()
  const owner = new MemoryOwnership()
  const events = new EventBus()
  const projects = new ProjectManager(store, owner, events)
  const sessions = new StoredSessions(store, events, owner)
  const chats = new SessionManager(store, sessions, undefined, [], events, projects)
  const project = value(await projects.create("写作", { workspaceId: "drafts", label: "文稿" }))
  value(await projects.attach(project.id, { workspaceId: "references", label: "资料", mode: "read-only" }))

  async function newChat(title: string) {
    const systemPrompt = "你是写作助手。可以查阅资料，并在主目录保存文稿。"
    const chat = value(await chats.create({ projectId: project.id, title, systemPrompt }))
    const smith = new Smith({ currentModel, sessions, events })
    const resolveWorkspace = (workspaceId: string) => new StorageWorkspaceFiles(store, workspaceId, owner)
    value(registerSessionFileTools(smith.registry, chats.workspaces, chat.id, resolveWorkspace))
    const grants = createToolGrants(smith.registry, {
      categories: { file: "discoverable" },
      tools: {
        write_file: { visibility: "discoverable", permission: "ask" },
        edit_file: { visibility: "discoverable", permission: "ask" },
      },
    })
    return smith.open({ sessionId: chat.id, systemPrompt, requireExisting: true, grants,
      captureToolScope: () => chats.workspaces.snapshot(chat.id) })
  }
  return { project, projects, newChat }
}
```

用 `const writing = await openWritingProject(() => binding)` 创建项目，再用 `await writing.newChat("拟提纲")` 和 `await writing.newChat("核对引用")` 打开两个 Agent。支持工具调用的模型可用 `list_mounts({})` 获取 `primaryMountId` 和 `items`。读主目录的文件传 `{ path: "提纲.md" }`，读资料目录则传 `{ mountId: 资料目录的ID, path: "提纲.md" }`。两个文件可同名。根目录改名后，原有 ID 和审批仍指向同一个位置。

| 项目操作 | 已经开始的任务会怎样 |
| --- | --- |
| 添加目录，或将只读目录开放为可写 | 新授权从下一个任务起可用；本任务中等待用户回答或批准的调用沿用原范围。 |
| 设为只读或移除附加目录 | 下一次文件访问会重新校验。此前预览过的写入也要通过当前权限才能提交。移除后重新添加会得到新的 `mountId`。 |
| 归档项目 | 关闭项目的目录访问和新项目会话的创建。历史、项目元数据与文件保留。 |

`projects.list()` 返回使用中的项目，`projects.list(true)` 同时返回归档项目。Smith Web 将归档项目的聊天设为只读历史。自定义宿主可据此组织界面，或通过 `projects.get(projectId)` 单独恢复项目元数据。

目录权限按挂载入口生效。若要让一组本地资料在整个项目中只读，宿主应选用与可写目录互不包含的目录树。同一文件经另一个入口访问时，会采用那个入口的权限。

跨刷新使用时，宿主将项目、会话元数据及执行状态保存到持久化驱动，并让各标签页共用同一锁命名空间。重开项目对话时按保存的 `projectId` 组装注册表和文件驱动。若要恢复原审批，向 `registerProjectFileTools` 的第五个参数传入稳定的 `{ approvalScope }`，用它标识实际数据库和项目。内核还会核对具体根目录、底层工作区、路径、版本和写入内容。[项目元数据与授权](../src/workspace/projects.ts) · [文件工具及审批验证](../tests/project-file-tools.test.ts)

## 收到结果后怎样继续

`run()` 返回 `Promise<Result<Outcome>>`。先检查 `result.ok`，失败原因在 `result.msg`。成功时，再按 `result.data.status` 处理。

| 状态 | 宿主下一步 |
| --- | --- |
| `done` | 显示 `result.data.text`。要继续对话，可在同一实例上再次调用 `run("下一条消息")`。 |
| `truncated` | 显示已保存的部分正文和「达到输出上限」。用户可以复制正文，或在同一会话发送续写请求。 |
| `waiting_user_reply` | 展示 `pending.questions`，收集答案后调用 `agent.resume(pending.callId, answers)`。 |
| `waiting_approval` | 展示 `pending.preview`，按用户选择调用 `agent.approvals.approve(pending.approvalId)` 或 `agent.approvals.deny(pending.approvalId)`。 |

表中的 `pending` 是相应分支的 `result.data.pending`。恢复执行后，继续按同样的状态处理下一次结果。[运行时接口](../src/runtime/agent.ts)

刷新页面或重新打开应用时，先用 `chats.getHistory(sessionId)` 还原消息，再用 `getSessionStatus(smith.sessions, sessionId)` 读取当前检查点。这两次读取各自返回读取时的状态。若状态为 `waiting_user_reply` 或 `waiting_approval`，用返回的 ID 接着处理。`unfinished` 表示上次保存时执行尚未结束，另一个标签页可能仍在处理。`idle` 表示当前没有活跃任务，会话不存在时返回 `success(null)`。[状态接口](../src/session/status.ts)

进程重启后，若状态为 `unfinished` 且含有 `taskId`，宿主可在运行队列前调用 `agent.resumeTask(taskId)`。它在共享会话锁内接续原计划、轮数和工具范围。过期任务返回 409。同一任务若已转为等待回答或审批，入口返回原待办。若派发的工具缺少已完成回执，恢复会保留检查点；宿主可稍后再次恢复，或显式停止并核实该操作。

若 `unresolvedOperations` 中有中断的工具写入，可用 `agent.operations.check(operationId)` 核实结果。只有返回 `not_completed` 时才向用户展示重新执行按钮。用户确认后调用 `agent.operations.retry(operationId, { requireNotCompleted: true })`，内核会在持有会话锁时再核实一次，避免用户确认期间写入已经完成而被执行两次。

## 获取提供方的模型清单

应用可以在创建会话前读取提供方目录。下例的 `baseUrl` 和 `getApiKey` 由宿主提供，内置预设 `OPENAI_COMPATIBLE_PRESETS` 可用于填充名称和根地址。一次查询返回模型 ID 和服务提供的可选显示名称。

```ts
import { createOpenAIAdapter } from "smith-agent-harness"

async function loadModels(baseUrl: string, getApiKey: () => string, signal: AbortSignal) {
  const catalog = createOpenAIAdapter({ baseUrl, getApiKey, timeoutMs: 15_000 })
  return catalog.listModels(signal)
}
```

宿主用返回的 `id` 做选择值，用 `displayName ?? id` 展示，将选中项以 `{ id }` 写入 `ProviderConfig.models`。如果某个私有部署的别名未列出，宿主也可以接收手动填写的 ID。模型是否支持工具调用、上下文预算等能力由宿主在 `ModelBinding` 里声明。[模型接口](../src/model/adapter.ts) · [提供方管理](../src/config/providers.ts)

模型的 `id` 用于调用，`name` 是用户别名，空值回退到 ID。模型 `protocol` 缺省时继承连接协议。`capabilities.tools` 默认开启，`capabilities.vision` 默认关闭，也可以通过 `inputModalities` 声明图片输入。`run`、`send`、`inputQueue.add` 和 `context.previewUsage` 接受原来的字符串或 `{ text, images }`。推理强度和结构化输出可通过 `bind` 第四个参数设置。[图文与结构化输出](../CHANGELOG.md#图文与结构化输出) [配置示例](../CHANGELOG.md)

`createOpenAIAdapter(options)` 为 OpenAI 官方端点选择 Responses 协议，其他兼容端点默认使用 Chat Completions。宿主可传第二个参数显式选择 `"responses"` 或 `"chat-completions"`，适用于自定义代理。Smith CLI 的 `SMITH_API_PROTOCOL` 环境变量也支持这两个值。

模型目录可读后，用户还可以单独测试所选模型能否回答文本。宿主在用户确认测试时调用下面的函数。这会发出一次可能计费的生成请求，输入为固定的简短文本，不带会话历史或工具。[测试实现](../src/model/test-model.ts)

```ts
import { testModel, type ModelBinding } from "smith-agent-harness"

async function checkSelectedModel(binding: ModelBinding, signal: AbortSignal) {
  const result = await testModel(binding, signal)
  return result.ok ? "已验证文本对话" : result.msg
}
```

## 在同一段聊天里切模型

让 `SessionManager` 和 `Smith` 使用同一个会话仓库。下面假设宿主已有 `sessions`、`metadataStorage`、`events` 和可用的 `ModelBinding[]` 列表 `bindings`，其中包含所选模型。

```ts
const chats = new SessionManager(metadataStorage, sessions, undefined, [], events)
const smith = new Smith({
  sessions,
  events,
  currentModel: () => bindings[0],
  sessionModels: {
    directory: chats,
    resolve({ providerId, modelId }) {
      const selected = bindings.find(b => b.model.providerId === providerId && b.model.modelId === modelId)
      return selected ? success(selected) : failure("所选模型不可用")
    },
  },
})

// 用户在当前聊天选择了另一个模型。chatId 是 chats.create() 返回的会话 ID。
const changed = await chats.setModel(chatId, providerId, modelId)
if (!changed.ok) throw new Error(changed.msg)
```

每次模型请求开始前，内核会重新读取该聊天的选择。进行中的回复由原模型完成，下次请求使用所选模型、适配器、工具能力和上下文预算。显式选择的模型无法解析时会返回失败，宿主可提示用户重新选择。若宿主需要异步装配适配器，可以在 `resolve(selection, signal)` 中调用 `providers.bind(selection, create, signal)`。

`chats.getModel(chatId)` 用于还原选择器。`chats.setModel(chatId, null)` 清除该聊天的覆盖，下一次请求跟随宿主默认模型。持久化会话和目录后，重启仍保留各聊天的选择。需要固定绑定的角色可以在 `smith.open` 时显式传入 `currentModel`，它优先于目录选择。[会话管理](../src/session/manager.ts) · [跨标签页恢复与切换示例](../tests/fixtures/browser-storage.html)

## 创建子 Agent

子 Agent 也通过 `smith.open(...)` 创建。编排器会沿用宿主的会话仓库和事件总线，分配新的 `sessionId` 和 `subTraceId`，并传入该角色的提示词、工具授权与模型请求上限。[子 Agent 的实际创建代码](../src/orchestration/orchestrator.ts)
