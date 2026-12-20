# 创建与运行 Agent

把 Smith 接入应用时，先用 `new Smith({ currentModel, ... })` 配置宿主共用的模型、会话仓库和工具注册表，再用 `smith.open({ sessionId, systemPrompt, ... })` 创建一个 Agent。**`open()` 同步返回 `AgentRuntime`；调用 `await agent.send(用户输入)` 才开始执行任务。**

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

const result = await agent.send("你好")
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
| `registry` | 工具注册表。省略时 Smith 创建一个，可通过 `smith.registry` 注册工具。每个 Agent 能用哪些工具由下面的 `tools` 决定。 |
| `events` | 共享事件总线。省略时 Smith 创建一个，CLI 和 Web UI 都可以通过 `smith.events` 订阅。 |
| `logger`、`onLogFailure` | 可选的日志器和日志写入失败回调。提供 `logger` 后，Smith 会将它接到事件总线上。 |

当前 CLI 用内存保存聊天历史，用 SQLite 保存提示词预设。开发自己的宿主时，可以分别选择这两类数据的存储方式。[宿主装配与存储注入示例](../ARCHITECTURE.md#宿主如何组装-smith) · [模型绑定接口](../src/kernel/model/adapter.ts)

## Agent 配置 · `smith.open(options)`

| 参数 | 用途和默认行为 |
| --- | --- |
| **`sessionId`**（必填） | 指定这段对话。重新打开相同的会话仓库和 ID，可继续已有对话。独立对话应使用不同的 ID。 |
| **`systemPrompt`**（必填） | 新建会话时写入的系统提示词。已有会话沿用仓库里保存的提示词，修改要经过 `SessionManager.applyPrompt`。 |
| `requireExisting` | 只能打开已由宿主创建的会话，快照已删除时返回 404。使用 `SessionManager` 作为模型目录时默认开启。 |
| `tools` | 工具授权，由 `smith.registry.access(rules, policy)` 构建。省略时不开放任何业务工具。 |
| `maxSteps` | 每个任务默认允许的步数，默认 `16`。用完时任务挂起，用户可以追加。 |
| `currentModel`、`buildContext` | 可为本实例单独固定模型绑定，或定制每次发给模型的上下文。 |
| `contextSections` | 按需补充任务指导、记忆、计划或工作区资料。可传数组，也可传按会话和任务读取资料的函数。 |
| `captureToolScope` | 新任务开始时取得授权范围，恢复时沿用。会话文件工具使用 `() => chats.workspaces.snapshot(sessionId)`。 |
| `abortSignal`、`allowAskUser` | `abortSignal` 触发时等同于停止。`allowAskUser` 默认开启，设为 `false` 后不提供 `ask_user`。 |
| `agentId`、`traceId`、`subTraceId` | 分别标识 Agent、根链路和子链路，用于关联事件与日志。普通单 Agent 可以省略。 |
| `delegation` | 注入委派能力。`roles` 含有可用角色且提供 `spawn` 时，本实例提供 `spawn_agent`。 |

## Plan 与 Build

默认模式为 `execute`（Web 显示 Build）。使用同一会话的不同控制器即可切换模式。规划阶段先让模型在最终回复中列出方案，供后续任务从对话历史读取。内置 `plan` 工具记录的是单次任务的进度。

```ts
const session = { sessionId: "chat-001", systemPrompt: "协助整理项目", tools }
const plan = smith.open({ ...session, mode: "plan" })
const result = await plan.send("分析项目结构，给出改动方案")
if (result.ok && result.data.status === "done") console.log(result.data.text)
// 用户审阅后再使用 build.send(...)，切换模式本身不执行任务。
const build = smith.open({ ...session, mode: "execute" })
```

- Plan 限制 Agent 的工具调用，保留内置查询、追问和计划记录，关闭委派。手动编辑文件和宿主操作不受此限制。Build 沿用已有授权与审批规则。
- 自定义工具默认不开放给 Plan。宿主核实只读后可在工具定义中传 `{ readOnly: true }`，MCP 使用 `readOnlyFor(remoteName)`。声明属于宿主信任边界，内核无法检查实现内部的副作用。删除能力始终禁用。自定义工具目录需执行 `ToolAccess.planOnly` 限制。
- 未完成任务和排队消息绑定提交模式。恢复、审批和消费时模式不符将返回 409，原记录保留。旧记录及省略模式的状态按执行模式处理。队列项和任务检查点都保存 `mode`。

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

await agent.send("请核对刚才那篇文章的引用")
const last = await agent.context.getUsage()
if (last.ok && last.data) console.log(last.data.modelId, last.data.usage)
```

草稿预估从当前模型绑定、可见工具及会话历史重新选取材料，只在内存中计算。动态材料函数会收到 `{ sessionId, taskId, mode, signal }`，请让预览分支只读取本地材料，并响应取消。

每次模型回复提交时，这次请求的用量随回复一起写进会话快照：度量不了时清为空，模型出错时保留上一次的值。运行中订阅 `context_ready` 事件得到实时值；重新打开会话后用 `agent.context.getUsage()` 读取，从未记录过时返回 `success(null)`。回复预留与已用量分别计算，各分项百分比的分母均为该次请求的配置窗口。

## 自定义工具

### 直接注册

在 `smith.registry.register` 内写对象，TypeScript 会从 `inputSchema` 推导 `execute` 的参数，从 `outputSchema` 检查成功返回值。示例沿用前面的 `smith`，需要支持工具调用的模型才能发起调用。

```ts
import { z } from "zod"

const added = smith.registry.register({
  name: "word_length", description: "统计单词的字符数", readOnly: true,
  inputSchema: z.object({ word: z.string().trim().min(1) }),
  outputSchema: z.number(),
  execute({ word }) {
    return success(Array.from(word).length)
  }
})
if (!added.ok) throw new Error(added.msg)
```

### 独立定义与批量注册

工具需要复用时，用 `ToolDefinition` 标注普通对象。`execute` 收到的是 Zod 处理过的输入。工具返回成功数据之后，分发器才会运行输出校验。因此类型参数分别使用 `z.output` 和 `z.input`。未声明输出约束时可以省略第二个类型参数。

```ts
import type { ToolDefinition } from "smith-agent-harness"

const lookupInput = z.object({ word: z.string().trim().min(1) })
const lookupOutput = z.object({ meaning: z.string().nullable() })
const lookup: ToolDefinition<z.output<typeof lookupInput>, z.input<typeof lookupOutput>> = {
  name: "lookup_word", title: "查询单词", description: "查询单词释义",
  readOnly: true, inputSchema: lookupInput, outputSchema: lookupOutput,
  execute({ word }, ctx) {
    ctx.signal.throwIfAborted()
    return success({ meaning: word === "book" ? "书" : null })
  }
}
const installed = smith.registry.registerGroup({ category: "vocabulary", tools: [lookup] })
if (!installed.ok) throw new Error(installed.msg)
const access = smith.registry.access({
  categories: { vocabulary: "resident" }, tools: { word_length: "resident" }
})
if (!access.ok) throw new Error(access.msg)
const dictionary = smith.open({
  sessionId: "dictionary", systemPrompt: "查询用户给出的单词。", tools: access.data,
  allowToolDiscovery: false, allowAskUser: false
})
```

也可以单独安装 `smith.registry.register(lookup)`。同名工具只能安装一次。`installed.data.dispose()` 只卸载本次组装的工具，`smith.registry.describe("lookup_word")` 返回展示信息。

要在执行前确认参数，把对应授权改成 `{ visibility: "resident", permission: "ask" }`。即使工具只实现 `execute`，内核也会先校验并展示参数。写操作要声明 `idempotent: true` 或实现 `checkOutcome`。涉及版本条件的写入可参考[完整审批示例](../examples/approval-walkthrough.js)。

## 给 Agent 开放会话历史与记忆

历史可以单独注册。记忆是可选装配项，传入 `memory` 时 Smith 自动安装记忆工具。宿主另行决定哪些工具对会话开放。

```ts
import { MemoryStorage, SessionHistoryReader, StoredMemory, historyTools } from "smith-agent-harness"

const store = new StoredMemory(new MemoryStorage(), smith.sessions.lock)
const assistant = new Smith({ currentModel: () => binding, sessions: smith.sessions, memory: { store } })
const registered = assistant.registry.registerGroup({
  tools: historyTools(new SessionHistoryReader(assistant.sessions)), source: { kind: "builtin" }
})
if (!registered.ok) throw new Error(registered.msg)
const ask = { visibility: "discoverable", permission: "ask" } as const
const granted = assistant.registry.access({
  categories: { history: "discoverable", memory: "discoverable" },
  tools: { save_memory: ask, delete_memory: ask }
})
if (!granted.ok) throw new Error(granted.msg)
const reader = assistant.open({ sessionId: "example", systemPrompt: "", tools: granted.data })
```

启用自动召回需要允许 `search_memory`。后台提取还需要宿主装配提取器并允许写入。宿主用 `SessionManager` 管理会话时，将 `store` 加入 `resources`，这样删除会话也会清理它的会话记忆。

## 按工具分类给角色授权

先把工具注册到宿主目录，再给角色配置规则。下面的编辑角色可以检索会话历史，读取文件直接执行，其他文件工具需要审批。

```ts
import type { AgentRole } from "smith-agent-harness"

const editorRole: AgentRole = {
  systemPrompt: "你是项目编辑。根据用户要求修改工作区文稿。",
  maxSteps: 8,
  grants: {
    categories: { file: { visibility: "discoverable", permission: "ask" }, history: "discoverable" },
    tools: { read_file: "discoverable", list_files: "discoverable" },
  },
}
```

角色的 `grants` 是规则，编排器在派发时用它构建授权，再与父 Agent 的授权求交集。`tools` 中按名称的规则优先于分类规则。本地工具和远端工具均可授权为 `ask`。每条授权记着工具当时的注册，工具被替换后旧授权失效，需要重新构建。`ask_user` 和 `spawn_agent` 由 `allowAskUser` 与 `delegation` 控制。

`smith.registry.list("file")` 给出宿主的文件工具，每张卡片都包含功能分类和实现来源。宿主可复用 `smithToolCategories` 的内置分类标识，也可以使用自定义标识。

## 给 Agent 一个工作区

只需使用一个目录时，宿主把文件工具绑定到一个工作区，再按 Agent 授予读写权限。下面的例子沿用已创建的 `smith`，让 Web 宿主把虚拟文件保存在 IndexedDB。

```ts
import { IndexedDBStorage, StorageWorkspaceFiles, fileTools, withWorkspaceEvents } from "smith-agent-harness"

const opened = await IndexedDBStorage.open({ name: "smith-web" })
if (!opened.ok) throw new Error(opened.msg)
const workspaceId = "project-42"
const driver = new StorageWorkspaceFiles(opened.data, workspaceId)
const files = withWorkspaceEvents(driver, workspaceId, smith.events)
const installed = smith.registry.registerGroup({ tools: fileTools(files, "smith-web/" + workspaceId), source: { kind: "builtin" } })
if (!installed.ok) throw new Error(installed.msg)
const tools = smith.registry.access({
  categories: { file: "discoverable" },
  tools: {
    write_file: { visibility: "discoverable", permission: "ask" },
    edit_file: { visibility: "discoverable", permission: "ask" },
  },
})
if (!tools.ok) throw new Error(tools.msg)
const editor = smith.open({ sessionId: "chat-001", systemPrompt: "你是项目助手。", tools: tools.data })
```

`fileTools` 的第二个参数是这个工作区的审批标识。提供时，刷新后仍可以批准原来的预览；它须绑定实际数据库及工作区，更换目标时随之更改。内核还会核对任务、内容和文件版本。省略时，重建注册表后将重新预览。

文件编辑器也应通过上例中的 `files.writeText` 保存。每次成功写入后，订阅 `smith.events.subscribe(...)` 的宿主可按 `event.type === "workspace_files_changed" && event.workspaceId === workspaceId` 刷新当前目录。事件只提示重新读取，文件内容和文件名留在工作区。在项目中，这里的 ID 取挂载记录的 `workspaceId`，模型选择目录时传挂载记录的 `id` 作为 `mountId`。

| 宿主 | 交给 `fileTools` 的实现 |
| --- | --- |
| CLI / Node | 从 `smith-agent-harness/adapters/node` 导入 `NodeWorkspaceFiles`，传入 `new NodeWorkspaceFiles(projectRoot)`。CLI 中对应 `npm run smith -- --workspace .` |
| Web 虚拟工作区 | `new StorageWorkspaceFiles(storage, workspaceId)`。每个完整路径对应一条独立记录，例如 `docs` 与 `docs/guide.md` 可以同时存在。其他多进程宿主可通过第三个参数提供共享锁 |
| Web 本地文件夹 | 在用户点击时调用 `showDirectoryPicker({ mode: "readwrite" })`，把返回的目录句柄传入 `new BrowserDirectoryWorkspaceFiles(handle, workspaceId)`。宿主用原生 IndexedDB 单独保存句柄，恢复访问时检查浏览器授权。|
| Tauri 桌面目录 | 从 `smith-agent-harness` 导入 `TauriWorkspaceFiles`，从 `@tauri-apps/plugin-fs` 导入 `* as fs`，传入 `new TauriWorkspaceFiles(selectedDirectory, fs)`。应用为已选目录配置插件作用域以及打开、读取、写入、查询状态、重命名和清理临时文件的权限。[Tauri 文件插件](https://v2.tauri.app/reference/javascript/fs/) |

Tauri 的 capability 需要 `fs:allow-open`、`fs:allow-read`、`fs:allow-write`、`fs:allow-lstat`、`fs:allow-fstat`、`fs:allow-exists`、`fs:allow-rename`、`fs:allow-remove` 和 `core:resources:allow-close`。路径作用域包括授权根本身及其允许访问的文件。在启用 `requireLiteralLeadingDot` 的平台上，还需显式允许授权目录中的 `.smith-workspace.lock` 和 `.smith-workspace-*.tmp`，用于协调写入、暂存与清理。[Tauri 文件系统作用域](https://v2.tauri.app/plugin/file-system/)

文件工具接受以 `/` 分隔的相对路径和不超过 1 MiB 的 UTF-8 文本。`read_file({ path, offset?, length?, revision? })` 返回文本片段、版本和 `nextOffset`。翻页时原样传回版本和偏移量，偏移量按 UTF-16 码元计数。`write_file({ path, text, expectedRevision? })` 会替换整份文本。编辑已有内容时，传刚读到的 `revision`；仅新建时传 `null`。省略时，审批绑定到预览那一刻的版本。如果指定的版本已过期，工具返回 `409` 供模型重新读取。[工具定义](../src/workspace/tools.ts)

只改一处文字时，先用 `read_file` 获取原文和版本，再调用 `edit_file({ path, expectedRevision, oldText, newText })`。例如将一条任务标为完成，可以传 `oldText: "- [ ] 核对引用"` 和 `newText: "- [x] 核对引用"`。原文须逐字匹配一次，包括空格和换行。找不到原文或存在多处匹配时返回 `422`，可以补上相邻文字缩小范围。传空字符串作为 `newText` 会删除匹配的片段。版本过期返回 `409`，成功写入返回新的 `revision`。项目中的文件还可传 `mountId`。

本机适配器在已有父目录内创建文件，会拒绝遍历、符号链接以及 `.git`、`.env` 等受保护路径。CLI 和 Tauri 用同目录写锁协调 Smith 写入，并在发布前复核目标。对于同时使用其他编辑器的项目，复核与操作系统替换之间仍有一个竞争窗口。Tauri 对硬链接的检测取决于原生插件提供的元数据，Windows 插件没有硬链接计数。应把本机适配器绑定到用户信任的项目，并在 Tauri 原生端限制目录权限。[本机路径策略](../src/workspace/native-policy.ts) · [Tauri 文件元数据](https://v2.tauri.app/reference/javascript/fs/#fileinfo)

`WorkspaceFiles.listDirectory` 是可选能力。具备它的驱动提供 `list_files({ directory?, cursor?, limit? })`，可用根目录的空路径或子目录的相对路径来分页浏览直接子项。它返回路径、类型和续页游标。Tauri 宿主还需提供 `readDir` 并授予 `fs:allow-read-dir` 才能使用目录浏览。

独立会话默认可以纯聊天。宿主需要给会话加目录时，调用 `chats.workspaces.attach(sessionId, { workspaceId, label, mode })`。同一工作区可供多个会话使用。删除会话后，工作区清单和底层文件继续保留。

浏览器目录驱动提交前复查内容版本和目标句柄；外部编辑器与最终提交之间仍可能存在竞争。浏览器创建文件时可能先建立空条目，中断或失败时可留下空文件。如果 CLI 或 Tauri 的写入进程被强制终止，可能留下 `.smith-workspace.lock` 或同目录的 `.smith-workspace-*.tmp`。确认相关写入进程都已退出后，先核对目标正文，再清理遗留文件、重试。

## 让多个对话共用一个项目

举个写作的例子。项目的主目录保存文稿，附加的资料目录只允许读取。两个项目对话都能看到同一份文稿，各自保留独立的消息、记忆和待审批操作。下面的函数接受宿主的模型绑定，在内存中组装完整的项目会话。

```ts
import { SessionManager, EventBus, MemoryLock, MemoryStorage, ProjectManager,
  Smith, StorageWorkspaceFiles, StoredSessions, sessionFileTools,
  type ModelBinding, type Result } from "smith-agent-harness"

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.msg)
  return result.data
}

