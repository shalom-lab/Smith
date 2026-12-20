# 工具与权限

> **通俗解释**：工具让模型能做实际工作。宿主决定模型能看见和使用哪些工具，有副作用的操作还可以先交给人确认。

工具作者写一份定义，宿主注册并授权，运行时只拿到这个会话的分发器。例如，同一个注册表可以给一个会话授予文件读取，给另一个会话授予需要审批的写入。

## 一个工具就是一份定义

`ToolDefinition` 统一描述本地、内置和 MCP 工具。宿主用 `registry.register(def)` 单独安装，或用 `registry.registerGroup({ tools, category })` 原子安装。组内任一项失败，整组不生效。成功后调用 `result.data.dispose()` 可卸载这次安装。

| 字段 | 必需 | 含义 |
| --- | --- | --- |
| `name`、`description` | 是 | 工具名和给模型看的用途说明 |
| `inputSchema` | 是 | Zod 参数校验与规范化。校验失败时不会弹出审批 |
| `wireSchema` | 否 | 发给模型的 JSON Schema。默认从 `inputSchema` 生成，MCP 转交远端声明 |
| `title`、`outputSchema` | 否 | 界面名称和成功结果校验。失败结果保留原错误 |
| `category` | 否 | 功能分类，用于展示和按分类授权 |
| `capabilities` | 否 | 能力声明（`network`、`delete`），宿主可以按能力整体禁止 |
| `readOnly` | 否 | 不改变任何外部状态。只读调用可以并行，停止后不需要核实 |
| `idempotent` | 否 | 重复执行和执行一次效果相同 |
| `timeoutMs` | 否 | 超时时间，由分发器统一实施 |
| `execute` | 二选一 | 执行校验后的参数。授权为 `ask` 时由内核生成参数预览 |
| `prepare` 加 `executeApproved` | 二选一 | 返回 `preview` 与 `preconditionToken`，执行时原子核对预览条件 |
| `revision` | 否 | 稳定的实现和资源版本。缺省时审批只绑定本次注册 |
| `checkOutcome` | 否 | 停止或崩溃后，按 `operationId` 核实某次调用是否已经生效 |
| `receipt` | 否 | 旧轮放不进窗口时留下的短纸条。同步函数，只看这次参数和结果；不提供时只留工具名、成败和错误码 |

两条硬规则，注册时检查：

- `execute` 与 `prepare` 加 `executeApproved` 互斥。
- 有副作用的工具（没有声明 `readOnly`）必须声明 `idempotent` 或实现 `checkOutcome`。

```ts
const installed = registry.register({
  name: "text_stats", description: "统计文本的字符数", readOnly: true,
  inputSchema: z.strictObject({ text: z.string() }), outputSchema: z.number(),
  execute: ({ text }) => success(Array.from(text).length)
})
if (!installed.ok) throw new Error(installed.msg)
```

`registerGroup` 可以一次安装输入类型不同的工具。需要在编译时逐项检查返回值时，用 `ToolDefinition` 给独立定义标注输入和输出类型。运行时分发器对单独和批量安装的工具执行相同的校验。

`fileTools`、`historyTools` 和 `memoryTools` 等函数提供领域定义。工具通过 `ToolContext` 读取任务、取消信号、`operationId` 和网络限制，并用 `reportProgress(text)` 报告进度。`prepare` 只接收预览上下文。业务逻辑需要复用时抽成共享函数。

历史始终保存完整的参数和结果。当前任务里的调用和结果原样发给模型。已经结束的旧工具轮放不下时，内核向工具要 `receipt`：文件工具只留路径、版本和目录 ID，不留正文。纸条为空、抛错或超过 512 字时，改留工具名、成败和错误码。模型需要全文时用 `search_history` 或 `read_file` 回读。

## 授权：三个概念

| 概念 | 是什么 |
| --- | --- |
| `ToolRegistry` | 目录：系统里装了哪些工具。宿主注册 |
| `ToolAccess` | 某个会话或角色的授权数据：各工具的可见性和权限，以及联网和删除策略。纯数据，由 `registry.access(rules, policy)` 构建 |
| `ToolDispatcher` | 由 `registry.dispatcher(access, local)` 创建，是运行时唯一接触的工具对象 |

