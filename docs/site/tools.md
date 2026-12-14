# 工具与权限

> **通俗解释**：工具让模型能做实际工作。宿主决定模型能看见和使用哪些工具，敏感操作还可以先交给人确认。

工具作者负责描述参数和实现执行逻辑，宿主负责注册和授权，运行时只拿到当前会话的 `ScopedTools`。例如，同一个注册表可以给一个会话授予文件读取能力，给另一个会话授予需要审批的写入能力。

## 注册、发现与执行

> **通俗解释**：先把工具登记好、设好权限，模型才可以按名字请求使用。

| 接口 | 调用关系与约束 |
| --- | --- |
| `ToolRegistry.register` | 宿主注册名称、描述、参数 schema 和处理函数。注册表校验模型传入的参数 |
| `ToolGrants.get(name, registrationId?)` | 宿主按名称或绑定的安装实例返回授权。可见性为 resident、discoverable 或 internal；执行权限为 allow、ask 或 deny |
| `ToolRegistry.scope(grants, policy)` | 生成 `ScopedTools`，供运行时列举、发现和调用工具。网络、删除能力还受会话策略约束 |
| `OperationContext` | 处理函数通过 `operationId` 识别副作用，通过 `execution` 获取会话和任务范围；`invoke` 用于授权范围内的嵌套调用 |

## 调用确认与变更审批

本地普通工具和 MCP 工具配置为 `ask` 时，运行时先展示工具名和 JSON 参数。批准后会核对工具注册实例、执行范围和参数，再通过普通执行路径调用工具。重新注册或重连后需重新确认。参数确认只约束调用内容，资源版本由下面的受控工具核对。

## 写入审批

> **通俗解释**：修改文件这类有副作用的操作，可以先展示预览。用户批准后，内核再检查目标没变并执行。

想观察工具真正写入的时机，可以运行[审批示例](./approval-walkthrough)。它在两次确认之间修改目标版本，让旧预览失效。

1. 宿主用 `registerGuarded` 注册 `GuardedTool<A, R>`。它的 `prepare(args, signal, execution?)` 只读，返回 `{ preview, preconditionToken }`。
2. 运行时保存审批 ID、调用和预览。宿主显示 `waiting_approval`，把用户决定交给同一 `approvalId`。
3. `executeApproved(args, expectedToken, signal, reportProgress, context)` 在提交时原子核对预览对应的状态。状态过期应返回 409。若宿主声明跨重启可用的审批绑定，目标或审批语义变化时必须更改其修订标识。
4. 中断后，用 `registerOutcomeCheck` 注册的核实逻辑区分 `completed`、`not_completed` 和 `unknown`。结果未知时应交由宿主判断，自动重发可能让副作用执行两次。

[工具注册与契约](https://github.com/shalom-lab/Smith/blob/83b3636/src/tools/registry.ts) · [审批测试](https://github.com/shalom-lab/Smith/blob/83b3636/tests/approval.ts)

## 随内核提供的工具

> **通俗解释**：这些是 Smith 已经附带的工具能力，宿主可按需注册。

| 工具组 | 状态与用途 |
| --- | --- |
| 计划 | `PlanStore` 按会话和执行 ID 保存带版本的步骤。步骤状态为 pending、in_progress、completed；更新已有计划时核对版本 |
| 历史与笔记 | 历史工具查询已有消息，笔记工具显式存取当前会话的笔记 |
| 文件 | 单工作区工具绑定一个文件接口；项目工具还要核对任务可访问的目录与权限 |
| MCP | 宿主装配 MCP 连接，将远端工具目录接入注册表，再经同一套授权与作用域调用 |

[计划工具](https://github.com/shalom-lab/Smith/blob/83b3636/src/tools/plan.ts) · [历史](https://github.com/shalom-lab/Smith/blob/83b3636/src/tools/history.ts) · [笔记](https://github.com/shalom-lab/Smith/blob/83b3636/src/tools/notes.ts) · [MCP 接入](https://github.com/shalom-lab/Smith/blob/83b3636/src/tools/mcp-host.ts)

### 计划怎样更新

> **通俗解释**：计划像一张有版本号的待办单。修改前先读最新版本，避免两个执行者互相覆盖进度。

宿主通过 `registerPlanTool(registry, plans)` 安装工具。`plan` 的作用域来自本次工具执行；模型只提交命令。先发送 `{"action":"read"}`，新任务得到 `{"version":0,"steps":[]}`。随后用读到的版本提交完整步骤列表。

```json
{
  "action": "replace",
  "expectedVersion": 0,
  "steps": [
    { "description": "读取草稿", "status": "completed" },
    { "description": "核对标题并申请写入", "status": "in_progress" }
  ]
}
```

写入成功后版本变为 1。如果另一个执行者已更新同一计划，旧版本返回 409，需要重新读取再合并。计划步骤描述工作进度；外部文件是否真的写入，要核对文件工具的执行回执。

### 什么时候读历史，什么时候存笔记

> **通俗解释**：找以前说过什么就搜索历史；要长期记住一个确定的决定，就保存成笔记。

要找「用户最早怎么描述这个需求」，先用 `search_history` 取匹配项，再将消息 ID 交给 `read_message`。要保留「这份报告统一使用哪个标题」这样的明确决定，可以通过 `save_note` 追加带标题的会话笔记。之后用 `list_notes` 分页找笔记 ID，再用 `read_note` 读取正文。在当前会话查不到该笔记会返回 404。

### MCP 的两个方向

> **通俗解释**：Smith 可以借用外部工具，也可以把当前会话能力提供给外部程序。宿主仍决定开放哪些权限。

| 需求 | 宿主如何接入 | 谁决定权限 |
| --- | --- | --- |
| 让 Smith 调用外部工具 | `registerMcpTools(registry, namespace, client, signal)` 从客户端读取工具目录，成功后返回注册名列表 | 宿主指定工具类别、能力和会话授权；远端服务提供参数描述 |
| 让外部客户端调用 Smith | `createMcpSessionTools({ open, capabilities })` 将已绑定的会话暴露为 `smith_run`、`smith_resume` 中获准的部分 | 宿主的 `open(signal)` 选择会话和授权。客户端不能借请求参数改成另一段会话 |

例如，只开放 `resume` 的宿主可以接收外部的提问答案。若执行随后进入等待审批，客户端收到等待结果，批准写入仍由绑定该会话的宿主处理。[导入外部工具](https://github.com/shalom-lab/Smith/blob/83b3636/src/tools/mcp.ts) · [导出会话能力测试](https://github.com/shalom-lab/Smith/blob/83b3636/tests/mcp-host.ts)
