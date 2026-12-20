# Smith Agent 全局对象树

[宿主装配指南](宿主装配指南.md)列出每项能力的依赖和旧版升级步骤。

```text
Smith
├─ EventBus                     内核事件与宿主事件
├─ ToolRegistry                 共享工具定义、分类与注册身份
├─ SessionStore                 持久化快照、输入队列和历史分页
│  └─ SessionLock               协调多个会话控制器
└─ open(session)
   └─ AgentRuntime              一次打开的会话控制器
      ├─ context                上下文预览和实际用量
      ├─ send / enqueue / drain 输入与任务调度
      ├─ command                审批、回答、停止与恢复
      └─ TaskCheckpoint         当前任务、模型路由、授权范围与挂起原因
         ├─ modelStep           构建上下文并请求模型
         └─ executePending      调用工具，记录结果或挂起
```

## 一条消息经过哪些对象

1. [Smith](../src/smith.ts) 连接模型、工具和会话仓库。[控制器](../src/kernel/runtime/agent.ts) 提交输入并取得会话执行锁。
2. [任务循环](../src/kernel/runtime/runner.ts) 取得本次任务绑定的模型路由和工作区范围。在一次提交中取走消息、追加历史、创建检查点。
3. [模型步骤](../src/kernel/runtime/step.ts) 读取当前可见工具与历史窗口。[工具分发器](../src/kernel/tools/dispatch.ts) 检查参数、授权和审批凭据。
4. [命令处理](../src/kernel/runtime/commands.ts) 校验挂起原因。审批与回答只用于匹配的调用。进程意外退出时，通过 [操作核实](../src/kernel/runtime/operations.ts) 检查外部副作用。

## 工具从哪里来，谁负责执行

```text
宿主
├─ defineTool              提供 Schema 与业务实现
├─ ToolPermissions         保存授权偏好，liveAccess 应用动态变更
└─ MCP 客户端              提供远端目录和调用方式

Smith 内核
├─ ToolRegistry            register / registerGroup / unregister / list / describe
│  ├─ access               根据分类、名称和能力限制生成 ToolAccess
│  └─ dispatcher           用 ToolAccess 创建 ToolDispatcher
├─ ToolDispatcher          发现、校验、预览、复核、执行、核实结果
└─ AgentRuntime            批次顺序、状态持久化、审批命令、取消与恢复
```

`execute` 足以支持需要用户确认参数的操作。需要原子核对目标条件时提供 `prepare` 和 `executeApproved`。授权由宿主配置，工具作者无需弹窗。[完整工具契约](site/tools.md)

## 哪些状态由宿主管理

[会话目录](../src/session/manager.ts) 保存标题、归档、置顶、模型选择和项目关联。[项目](../src/project/manager.ts) 与 [会话工作区](../src/session/workspaces.ts) 共同确定挂载权限。宿主决定工具注册、用户授权、模型凭据和平台驱动。CLI 的 [命令解析](../examples/cli-slash.ts) 在发送消息前完成。