`ToolPermissions` 管理宿主偏好，`liveAccess(registry, permissions)` 将偏好绑定到当前注册。`registry.list(category?)` 和 `registry.describe(name)` 返回标题、只读属性、能力和 `approvalKind`。其中 `invocation` 表示确认参数，`conditional` 表示还要核对目标条件。两者都支持 `ask`。

授权规则可以按分类或按工具名写，按名称的规则优先：

```ts
const tools = registry.access({
  categories: { file: "discoverable" },
  tools: { read_file: "resident", write_file: { visibility: "resident", permission: "ask" } }
}, { allowNetwork: false, allowDelete: false })
if (!tools.ok) throw new Error(tools.msg)
smith.open({ sessionId, systemPrompt, tools: tools.data })
```

可见性有两档：**常驻**（每次请求都把定义发给模型）和**可发现**（默认不发，模型用 `search_tools` 搜到后再用 `expand_tool` 展开，之后这个任务的请求都带上它）。权限有三档：允许、询问、拒绝。`ToolAccess` 里每个工具都带着构建时的 `registrationId`，工具被撤销或重新注册后旧授权自动失效，宿主按原规则重建即可。

编排器给子 Agent 收窄权限时用 `narrowAccess(parent, child)` 生成更窄的 `ToolAccess`，再创建新的分发器。分发器本身没有状态，已展开的工具、授权范围这类任务级状态随 `DispatchContext` 传入。

## 审批策略与预览内容

| 工具提供的能力 | 授权为允许 | 授权为询问 | 授权为拒绝 |
| --- | --- | --- | --- |
| `execute` | 执行 | 展示校验后的参数，批准后执行 | 不开放 |
| `prepare` 加 `executeApproved` | 生成预览，核对条件后执行 | 展示预览，批准后重新核对条件并执行 | 不开放 |

审批凭据绑定工具名、来源、版本、任务、操作 ID、授权范围和校验后的参数。重新分发时先复核，目标版本改变或 `executeApproved` 返回 `TOOL_ERRORS.stalePreview` 时重新预览。拒绝后仅记录参数指纹，同一任务内重复请求等价参数不会再弹窗。

`remember: true` 在复核和执行成功后生效。规则绑定本次工具版本、挂载点和授权范围，不能越过拒绝。更换工具或变更授权后需要重新确认。[给工具接入审批](./approval-walkthrough)

## 一次调用的流程

运行时每次只调用分发器的 `dispatch(call, ctx)`，分发器按固定顺序处理：

1. **查找**：按名字找到定义，确认本任务可见（常驻或已展开）。工具已被撤销时返回 410。
2. **校验参数**：用定义里的 schema 校验。
3. **决定**：由 `ToolAccess` 和会话规则给出拒绝、允许或询问。
4. `ask` 且没有匹配的规则时，返回 `{ kind: "approval", preview }` 供运行时挂起。允许执行后才发出 `tool_start` 并调用实现。
5. 检查 `Result`、可选的 `outputSchema` 和结果大小。成功结果不符合输出约定时返回 422。

工具可以返回 `{ suspend: ask }` 请求等用户回答，分发器把它转为 `{ kind: "suspend" }`，运行时据此挂起任务。运行时不认识任何具体的工具名。

## 错误码

分发器自己产生的错误码固定在 `TOOL_ERRORS` 里，工具自己的失败原样透传：

| 错误码 | 含义 |
| --- | --- |
| 403 `notGranted` | 没有授权、被拒绝、能力被策略禁止，或不在当前可见范围 |
| 400 `invalidArgs` | 参数没有通过 schema 校验 |
| 409 `stalePreview` | 需重新预览：提交时状态和预览时不一致 |
| 408 `timeout` | 超过 `timeoutMs` |
| 499 `cancelled` | 任务被停止 |
| 410 `revoked` | 授权后工具被撤销或重新注册，例如 MCP 断线 |
| 500 `failed` | 工具抛出异常，或结果不是 JSON 数据 |

