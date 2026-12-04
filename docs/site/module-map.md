# 源码模块地图

> **通俗解释**：这一页带你从文件夹一路找到具体代码，看看每个模块接哪一棒。

以仓库的 src/ 为准。本页回答「一个职责落在哪些文件」，[内部协作接口](./internals)解释这些文件如何交接。

## 模块依赖关系

> **通俗解释**：宿主把部件装好，运行时通过约定好的接口调用模型、存储和工具，具体用什么实现可以由应用选择。

宿主只需面向内核定义的接口装配具体实现。核心运行路径由 Smith 组合根建立，会话控制器持有任务执行权，持久化、模型和工具通过契约接入。

```mermaid
flowchart LR
  Host[宿主应用] --> Facade[smith.ts 装配]
  Facade --> Runtime[runtime AgentRuntime]
  Runtime --> Model[model 上下文和 LLMAdapter]
  Runtime --> Store[session SessionStore]
  Runtime --> Tools[tools ScopedTools]
  Tools --> FS[workspace 文件能力]
  Store --> Storage[storage IStorage]
  Runtime --> Events[core EventSink]
  Facade --> Adapters[平台与协议适配器]
  Adapters --> Storage
  Adapters --> FS
  Runtime -. optional .-> Orchestration[orchestration Delegation]
  Host -. optional .-> Workers[host Worker 和 slash]
```

箭头表示调用或装配关系。model/、session/、tools/ 的契约由内核定义，Node、浏览器、SQLite、IndexedDB 和模型 HTTP 协议的具体实现沿接口注入。config/、MCP、日志及编排是宿主按需加入的能力。

## 运行时子模块

> **通俗解释**：运行时是任务的领班。下面每个文件负责一段小工作，合起来让任务能执行、等待、保存和恢复。

| 文件 | 单一职责 | 与相邻模块的交接 |
| --- | --- | --- |
| agent.ts | 会话级控制器和执行循环，协调输入、停止、队列及模型调用 | 创建模型请求、传递回执，并处理多步运行 |
| approval.ts | 管理等待审批、批准、拒绝和操作结果记录 | 通过服务 facade 读写快照和有授权的工具 |
| ask-user.ts | 把结构化问题交给用户或可用委派 | 保存 callId 对应的问题与恢复上下文 |
| inbox-queue.ts | 原子追加、读取、消费排队输入 | 与会话收件箱核对 task ID 和模型路由 |
| session-io.ts | 封装近期读取、完整快照读取及增量保存 | 依据仓库能力选择存取路径 |
| interruption.ts | 保存被打断状态和操作核实所需的记录 | 交给运行时重新载入；核实实现由工具注册时提供 |
| approval.ts | 保存工具操作结果并核实待定副作用 | 用注册的 outcome check 判断是否执行过 |
| tool-builtins.ts | 为运行循环装配内核工具 | 将执行工具转交给授权工具作用域 |
| services.ts | 供提问、审批、队列等内部模块复用的窄依赖出口 | 访问会话和工具，不反向依赖运行时具体类 |

当前公开版本把核心循环保留在 agent.ts，职责清晰的辅助逻辑放在相邻文件。任务动作使用内部类型统一进入同一个状态推进路径；会话快照是等待和中断恢复的持久化来源。

## 横向模块

> **通俗解释**：这些目录提供运行时会反复使用的基础能力，比如模型格式、历史记录、权限和文件访问。

- **core/**：统一的 `Result<T>`、校验结果和运行事件。这一层不依赖浏览器、Node 或数据库。
- **model/**：adapter.ts 定义消息、工具调用、模型绑定及生成能力；context.ts 计算历史选择；context-budget.ts 处理预算计数；openai-compatible.ts 和 openai-responses.ts 实现协议映射；summary.ts 管理历史摘要；continuation.ts 隔离供应商续传数据。
- **session/**：store.ts 定义会话快照仓库；manager.ts 管理会话目录；history-pages.ts 与 history-reader.ts 负责历史读取；inbox.ts 存排队输入；ownership.ts 定义协作写锁。
- **storage/**：storage.ts 定义 JSON 键值接口；indexeddb.ts 与 sqlite.ts 提供驱动；coordination.ts 描述共享后端的身份和协调。
- **tools/**：registry.ts 管注册和授权作用域；其余文件为计划、文件、历史、笔记、MCP、提问及宿主服务注册功能。
- **workspace/**：files.ts 定义宿主文件端口；projects.ts 定义目录成员和访问版本；node.ts、browser-directory.ts、tauri.ts 各实现相应文件能力。
- **config/**：提供设置、提示词预设、Provider 目录、模型目录和配置变更事件。这些能力由需要保存连接配置的宿主组合根装配。
- **orchestration/ 与 host/**：把子 Agent 委派协议、角色并发调度及 Worker 通信从单会话运行路径隔离。

查看[完整导出表](./interfaces)及每个模块的源码链接。
