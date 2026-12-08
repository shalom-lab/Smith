# 源码模块地图

> **通俗解释**：这一页带你从文件夹一路找到具体代码，看看每个模块接哪一棒。

读这页不需要先懂代码。我们只跟一件事：用户请 Smith 改文件时，消息从哪里进，最后由谁保存。

## 目录分层

> **通俗解释**：先定好各部件之间的约定，再让每个部件只认约定、不认彼此的内部实现。

源码按"约定、内核、领域、适配器、宿主"分层。每层只能依赖它左边的层，`tests/architecture.test.ts` 会检查每条 import，违反方向的依赖无法通过测试。

| 目录 | 放什么 | 可以依赖 |
| --- | --- | --- |
| `interfaces/` | 契约：内核与各领域对外承诺的类型，以及跨边界持久化或传输的数据 schema | 只依赖 `zod` |
| `kernel/` | 运行时、工具注册表与授权、上下文构建、`Result`、事件、存储原语和日志脱敏 | `interfaces` |
| `workspace/` | 文件端口策略、工作区登记、基于挂载点的文件工具 | `interfaces`、`kernel` |
| `project/` | 项目成员、授权版本、项目文件工具 | 以上，加 `workspace` |
| `session/` | 会话快照存储、历史分页、输入队列、笔记、计划，以及历史、笔记、计划和会话文件工具 | 以上，加 `project` |
| `adapters/` | OpenAI 协议、SQLite、浏览器（IndexedDB、Web Storage、Web Locks、目录句柄）、Node、Tauri 和 MCP 的实现 | 以上各层，不依赖 `host` |
| `smith.ts` | 组合根，用内核与默认会话仓库装配 `Smith` | `interfaces`、`kernel`、`session` |
| `host/` | 配置与提示词、诊断日志、多 Agent 编排、Worker、斜杠命令 | 以上全部 |

契约放在 `interfaces/`，实现放在各自的层里。几条约束：

- **契约不依赖实现。** `interfaces/` 不导入任何实现文件，也不声明类。
- **平台细节留在适配器。** `SQLiteDatabase`、`IndexedDBOptions`、`TauriWorkspaceFS`、`OpenAICompatibleOptions` 这类只有某个驱动才用的类型，与驱动写在同一个文件里。
- **组件的选项跟着组件走。** `SmithOptions` 在 `smith.ts`，`OrchestratorOptions` 在编排器里。
- **领域自带工具。** 文件、历史、笔记、计划工具分别在 `workspace/tools.ts`、`session/tools/`、`project/tools.ts`。内核的 `kernel/tools/` 只放注册、授权、结果校验和内建的发现与提问工具。

## 一条消息怎么走

> **通俗解释**：宿主把部件装好，运行时通过约定好的接口调用模型、存储和工具，具体用什么实现可以由应用选择。

把「把草稿标题改成周报」按实际顺序读一遍：

```text
宿主收到用户消息
  └─ smith.ts 准备会话、模型和工具
      └─ kernel/runtime/agent.ts 判断接下来做什么
          ├─ kernel/model/ 组织上下文，交给 adapters/openai/ 请求模型
          ├─ kernel/tools/ 按权限派发模型请求的工具
          │   └─ workspace/tools.ts 读取或修改文件，经 adapters/node/ 等驱动落盘
          ├─ session/ 保存聊天和任务进度
          │   └─ adapters/sqlite.ts、adapters/browser/ 把数据写入数据库或浏览器存储
          └─ kernel/events.ts 发出状态变化，宿主更新界面
```

这只是调用顺序，不代表每条消息都会走到文件写入。用户只问问题时，模型回答后运行就结束。运行在 Node、浏览器或 Tauri 时，宿主提供对应的文件和存储实现。

## 运行时子模块

> **通俗解释**：运行时是任务的领班。下面每个文件负责一段小工作，合起来让任务能执行、等待、保存和恢复。

| 文件（`kernel/runtime/`） | 通俗说法 | 实际接手的工作 |
| --- | --- | --- |
| agent.ts | 任务的调度员 | 接收消息，调用模型或工具，并决定继续、等待还是结束 |
| approval.ts | 处理需要人点头的操作 | 显示预览、接收批准或拒绝，并核对操作是否完成 |
| ask-user.ts | 向用户补问缺少的信息 | 保存问题，等宿主传回答案 |
| input-queue.ts | 暂存还没处理的消息 | 按顺序取出输入，确认它对应哪个会话和任务 |
| session-io.ts | 会话进度的读写入口 | 选择读最近记录还是完整记录，并保存检查点 |
| interruption.ts | 处理任务被打断的现场 | 记下哪些步骤已经发生，让下次可以接着查 |
| tool-builtins.ts | 派发运行时内建工具 | 处理工具发现、提问和委派 |
| services.ts | 共享给辅助模块的公用工具箱 | 提供会话读写、事件发送和授权工具，不负责调度任务 |

例如，审批逻辑需要保存状态时会请求会话读写能力。它不直接接管整个运行循环，等结果记好后再把控制权交回 agent.ts。

## 各目录内容

> **通俗解释**：这些目录提供运行时会反复使用的基础能力，比如模型格式、历史记录、权限和文件访问。

- **kernel/**：`result.ts` 与 `events.ts` 提供统一结果和事件总线；`model/` 负责上下文选择、预算计数、历史摘要和供应商续传数据隔离；`tools/` 负责注册、授权作用域、分类授权和结果校验；`session/` 放运行时依赖的检查点校验、状态摘要、模型路由核对和内存锁；`storage/` 放 JSON 转换、内存存储和带锁的配置目录 `Catalog`；`logging/` 在事件交给 `Logger` 前做脱敏。这一层不依赖浏览器、Node 或数据库。
- **session/**：`store.ts` 实现会话快照仓库；`manager.ts` 管理会话目录；`history-pages.ts` 与 `history-reader.ts` 负责历史读取；`input-queue.ts` 存排队输入；`notes.ts`、`plan.ts` 存笔记和计划；`tools/` 注册对应工具。
- **workspace/**：`files.ts` 定义文件端口的路径与正文策略；`store.ts`、`manager.ts` 登记工作区；`tools.ts` 实现文件工具，单目录用 `registerFileTools`，按挂载点授权用 `registerMountedFileTools`。
- **project/**：`manager.ts` 管理项目成员和授权版本；`store.ts` 持久化项目；`tools.ts` 把项目挂载点接到文件工具。
- **adapters/**：`openai/` 实现 Chat Completions 与 Responses 协议；`sqlite.ts`、`browser/indexeddb.ts`、`browser/web-storage.ts` 是存储驱动，`open-storage.ts` 按宿主环境挑选；`browser/ownership.ts` 用 Web Locks 协调多标签页；`node/`、`tauri/`、`browser/directory.ts` 是本机文件驱动；`mcp/` 接入远端工具，或把会话开放为 MCP 服务。
- **host/**：`config/` 提供设置、提示词预设、Provider 目录及对应工具；`logging/` 保存和查询诊断日志；`orchestration/` 负责角色委派与并发调度；`worker.ts` 与 `slash.ts` 提供 Worker 通信和斜杠命令。

查看[完整导出表](./interfaces)及每个模块的源码链接。
