# 工具与权限

> **通俗解释**：工具让模型能做实际工作。宿主决定模型能看见和使用哪些工具，有副作用的操作还可以先交给人确认。

工具作者写一份定义，宿主注册并授权，运行时只拿到这个会话的分发器。例如，同一个注册表可以给一个会话授予文件读取，给另一个会话授予需要审批的写入。

## 一个工具就是一份定义

所有工具都用 `defineTool` 定义、用 `registry.registerAll` 注册，区别只在定义里填了哪些字段。

| 字段 | 必需 | 含义 |
| --- | --- | --- |
| `name`、`description` | 是 | 工具名和给模型看的用途说明 |
| `input` | 是 | 参数的 zod schema，本地工具和 MCP 工具走同一套校验 |
| `inputSchema` | 否 | 给模型看的 JSON Schema，默认由 `input` 生成；MCP 工具用它原样转交远端声明 |
| `category` | 否 | 功能分类，用于展示和按分类授权 |
| `capabilities` | 否 | 能力声明（`network`、`delete`），宿主可以按能力整体禁止 |
| `readOnly` | 否 | 不改变任何外部状态。只读调用可以并行，停止后不需要核实 |
| `idempotent` | 否 | 重复执行和执行一次效果相同 |
| `timeoutMs` | 否 | 超时时间，由分发器统一实施 |
| `run` | 二选一 | 直接执行 |
| `prepare` 加 `commit` | 二选一 | 先只读地生成预览和 token，提交时核对 token 再写入 |
| `approvalId` | 否 | 跨重启有效的审批标识。不提供时审批绑定到本次注册，重启后旧审批失效 |
| `checkOutcome` | 否 | 停止或崩溃后，按 `operationId` 核实某次调用是否已经生效 |
| `receipt` | 否 | 旧轮放不进窗口时留下的短纸条。同步函数，只看这次参数和结果；不提供时只留工具名、成败和错误码 |

两条硬规则，注册时检查：

- `run` 和 `prepare` 加 `commit` 只能二选一，类型上也互斥。
- 有副作用的工具（没有声明 `readOnly`）必须声明 `idempotent` 或实现 `checkOutcome`。

```ts
const stats = defineTool({
  name: "text_stats", description: "统计文本的字符数", readOnly: true,
  input: z.strictObject({ text: z.string() }),
  run: async ({ text }) => success(Array.from(text).length)
})
registry.registerAll([stats, ...fileTools(files, "notes")])
```

领域模块导出返回定义数组的函数，例如 `fileTools`、`noteTools`、`historyTools`、`planTool`、`sessionFileTools`、`projectFileTools`、`promptPresetTools`、`modelCatalogTool`、`diagnosticsTool`，宿主拿到后自己注册。工具运行时拿到的 `ToolContext` 只有取消信号、`operationId`、所属任务 `task` 和进度回调 `progress`；工具不能调用别的工具，复用逻辑时直接调用共享函数。

历史始终保存完整的参数和结果。当前任务里的调用和结果原样发给模型。已经结束的旧工具轮放不下时，内核向工具要 `receipt`：文件工具只留路径、版本和目录 ID，不留正文。纸条为空、抛错或超过 512 字时，改留工具名、成败和错误码。模型需要全文时用 `search_history` 或 `read_file` 回读。

## 授权：三个概念

| 概念 | 是什么 |
| --- | --- |
| `ToolRegistry` | 目录：系统里装了哪些工具。宿主注册 |
| `ToolAccess` | 某个会话或角色的授权数据：各工具的可见性和权限，以及联网和删除策略。纯数据，由 `registry.access(rules, policy)` 构建 |
| `ToolDispatcher` | 由 `registry.dispatcher(access, local)` 创建，是运行时唯一接触的工具对象 |

本地普通工具需要逐次确认参数时，使用 `confirmInvocation({ name, description, input, run, ... })` 注册。普通 MCP 工具自动提供参数预览。涉及文件版本等外部状态时，请定义自己的 `prepare` 与 `commit`。

授权规则可以按分类或按工具名写，按名称的规则优先：

