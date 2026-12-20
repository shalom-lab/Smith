# Smith Agent 全局对象树

[打开 Excalidraw 架构总图、模块分图与标识速查](blueprints/README.md)

想先判断哪些对象必选、哪些能省略，或对照不同产品的组合方式，见[宿主装配指南](宿主装配指南.md)。

从网页端发一条消息，最短的阅读路线是 `openWebHost → Smith.open → AgentRuntime → TaskExecution`。往下有两条主要调用链：问模型时走 `LLMAdapter`，执行注册工具时走 `ScopedTools`。能跨调用保留的进度在 `Session` 里。

图中【Web 侧】表示定义在 smith-web 仓库，【内核侧】表示定义在 Smith 仓库。子节点沿用最近的侧别标记。Web 宿主可以装配内核对象，标记按源码归属。

下面的树按使用关系展开。带括号的是方法或函数；模型请求、会话快照之类的节点是数据。每节末尾可直接打开对应源码。

## 1. 全局装配：哪些对象共享，哪些每次创建

```text
【Web 侧】网页宿主 openWebHost(options)
├─ AgentSettings                         网页入口显式选用两项可选能力
│  ├─ 【内核侧】ToolPermissions           本地工具权限
│  ├─ 【内核侧】McpConnections            mcp 为 true 时创建
│  └─ 【内核侧】AgentTeam                 multiAgent 为 true 时创建
├─ 会话共享的服务
│  ├─ 【内核侧】EventBus + DiagnosticLogger       发布事件并记录诊断信息
│  ├─ 【内核侧】BrowserOwnership                 协调浏览器里的持久会话写入
│  ├─ 【Web 侧】BrowserModelSettings              提供网页端的模型设置
│  ├─ 【内核侧】SessionManager + StoredSessions   管理会话目录，保存执行状态
│  ├─ 【内核侧】ProjectManager            管理项目及其目录挂载
│  ├─ 【Web 侧】WebWorkspaces             接入网页端的工作目录
│  └─ 【内核侧】StoredMemory / PlanStore / PromptManager
│                                      保存记忆、计划和提示词预设
└─ 【Web 侧】smithFor(sessionId)                  网页端按会话缓存 Smith，删除会话时释放
   └─ 【内核侧】Smith                     Web 在此创建内核实例
      ├─ events / sessions / registry   事件总线、会话仓库、工具注册表
      ├─ model()                       取宿主当前模型绑定
      ├─ open(options)                 每次创建一个 AgentRuntime 控制器
      │  ├─ sessionId                  指向要操作的持久会话
      │  ├─ registry.scope(...)        为本次打开生成授权后的工具接口
      │  └─ currentModel / resolveModel 提供当前或按会话解析的模型绑定
      └─ close()                       解除 Smith 自己挂上的日志订阅
```

这解释了为什么可以重新打开同一会话：控制器可以重新创建，会话 ID 和仓库把它接回原来的状态。其他宿主也可以给 Smith 注入自己的仓库、事件总线和注册表。[网页宿主](../../smith-web/src/host.ts) · [Smith](../src/smith.ts)

## 2. AgentRuntime：宿主怎样驱动一个 Agent

```text
【内核侧】AgentRuntime
├─ run(input) / send(text)         开始任务；send 也支持给运行中的任务补充输入
├─ dispose()                      关闭当前执行器，保留会话待办与队列
├─ stop() / resumeTask(taskId)     请求停止 / 恢复指定任务，后续任务由队列推进
├─ resume(callId, answers)         回答挂起的 ask_user
├─ inputQueue: InputQueue         排队输入有自己的 ID，可在消费前操作
│  ├─ add() / list() / update() / delete()
│  └─ steer() / drain()            将已有输入交给当前任务 / 驱动队列消费
├─ approvals.approve() / deny()    按 approvalId 处理一次工具审批
├─ operations.check() / retry()    按 operationId 核实或重试中断的操作
├─ context.getUsage() / previewUsage()
│                                 读上次请求的用量快照 / 估算草稿
├─ listTools()                    查看当前可发现的工具
├─ InputQueueRunner                合并重复唤醒，驱动队列按序消费
└─ TaskExecution.run()             推进当前任务的执行循环
   ├─ 有待办工具调用               进入 runToolBatch()
   ├─ 需要模型输出                 构建上下文，进入 runModelRound()
   └─ Outcome                     done / truncated / waiting_user_reply / waiting_approval
```