## 同一步里的多个调用

- 开头连续的只读调用并行执行。
- 有副作用的调用按模型给出的顺序逐个执行，执行前先记账。
- 写进历史的结果顺序与模型给出的调用顺序一致，与完成先后无关。

## 内置工具

| 工具 | 谁提供 | 作用 |
| --- | --- | --- |
| `search_tools`、`expand_tool` | 分发器，有可发现工具且未关闭 `allowToolDiscovery` 时出现 | 搜索和展开可发现的工具 |
| `ask_user` | 运行时，`allowAskUser` 不为 `false` 时出现 | 返回挂起结果，让任务等用户回答；有委派时也可以转给角色回答 |
| `spawn_agent` | 运行时，有委派且有获准角色时出现 | 委派子任务。子会话 ID 由父调用的 `operationId` 推出，`checkOutcome` 据此核实子任务 |
| `report_status` | 宿主注册 `reportStatusTool` | 向界面报告一句进度 |

## MCP

> **通俗解释**：Smith 可以借用外部工具，也可以把当前会话能力提供给外部程序。宿主仍决定开放哪些权限。

| 需求 | 宿主如何接入 | 谁决定权限 |
| --- | --- | --- |
| 让 Smith 调用外部工具 | `registerMcpTools(registry, namespace, client, signal, options)` 读取远端目录，转成工具定义后整批注册，返回注册名列表 | 宿主指定分类（`categoryFor`）、能力（`client.capabilities`）、审批（`approvalFor`）和会话授权；远端只提供参数描述 |
| 让外部客户端调用 Smith | `createMcpSessionTools({ open, capabilities })` 把已绑定的会话暴露为 `smith_send`、`smith_answer` 中获准的部分 | 宿主的 `open(signal)` 选择会话和授权，客户端不能借参数换成另一段会话 |

- 远端工具默认标记为联网能力；声明 `readOnlyHint` 的按只读处理，声明 `idempotentHint` 的按幂等处理，其余工具停止后无法核实，`checkOutcome` 返回结果未知。
- 远端参数 schema 只接受能完整校验的关键字，否则要求宿主提供 `compileSchema`。
- 传入 `connectionSignal` 时，连接结束就整批撤下这批工具，已构建的授权随之失效。

## 计划、历史与记忆

`planTool(plans)` 按会话和任务保存带版本的步骤。先发送 `{"action":"read"}`，新任务得到 `{"version":0,"steps":[]}`，再用读到的版本提交完整步骤列表：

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

另一个执行者已更新同一计划时，旧版本返回 409，需要重新读取再合并。

用 `search_history` 查找过去的消息，按消息 ID 调用 `read_message`。需要保留明确的决定时，宿主可以装配 `memory: { store }`，按需开放 `search_memory`、`save_memory` 和 `delete_memory`。

## 源码位置

| 文件 | 职责 |
| --- | --- |
| `src/kernel/tools/definition.ts` | 注册前检查工具定义 |
| `src/kernel/tools/registry.ts` | 目录：注册、注销、断线撤销、注册 ID |
| `src/kernel/tools/access.ts` | 授权构建、`narrowAccess` 与规则判断 |
| `src/kernel/tools/dispatch.ts` | 一次调用的完整流程 |
| `src/kernel/tools/approval.ts` | 审批凭据的签发与校验、"不再询问"规则 |
| `src/kernel/tools/discovery.ts` | `search_tools` 与 `expand_tool` |
| `src/kernel/tools/results.ts` | 结果、预览、核实结果的格式检查 |
| `src/kernel/tools/builtins/` | `ask_user`、`spawn_agent`、`report_status` |
| `src/workspace/tools.ts`、`src/session/tools/`、`src/project/tools.ts`、`src/host/*/tools.ts` | 领域工具 |
| `src/adapters/mcp/` | MCP 两个方向的适配器 |