export async function openWritingProject(currentModel: () => ModelBinding) {
  const store = new MemoryStorage()
  const lock = new MemoryLock()
  const events = new EventBus()
  const projects = new ProjectManager(store, { lock, events })
  const sessions = new StoredSessions(store, events, lock)
  const chats = new SessionManager(store, sessions, { events, projects })
  const project = value(await projects.create("写作", { workspaceId: "drafts", label: "文稿" }))
  value(await projects.attach(project.id, { workspaceId: "references", label: "资料", mode: "read-only" }))

  async function newChat(title: string) {
    const systemPrompt = "你是写作助手。可以查阅资料，并在主目录保存文稿。"
    const chat = value(await chats.create({ projectId: project.id, title, systemPrompt }))
    const smith = new Smith({ currentModel, sessions, events })
    const resolveWorkspace = (id: string) => new StorageWorkspaceFiles(store, id, lock)
    value(smith.registry.registerGroup({ tools: sessionFileTools(chats.workspaces, chat.id, resolveWorkspace), source: { kind: "builtin" } }))
    const tools = value(smith.registry.access({
      categories: { file: "discoverable" },
      tools: {
        write_file: { visibility: "discoverable", permission: "ask" },
        edit_file: { visibility: "discoverable", permission: "ask" },
      },
    }))
    return smith.open({ sessionId: chat.id, systemPrompt, requireExisting: true, tools,
      captureToolScope: async () => chats.workspaces.snapshot(chat.id) })
  }
  return { project, projects, newChat }
}
```

用 `const writing = await openWritingProject(() => binding)` 创建项目，再用 `await writing.newChat("拟提纲")` 和 `await writing.newChat("核对引用")` 打开两个 Agent。支持工具调用的模型可用 `list_mounts({})` 获取 `primaryMountId` 和 `items`。读主目录的文件传 `{ path: "提纲.md" }`，读资料目录则传 `{ mountId: 资料目录的ID, path: "提纲.md" }`。两个文件可同名。根目录改名后，原有 ID 和审批仍指向同一个位置。

| 项目操作 | 已经开始的任务会怎样 |
| --- | --- |
| 添加目录，或将只读目录开放为可写 | 新授权从下一个任务起可用；本任务沿用开始时取得的范围。 |
| 设为只读或移除附加目录 | 下一次文件访问会重新校验。此前预览过的写入也要通过当前权限才能提交。移除后重新添加会得到新的 `mountId`。 |
| 归档项目 | 关闭项目的目录访问和新项目会话的创建。历史、项目元数据与文件保留。 |

`projects.list()` 返回使用中的项目，`projects.list(true)` 同时返回归档项目。自定义宿主可据此组织界面，或通过 `projects.get(id)` 单独恢复项目元数据。

目录权限按挂载入口生效。若要让一组本地资料在整个项目中只读，宿主应选用与可写目录互不包含的目录树。同一文件经另一个入口访问时，会采用那个入口的权限。

跨刷新使用时，宿主将项目、会话元数据及会话快照保存到持久化驱动，并让各标签页共用同一把锁（浏览器用 `BrowserLock`）。重开项目对话时按保存的 `projectId` 组装注册表和文件驱动。项目和会话的文件工具自带稳定的审批标识，刷新后仍可以批准原来的预览；内核会核对具体挂载点、路径、版本和写入内容。[项目元数据与授权](../src/project/manager.ts) · [文件工具及审批验证](../tests/project-file-tools.test.ts)

## 收到结果后怎样继续

`send()` 和 `command()` 返回 `Promise<Result<TaskOutcome>>`。先检查 `result.ok`，失败原因在 `result.msg`。成功时，再按 `result.data.status` 处理。

| 状态 | 宿主下一步 |
| --- | --- |
| `done` | 显示 `result.data.text`；`truncated` 为真时提示「达到输出上限」。要继续对话，再次调用 `send("下一条消息")`。 |
| `suspended`，原因 `question` | 展示 `suspension.ask.questions`，收集答案后发送 `{ kind: "answer", callId: suspension.callId, answers }`。 |
| `suspended`，原因 `approval` | 展示 `suspension.preview`，按用户选择发送 `{ kind: "approve", callId }` 或 `{ kind: "deny", callId }`；批准时可带 `remember: true` 表示本会话不再询问。 |
| `suspended`，原因 `budget` | 提示步数用完，用户选择 `{ kind: "continue" }` 追加步数，或停止。 |
| `suspended`，原因 `error` | 显示 `suspension.message`，用户选择 `{ kind: "retry" }` 重做这一步，或停止。 |
| `stopped` | 把 `result.data.drafts` 放回输入框。 |

挂起时用户直接打字发送，也会解除挂起：问题记为未回答、审批记为拒绝、预算追加默认步数、错误重试，任务带着这句话继续。[运行时接口](../src/interfaces/task.ts)

刷新页面或重新打开应用时，先用 `chats.getHistory(id)` 还原消息，再用 `agent.state()` 或 `getSessionStatus(smith.sessions, id)` 读取当前状态；后者还返回待核实操作和排队消息数，会话不存在时返回 `success(null)`。`suspended` 按上表接着处理；`running` 表示另一个窗口正在执行；`stalled` 表示上次执行中途失联，让用户选择 `{ kind: "resume" }` 或 `{ kind: "stop" }`。失联时 `send` 返回 409。[刷新与中断恢复](site/recovery.md)

结果未知的工具写入会进入待核实清单，新任务开始时自动核实。宿主也可以用 `agent.checkOperation(operationId)` 手动核实；返回 `not_completed` 时可以向用户展示重新执行按钮，确认后在空闲时发送 `{ kind: "retryOperation", operationId }`，重试沿用原 `operationId`，工具可以据此去重。

## 获取提供方的模型清单

应用可以在创建会话前读取提供方目录。下例的 `baseUrl` 和 `getApiKey` 由宿主提供，内置预设 `OPENAI_COMPATIBLE_PRESETS` 可用于填充名称和根地址。一次查询返回模型 ID 和服务提供的可选显示名称。

```ts
import { createOpenAIAdapter } from "smith-agent-harness"