一个任务可以请求模型多次。宿主收到等待状态后可以交还控制权，之后通过对应的回答或审批入口继续。[公开接口](../src/interfaces/runtime.ts) · [AgentRuntime](../src/runtime/agent.ts) · [执行循环](../src/runtime/task-execution.ts)

## 3. 模型：一轮请求和回复怎样经过适配器

```text
【内核侧】模型选择与调用
├─ ModelBinding                   把本轮使用的模型和接入能力放在一起
│  ├─ model                       服务商、模型名及生成参数
│  ├─ capabilities.tools               能否接收工具定义和工具回复
│  ├─ budget.count(request)        估算请求大小，结合窗口和输出预留选取历史
│  └─ adapter: LLMAdapter          generate()，可选 continuationScope()
├─ modelContext()                 组合提示词、历史、上下文片段和可用工具
│  └─ ModelRequest                model、messages、tools
└─ runModelRound()                调用 adapter.generate() 并处理 Result<Reply>
   ├─ OpenAICompatibleAdapter      对接 Chat Completions
   ├─ OpenAIResponsesAdapter       对接 Responses
   ├─ onTextDelta                 逐段发布 model_delta
   └─ Reply                       正文、可选工具调用、停止原因和用量等
      ├─ 最终正文或截断             形成对应 Outcome
      └─ 有待执行的 calls           写入 Session.remaining，交给工具批次
```

[模型契约](../src/interfaces/model.ts) · [上下文组装](../src/runtime/model-request.ts) · [回复处理](../src/runtime/model-round.ts) · [协议选择](../src/model/openai-protocol.ts)

## 4. 工具：从注册、授权到实际执行

```text
【内核侧】宿主装工具
├─ defineTool()                              定义参数、结果、普通执行或条件写入
├─ ToolRegistry
│  ├─ register(definition)                     安装单个工具，兼容位置参数和 registerGuarded
│  ├─ registerGroup({ category, tools })        原子安装本地工具组，返回本次安装的卸载句柄
│  ├─ registerBuiltinGroup() / registerCatalog() 成组安装内置工具或外部目录
│  ├─ list() / describe() / unregister()        查目录、看详情、卸载
│  └─ scope(grants, policy)                     产出 ScopedTools
├─ Grant.visibility                 resident / discoverable / internal
├─ Grant.permission                 allow / ask / deny
└─ ToolPolicy                       可按 network、delete 能力收紧权限

【内核侧】运行时消费工具调用
└─ runToolBatch()                   依次取 Session.remaining 中的调用
   ├─ ask_user                      提问，可挂起等用户回答
   ├─ 需要审批                      ScopedTools.prepare() → waitForApproval()
   │  └─ 收到决定                   decide() 拒绝或转入 executeApproved()
   ├─ 可以执行                      executeBuiltinOrHost()
   │  ├─ search_tools / expand_tool / spawn_agent 等内置分支
   │  └─ 注册工具                   ScopedTools.execute()
   └─ recordResult()                记录工具结果，供后续模型轮次读取

【内核侧】注册工具的执行入口
└─ ScopedTools                      runtime 拿到的工具接口
   ├─ has() / visible() / permission()         检查发现范围、模型可见定义、权限
   ├─ search() / list() / searchPage()         查找工具，后两项可选
   ├─ execute() / executeApproved()            普通执行和已批准执行进入内部 dispatch()
   │  ├─ handler                              执行业务逻辑
   │  └─ OperationContext.invoke()            工具内部调用另一个获准工具
   ├─ prepare()                               按名字找到工具自己的预览实现
   │  └─ GuardedTool                          工具作者实现 prepare()、executeApproved()
   └─ checkOutcome()                          核实中断操作的结果
```

以写文件为例，runtime 的 `prepare(name, ...)` 知道“要问哪个工具”，文件工具的 `prepare(args, ...)` 知道“具体会改什么”。目前名为 `dispatch()` 的执行分发函数位于注册表的 `scope()` 内部。[注册表](../src/tools/registry.ts) · [工具契约](../src/interfaces/tools.ts) · [批次调度](../src/runtime/tool-batch.ts) · [审批恢复](../src/runtime/approval.ts)