```ts
const tools = registry.access({
  categories: { files: "discoverable" },
  tools: { read_file: "resident", write_file: { visibility: "resident", permission: "ask" } }
}, { allowNetwork: false, allowDelete: false })
smith.open({ sessionId, systemPrompt, tools: tools.data })
```

可见性有两档：**常驻**（每次请求都把定义发给模型）和**可发现**（默认不发，模型用 `search_tools` 搜到后再用 `expand_tool` 展开，之后这个任务的请求都带上它）。权限有三档：允许、询问、拒绝。`ToolAccess` 里每个工具都带着构建时的 `registrationId`，工具被撤销或重新注册后旧授权自动失效，宿主按原规则重建即可。

编排器给子 Agent 收窄权限时用 `narrowAccess(parent, child)` 生成更窄的 `ToolAccess`，再创建新的分发器。分发器本身没有状态，已展开的工具、授权范围这类任务级状态随 `DispatchContext` 传入。

## 审批：能不能由工具决定，要不要由授权决定

| 工具提供的能力 | 授权为允许 | 授权为询问 | 授权为拒绝 |
| --- | --- | --- | --- |
| 只有 `run` | 直接执行 | 不允许这样授权，构建授权时报错 | 不开放 |
| 有 `prepare` 加 `commit` | 先预览后提交，不停下等人 | 预览后挂起，等用户批准再提交 | 不开放 |

审批凭据绑定工具名、注册（或 `approvalId`）、所属任务和授权范围。批准时运行时带着凭据再分发一次：凭据对不上，或工具的 `commit` 返回 409（目标在审批期间变了），分发器会重新预览并再次挂起，不会提交过期的审批。

批准时可以选"本会话内不再询问"（`remember: true`），会在会话上记一条规则：工具名加目标挂载点。规则只能把"询问"放宽为"允许"，不能越过"拒绝"；项目授权版本变化或会话移出项目时自动失效。完整走一遍见[给工具接入审批](./approval-walkthrough)。

## 一次调用的流程

运行时每次只调用分发器的 `dispatch(call, ctx)`，分发器按固定顺序处理：

1. **查找**：按名字找到定义，确认本任务可见（常驻或已展开）。工具已被撤销时返回 410。
2. **校验参数**：用定义里的 schema 校验。
3. **决定**：由 `ToolAccess` 和会话规则给出拒绝、允许或询问。
4. **执行**：只有 `run` 的直接执行；有 `prepare` 加 `commit` 的先预览，允许时立即提交，询问时返回 `{ kind: "approval", preview }`。
5. **规范化结果**：检查格式，超过大小上限的结果截断。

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
| `search_tools`、`expand_tool` | 分发器，有可发现工具时出现 | 搜索和展开可发现的工具 |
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

## 计划、历史与笔记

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

要找"用户最早怎么描述这个需求"，先用 `search_history` 取匹配项，再把消息 ID 交给 `read_message`。要保留"这份报告统一使用哪个标题"这样明确的决定，用 `save_note` 追加带标题的笔记（先预览，按 `operationId` 写入，崩溃后可以核实）；之后用 `list_notes` 分页找笔记 ID，再用 `read_note` 读正文。

## 源码位置

| 文件 | 职责 |
| --- | --- |
| `src/kernel/tools/definition.ts` | `defineTool` 与定义检查 |
| `src/kernel/tools/registry.ts` | 目录：注册、注销、断线撤销、注册 ID |
| `src/kernel/tools/access.ts` | 授权构建、`narrowAccess` 与规则判断 |
| `src/kernel/tools/dispatch.ts` | 一次调用的完整流程 |
| `src/kernel/tools/approval.ts` | 审批凭据的签发与校验、"不再询问"规则 |
| `src/kernel/tools/discovery.ts` | `search_tools` 与 `expand_tool` |
| `src/kernel/tools/results.ts` | 结果、预览、核实结果的格式检查 |
| `src/kernel/tools/builtins/` | `ask_user`、`spawn_agent`、`report_status` |
| `src/workspace/tools.ts`、`src/session/tools/`、`src/project/tools.ts`、`src/host/*/tools.ts` | 领域工具 |
| `src/adapters/mcp/` | MCP 两个方向的适配器 |