async function loadModels(baseUrl: string, getApiKey: () => string, signal: AbortSignal) {
  const catalog = createOpenAIAdapter({ baseUrl, getApiKey, timeoutMs: 15_000 })
  return catalog.listModels(signal)
}
```

宿主用返回的 `id` 做选择值，用 `displayName ?? id` 展示，把用户选中的 ID 保存为 `ProviderConfig.models` 中的 `{ id }`。如果某个私有部署的别名未列出，宿主也可以接收手动填写的 ID。模型是否支持工具调用、上下文预算等能力由宿主在 `ModelBinding` 里声明。[模型接口](../src/kernel/model/adapter.ts) · [提供方管理](../src/host/config/providers.ts)

同一服务商可以配置不同能力的模型。把模型保存为 `{ id: "chat", name: "日常对话", capabilities: { tools: false } }`，绑定后读取 `binding.capabilities.tools`。请求始终使用 `id`，改显示名不影响调用。

`createOpenAIAdapter(options)` 为 OpenAI 官方端点选择 Responses 协议，其他兼容端点默认使用 Chat Completions。宿主可传第二个参数显式选择 `"responses"` 或 `"chat-completions"`。Smith CLI 的 `SMITH_API_PROTOCOL` 环境变量也支持这两个值。

模型目录可读后，用户还可以单独测试所选模型能否回答文本。这会发出一次可能计费的生成请求，输入为固定的简短文本，不带会话历史或工具。[测试实现](../src/kernel/model/test-model.ts)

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
const chats = new SessionManager(metadataStorage, sessions, { events })
const smith = new Smith({
  sessions,
  events,
  currentModel: () => bindings[0],
  sessionModels: {
    directory: chats,
    async resolve({ providerId, modelId }) {
      const selected = bindings.find(b => b.model.providerId === providerId && b.model.modelId === modelId)
      return selected ? success(selected) : failure("所选模型不可用")
    },
  },
})

// 用户在当前聊天选择了另一个模型。chatId 是 chats.create() 返回的会话 ID。
const changed = await chats.setModel(chatId, { providerId, modelId })
if (!changed.ok) throw new Error(changed.msg)
```

任务开始时，Smith 读取该聊天的选择并解析出模型，把连接绑定到这个任务；任务的每一步都用同一个模型。用户中途改选，从下一个任务开始生效。所选模型无法解析时任务不会开始，宿主可提示用户重新选择。若宿主需要异步装配适配器，可以在 `resolve(selection, signal)` 中调用 `providers.connect(selection.providerId, createBinding, signal)`。

`chats.getModel(chatId)` 用于还原选择器。`chats.setModel(chatId, null)` 清除该聊天的选择，之后的任务跟随宿主默认模型。持久化会话和目录后，重启仍保留各聊天的选择。需要固定绑定的角色可以在 `smith.open` 时显式传入 `currentModel`，它优先于目录选择。[会话管理](../src/session/manager.ts)

## 创建子 Agent

子 Agent 也通过 `smith.open(...)` 创建。编排器沿用宿主的会话仓库和事件总线，子会话 ID 由父调用的 `operationId` 推出，并传入该角色的提示词、工具授权与步数预算。[子 Agent 的实际创建代码](../src/host/orchestration/orchestrator.ts)