## 5. MCP：同一套工具系统的两个方向

```text
【内核侧】Smith 调用外部工具
└─ registerMcpTools(registry, namespace, client, ...)
   ├─ McpToolClient.listTools()     获取工具名、说明和输入 schema
   ├─ McpCatalogOptions             可提供参数校验器、分类、连接信号及 guardFor()
   ├─ ToolRegistry.registerCatalog() 把适配好的工具装进同一个注册表
   └─ 普通 handler 被调用时         校验参数 → client.callTool() → 转成 Smith 的 Result

【内核侧】外部通过 MCP 调用 Smith
└─ McpSessionHost                   宿主指定允许的会话和能力
   ├─ capabilities                 run / resume
   └─ open(signal)                 提供 run(input)、resume(callId, answers)
```

普通 MCP 工具配为 `ask` 时展示工具名和参数。提供 guard 后，审批还可绑定到具体资源版本。远端能力由客户端标记，缺省为 `network`；删除能力依赖接入方标记 `delete`。[MCP 接口](../src/interfaces/mcp.ts) · [导入远端工具](../src/tools/mcp.ts) · [对外提供会话](../src/tools/mcp-host.ts)

## 6. 会话、存储与恢复：关掉页面后靠什么继续

```text
【内核侧】SessionManager                       宿主管理会话目录和用户操作
├─ create() / list() / get() / rename() / delete()
├─ setProject() / setModel() / applyPrompt()
├─ getHistoryWindow()                  读取近期历史及轮步统计，按需向前扩展
└─ getHistory() / addMessages() / deleteMessage() / clearMessages()

【内核侧】SessionStore                         runtime 读写会话快照
├─ load() / save()                   完整读写；分页实现可只读写近期历史
├─ ownership.runExclusive()          协调同一会话的执行权
├─ inputQueue                        保存、领取待处理输入
└─ Session                           恢复所需的状态
   ├─ prompt / history / expanded    对话内容及已展开的工具
   ├─ taskId / rounds / remaining    当前任务、已用轮次、待办调用
   ├─ pending / approval / inFlight  等回答、等批准、已派发调用三个互斥位置
   └─ operationId / pendingOperations  核实中断操作所需的信息

【内核侧】存储实现
├─ MemorySessions / StoredSessions   内存会话 / 持久会话
└─ IStorage.get() / set() / remove() 底层 JSON 键值接口
   └─ MemoryStorage / IndexedDBStorage / SQLiteStorage 等驱动
```

`sessionId` 找到整段会话，`taskId` 找到其中一项任务，`approvalId` 找到一次待确认决定，`operationId` 用来核实一次执行是否生效。这几个 ID 支撑不同的恢复动作。[会话契约](../src/interfaces/session.ts) · [会话仓库](../src/session/store.ts) · [操作恢复](../src/runtime/operations.ts) · [存储契约](../src/interfaces/storage.ts)

## 7. 项目、工作区与文件：工具通过哪条路径碰到文件

```text
【内核侧】ProjectManager                         项目生命周期、项目持有的目录挂载
├─ create() / archive() / restore()     创建、归档和恢复项目
└─ attach() / detach() / setDefaultMount()
【内核侧】SessionManager.workspaces               当前会话可访问的项目目录和会话目录
├─ attach() / update() / detach()       管理会话直接关联的挂载
├─ snapshot()                          在任务开始时捕获 ToolScope
└─ withMount(scope, mountId, access, …) 在执行时检查目标及读写范围
   └─ WorkspaceFiles                   宿主提供文件访问实现
      ├─ readText() / writeText()       读取正文和版本，按预期版本写入
      ├─ listDirectory()               实现支持时可浏览目录
      └─ Node / Tauri / 浏览器目录 / 存储驱动实现
```

对带挂载范围的文件工具，允许 agent 调用 `write_file` 和允许它写入某个目录是两次独立检查。工具注册表负责前者，挂载和文件实现负责后者。[项目接口](../src/interfaces/project.ts) · [会话挂载](../src/session/workspaces.ts) · [文件契约](../src/interfaces/workspace.ts) · [文件工具](../src/tools/workspace.ts)

