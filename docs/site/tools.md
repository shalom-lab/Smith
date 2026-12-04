# 工具与权限

工具作者负责描述参数和实现执行逻辑，宿主负责注册和授权，运行时只拿到当前会话的 `ScopedTools`。例如，同一个注册表可以给一个会话授予文件读取能力，给另一个会话授予需要审批的写入能力。

## 注册、发现与执行

| 接口 | 调用关系与约束 |
| --- | --- |
| `ToolRegistry.register` | 宿主注册名称、描述、参数 schema 和处理函数。注册表校验模型传入的参数 |
| `ToolGrants.get(name, registrationId?)` | 宿主按名称或绑定的安装实例返回授权。可见性为 resident、discoverable 或 internal；执行权限为 allow、ask 或 deny |
| `ToolRegistry.scope(grants, policy)` | 生成 `ScopedTools`，供运行时列举、发现和调用工具。网络、删除能力还受会话策略约束 |
| `OperationContext` | 处理函数通过 `operationId` 识别副作用，通过 `execution` 获取会话和任务范围；`invoke` 用于授权范围内的嵌套调用 |

## 写入审批

1. 宿主用 `registerGuarded` 注册 `GuardedTool<A, R>`。它的 `prepare(args, signal, execution?)` 只读，返回 `{ preview, preconditionToken }`。
2. 运行时保存审批 ID、调用和预览。宿主显示 `waiting_approval`，把用户决定交给同一 `approvalId`。
3. `executeApproved(args, expectedToken, signal, reportProgress, context)` 在提交时原子核对预览对应的状态。状态过期应返回 409。若宿主声明跨重启可用的审批绑定，目标或审批语义变化时必须更改其修订标识。
4. 中断后，用 `registerOutcomeCheck` 注册的核实逻辑区分 `completed`、`not_completed` 和 `unknown`。结果未知时应交由宿主判断，自动重发可能让副作用执行两次。

[工具注册与契约](https://github.com/shalom-lab/Smith/blob/83b3636/src/tools/registry.ts) · [审批测试](https://github.com/shalom-lab/Smith/blob/83b3636/tests/approval.ts)

## 随内核提供的工具

| 工具组 | 状态与用途 |
| --- | --- |
| 计划 | `PlanStore` 按会话和执行 ID 保存带版本的步骤。步骤状态为 pending、in_progress、completed；更新已有计划时核对版本 |
| 历史与笔记 | 历史工具查询已有消息，笔记工具显式存取当前会话的笔记 |
| 文件 | 单工作区工具绑定一个文件接口；项目工具还要核对任务可访问的目录与权限 |
| MCP | 宿主装配 MCP 连接，将远端工具目录接入注册表，再经同一套授权与作用域调用 |

[计划工具](https://github.com/shalom-lab/Smith/blob/83b3636/src/tools/plan.ts) · [历史](https://github.com/shalom-lab/Smith/blob/83b3636/src/tools/history.ts) · [笔记](https://github.com/shalom-lab/Smith/blob/83b3636/src/tools/notes.ts) · [MCP 接入](https://github.com/shalom-lab/Smith/blob/83b3636/src/tools/mcp-host.ts)
