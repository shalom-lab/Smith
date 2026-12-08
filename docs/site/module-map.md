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
| `session/` | 会话存储与输入队列、会话目录、历史检索、笔记、计划，以及历史、笔记、计划和会话文件工具 | 以上，加 `project` |
| `adapters/` | OpenAI 协议、SQLite、浏览器（IndexedDB、Web Storage、Web Locks、目录句柄）、Node、Tauri 和 MCP 的实现 | 以上各层，不依赖 `host` |
| `smith.ts` | 组合根，用内核与默认会话仓库装配 `Smith` | `interfaces`、`kernel`、`session` |
| `host/` | 配置与提示词、诊断日志、多 Agent 编排、Worker、斜杠命令 | 以上全部 |

契约放在 `interfaces/`，实现放在各自的层里。几条约束：

- **契约不依赖实现。** `interfaces/` 不导入任何实现文件，也不声明类。
- **平台细节留在适配器。** `SQLiteDatabase`、`IndexedDBOptions`、`TauriWorkspaceFS`、`OpenAICompatibleOptions` 这类只有某个驱动才用的类型，与驱动写在同一个文件里。
- **组件的选项跟着组件走。** `SmithOptions` 在 `smith.ts`，`OrchestratorOptions` 在编排器里。
- **领域自带工具。** 文件、历史、笔记、计划工具分别在 `workspace/tools.ts`、`session/tools/`、`project/tools.ts`。内核的 `kernel/tools/` 只放定义检查、目录、授权、分发、结果校验，以及发现、提问、委派和进度这几个通用工具。

## 一条消息怎么走

> **通俗解释**：宿主把部件装好，运行时通过约定好的接口调用模型、存储和工具，具体用什么实现可以由应用选择。

把「把草稿标题改成周报」按实际顺序读一遍：

```text
宿主收到用户消息
  └─ smith.ts 准备会话、模型和工具
      └─ kernel/runtime/ 把消息放进输入队列，开始任务，一步步推进
          ├─ kernel/model/ 组织上下文，交给 adapters/openai/ 请求模型
          ├─ kernel/tools/ 的分发器按授权执行模型请求的工具
          │   └─ workspace/tools.ts 读取或修改文件，经 adapters/node/ 等驱动落盘
          ├─ session/ 保存聊天和任务进度
          │   └─ adapters/sqlite.ts、adapters/browser/ 把数据写入数据库或浏览器存储
          └─ kernel/events.ts 发出状态变化，宿主更新界面
```

这只是调用顺序，不代表每条消息都会走到文件写入。用户只问问题时，模型回答后运行就结束。运行在 Node、浏览器或 Tauri 时，宿主提供对应的文件和存储实现。

## 运行时子模块

> **通俗解释**：运行时是任务的领班。下面每个文件负责一段小工作，合起来让任务能执行、挂起、停止和恢复。

| 文件（`kernel/runtime/`） | 通俗说法 | 实际接手的工作 |
| --- | --- | --- |
| agent.ts | 前台 | 对外的 `send`、`command`、`state`；持有会话锁，把消息和命令交给下面的模块 |
| commands.ts | 规则手册 | 按任务状态校验每个命令，生成要提交的状态变化；挂起时收到消息怎么解释也在这里 |
| runner.ts | 领班 | 开始任务，一步接一步推进，任务结束前确认没有遗漏的插话 |
| step.ts | 一步 | 并入插话、组装上下文、请求模型、提交回复和待执行的调用 |
| tool-calls.ts | 动手 | 执行待执行的调用：只读的并行，有副作用的先记账再执行，审批和提问让任务挂起 |
| model.ts | 选模型 | 任务开始时解析模型并绑定连接，之后每一步按连接取回同一个模型 |
| context.ts | 备料 | 从近期窗口和更早的历史页组装请求，计算上下文用量 |
| stop.ts | 收尾 | 停止时按进度处理进行中的事情，未取走的消息作为草稿退回 |
| operations.ts | 对账 | 核实结果未知的操作，把结果写回历史 |
| records.ts | 记录格式 | 任务检查点和工具消息的构造 |
| env.ts、events.ts | 公用 | 运行时共享的依赖和事件发送 |

例如，审批时 `tool-calls.ts` 让任务挂起并提交预览；用户批准后，`agent.ts` 把命令交给 `commands.ts` 校验，`runner.ts` 再从检查点继续执行。

## 各目录内容

> **通俗解释**：这些目录提供运行时会反复使用的基础能力，比如模型格式、历史记录、权限和文件访问。

- **kernel/**：`result.ts` 与 `events.ts` 提供统一结果和事件总线；`model/` 负责上下文选择、预算计数、历史摘要和供应商续传数据隔离；`tools/` 分为定义检查（`definition.ts`）、目录（`registry.ts`）、授权（`access.ts`）、审批凭据（`approval.ts`）、分发（`dispatch.ts`）、发现工具（`discovery.ts`）、结果校验（`results.ts`）和 `builtins/`（`ask_user`、`spawn_agent`、`report_status`）；`session/` 放状态推导、模型路由核对和内存锁；`storage/` 放 JSON 转换、内存存储和带锁的配置目录 `Catalog`；`logging/` 在事件交给 `Logger` 前做脱敏。这一层不依赖浏览器、Node 或数据库。
- **session/**：`store.ts` 实现会话存储和输入队列，`codec.ts` 定义存储格式；`manager.ts` 管理会话目录，`workspaces.ts` 管理会话直接关联的目录；`history-reader.ts` 负责历史检索；`notes.ts`、`plan.ts` 存笔记和计划；`tools/` 导出对应的工具定义。
- **workspace/**：`files.ts` 定义文件端口的路径与正文策略；`store.ts`、`manager.ts` 登记工作区；`tools.ts` 提供文件工具定义，单目录用 `fileTools`，按挂载点授权用 `mountedFileTools`。
- **project/**：`manager.ts` 管理项目成员和授权版本；`store.ts` 持久化项目；`tools.ts` 把项目挂载点接到文件工具。
- **adapters/**：`openai/` 实现 Chat Completions 与 Responses 协议；`sqlite.ts`、`browser/indexeddb.ts`、`browser/web-storage.ts` 是存储驱动，`open-storage.ts` 按宿主环境挑选；`browser/lock.ts` 用 Web Locks 协调多标签页；`node/`、`tauri/`、`browser/directory.ts` 是本机文件驱动；`mcp/` 接入远端工具，或把会话开放为 MCP 服务。
- **host/**：`config/` 提供设置、提示词预设、Provider 目录及对应工具；`logging/` 保存和查询诊断日志；`orchestration/` 负责角色委派与并发调度；`worker.ts` 与 `slash.ts` 提供 Worker 通信和斜杠命令。

查看[完整导出表](./interfaces)及每个模块的源码链接。