## 8. 多 Agent、事件与配置：宿主可以装配哪些协作对象

```text
【内核侧】Orchestrator                            宿主启用委派时装配
├─ delegation(parent, roles, ...)        生成父 Agent 能使用的 Delegation
│  ├─ roles / spawn() / answer()         列出角色、委派任务、委派回答
│  └─ 子任务                             收窄授权 → Smith.open() → 回传 AgentReport
└─ discuss()                            组织多个角色参与讨论

【内核侧】EventBus
├─ emit()                               发布模型、工具、会话等事件
└─ subscribe() / subscribeStandard()    订阅原始及标准化事件，供界面、日志使用

【内核侧】配置与预设
├─ ConfigManager.get() / set() / remove()         通用配置
├─ ProviderManager.list() / get(providerId) / remove(providerId, options?)     查询和删除服务商配置
│  ├─ test() / save() / importExisting()          测试、按变更保存、离线导入
│  ├─ discoverModels()                            查询远端候选模型，不写入目录
│  ├─ bind()                                      按连接与模型 ID 生成运行时绑定
│  └─ setDefault() / getDefault()                 管理默认模型选择
└─ PromptManager.create() / update() / setDefault()  管理提示词模板
```

[委派实现](../src/orchestration/orchestrator.ts) · [事件总线](../src/core/events.ts) · [服务商管理](../src/config/providers.ts) · [提示词管理](../src/config/prompts.ts)

## 对现有设计的判断

**整体分工合理。** 会话可以跨控制器恢复，模型可以按会话选择，文件访问可以随宿主替换。这三种变化分别落在 SessionStore、ModelBinding、WorkspaceFiles 上。工具侧也有实际收益：从本地 handler 换成 MCP 调用，模型轮次与工具批次仍沿用原来的入口。

**审批分为两种。** 普通工具确认工具名和本次参数，执行时重新检查授权、注册实例和参数。受控工具通过 guard 生成预览并核对目标版本。替换普通工具或重新建立 MCP 连接后，待处理的旧批准需要重新确认。

**任务完成和队列空闲是两个时间点。** `run(input)` 返回本次任务结果，后续排队任务可以继续执行。宿主要等到队列本轮消费结束时，显式等待 `inputQueue.drain()`。遇到待回答或待审批时，未执行的输入继续排队。

## 9. 宿主复用的权限、连接与协作入口

```text
【内核侧】Smith
├─ ToolPermissions(defaults)            给已开放的工具动态设置权限
│  ├─ get(name) / set(name, permission) 即时读取、修改，传 null 恢复默认
│  └─ reset()                           清除当前覆盖项
├─ McpConnections                       管理服务与注册表的关系
│  ├─ attach() / detach()               装入或撤下某个注册表的远端目录
│  ├─ connect() / disconnect()          按服务名发现工具，取消请求并回收连接
│  └─ grantsFor() / permissions()       合并本地授权与连接级权限
├─ openMcpHttp()                        可选的 Streamable HTTP 客户端适配器
└─ AgentTeam                            只执行单层委派的角色配置
   ├─ save() / list() / remove()        管理角色、提示词、模型预算和只读范围
   └─ delegation()                      使用父会话的模型，临时子会话只交回报告

【Web 侧】AgentSettings                  保存浏览器偏好，响应其他标签页的修改
├─ 工具权限                              当前浏览器的本地工具配置
├─ MCP 服务                              地址可保存，令牌和授权只跟随本次连接
└─ 协作角色                              编辑角色并查看主对话中的报告
```

宿主以 `ToolGrants` 提供可配置范围。未开放的工具以及宿主明确禁止的项不会因用户偏好获得授权。普通 MCP 连接从逐次审批开始，断开即撤下工具。宿主可以用自己的 `McpToolClient` 替换 HTTP 适配器。

角色默认只接收委派任务。开启工作区读取后，仍只开放父任务允许直接使用的目录列表和文件读取工具。角色不能代替父任务确认审批。每个委派实例最多同时运行两个子任务，允许八项排队。修改或移除角色后，旧实例不能给该角色增权。
