# Smith 内核架构图

先打开 [00 总图](00-smith.excalidraw)。每张分图标出了入口、主要流程、标识含义和对应源码。拖动分组可以调整布局，双击文字可以编辑说明。

- **跟踪一次对话**　01 宿主 → 02 任务 → 03 模型 → 04 服务商。需要工具时继续看 05 和 06。
- **定位保存与恢复问题**　08 会话 → 09 存储 → 02 任务。文件相关问题再看 10 和 11。
- **装配可选功能**　07 MCP、12 记忆、13 多 Agent、14 事件与配置、15 规划、16 Worker。

## 分图与源码

| 编号 | Excalidraw 文件 | 主要源码 |
| --- | --- | --- |
| 00 | [Smith 内核架构总览](00-smith.excalidraw) | [smith.ts](../../src/smith.ts) · [core.ts](../../src/core.ts) · [index.ts](../../src/index.ts) · [interfaces/tools.ts](../../src/interfaces/tools.ts) |
| 01 | [宿主如何装配 Smith](01-host.excalidraw) | [smith.ts](../../src/smith.ts) · [interfaces/runtime.ts](../../src/interfaces/runtime.ts) · [host/worker.ts](../../src/host/worker.ts) · [examples/cli-slash.ts](../../examples/cli-slash.ts) |
| 02 | [输入、排队和任务执行](02-runtime.excalidraw) | [kernel/runtime/agent.ts](../../src/kernel/runtime/agent.ts) · [kernel/runtime/runner.ts](../../src/kernel/runtime/runner.ts) · [kernel/runtime/step.ts](../../src/kernel/runtime/step.ts) · [session/store.ts](../../src/session/store.ts) |
| 03 | [上下文、模型请求与回复](03-model.excalidraw) | [kernel/runtime/model.ts](../../src/kernel/runtime/model.ts) · [kernel/runtime/context.ts](../../src/kernel/runtime/context.ts) · [kernel/model/context.ts](../../src/kernel/model/context.ts) · [adapters/openai/protocol.ts](../../src/adapters/openai/protocol.ts) |
| 04 | [服务商配置与模型选择](../provider-blueprint.excalidraw) | [host/config/providers.ts](../../src/host/config/providers.ts) · [interfaces/model.ts](../../src/interfaces/model.ts) · [host/config/provider-presets.ts](../../src/host/config/provider-presets.ts) · [adapters/openai/transport.ts](../../src/adapters/openai/transport.ts) |
| 05 | [工具注册、授权与执行](05-tools.excalidraw) | [kernel/tools/registry.ts](../../src/kernel/tools/registry.ts) · [kernel/tools/access.ts](../../src/kernel/tools/access.ts) · [kernel/tools/dispatch.ts](../../src/kernel/tools/dispatch.ts) · [interfaces/tools.ts](../../src/interfaces/tools.ts) |
| 06 | [提问、审批与中断恢复](06-approval.excalidraw) | [kernel/tools/approval.ts](../../src/kernel/tools/approval.ts) · [kernel/runtime/commands.ts](../../src/kernel/runtime/commands.ts) · [kernel/runtime/tool-calls.ts](../../src/kernel/runtime/tool-calls.ts) · [kernel/runtime/operations.ts](../../src/kernel/runtime/operations.ts) |
| 07 | [MCP 工具接入与会话开放](07-mcp.excalidraw) | [host/mcp-connections.ts](../../src/host/mcp-connections.ts) · [adapters/mcp/client.ts](../../src/adapters/mcp/client.ts) · [adapters/mcp-http.ts](../../src/adapters/mcp-http.ts) · [adapters/mcp/server.ts](../../src/adapters/mcp/server.ts) |
| 08 | [会话目录、历史与生命周期](08-sessions.excalidraw) | [session/manager.ts](../../src/session/manager.ts) · [session/history-reader.ts](../../src/session/history-reader.ts) · [kernel/session/status.ts](../../src/kernel/session/status.ts) · [session/store.ts](../../src/session/store.ts) |
| 09 | [存储契约、历史分页与检查点](09-storage.excalidraw) | [interfaces/storage.ts](../../src/interfaces/storage.ts) · [session/store.ts](../../src/session/store.ts) · [session/codec.ts](../../src/session/codec.ts) · [adapters/open-storage.ts](../../src/adapters/open-storage.ts) |
| 10 | [项目、成员会话与删除范围](10-projects.excalidraw) | [project/manager.ts](../../src/project/manager.ts) · [project/store.ts](../../src/project/store.ts) · [session/manager.ts](../../src/session/manager.ts) · [interfaces/project.ts](../../src/interfaces/project.ts) |
| 11 | [工作区、挂载与文件访问](11-workspaces.excalidraw) | [workspace/manager.ts](../../src/workspace/manager.ts) · [session/workspaces.ts](../../src/session/workspaces.ts) · [project/manager.ts](../../src/project/manager.ts) · [workspace/tools.ts](../../src/workspace/tools.ts) |
| 12 | [记忆范围、召回与后台提取](12-memory.excalidraw) | [kernel/memory/context.ts](../../src/kernel/memory/context.ts) · [kernel/memory/retrieval.ts](../../src/kernel/memory/retrieval.ts) · [kernel/memory/extraction.ts](../../src/kernel/memory/extraction.ts) · [session/memory.ts](../../src/session/memory.ts) |
| 13 | [角色授权、任务委派与回报](13-agents.excalidraw) | [host/orchestration/team.ts](../../src/host/orchestration/team.ts) · [host/orchestration/orchestrator.ts](../../src/host/orchestration/orchestrator.ts) · [interfaces/orchestration.ts](../../src/interfaces/orchestration.ts) |
| 14 | [事件、诊断与配置变更](14-events.excalidraw) | [kernel/events.ts](../../src/kernel/events.ts) · [host/logging/logger.ts](../../src/host/logging/logger.ts) · [host/config/settings.ts](../../src/host/config/settings.ts) · [host/config/prompts.ts](../../src/host/config/prompts.ts) |
| 15 | [规划模式与任务计划](15-plans.excalidraw) | [kernel/runtime/agent.ts](../../src/kernel/runtime/agent.ts) · [kernel/tools/registry.ts](../../src/kernel/tools/registry.ts) · [session/tools/plan.ts](../../src/session/tools/plan.ts) · [session/plan.ts](../../src/session/plan.ts) |
| 16 | [宿主命令与 Worker 通信](16-worker.excalidraw) | [examples/cli-slash.ts](../../examples/cli-slash.ts) · [host/worker.ts](../../src/host/worker.ts) · [interfaces/task.ts](../../src/interfaces/task.ts) · [kernel/runtime/agent.ts](../../src/kernel/runtime/agent.ts) |

## 常用标识速查

方法参数按所指对象命名。数据记录沿用 `id` 字段，取值时看所属对象。下面列出跨模块传递的对应关系。

| 参数或标识 | 从哪里取 | 用在哪里 |
| --- | --- | --- |
| `providerId` | `ProviderConfig.id` 或 `ProviderInfo.id` | 查询或移除已存连接。预设模板用 `ProviderPreset.id` |
| `modelId` | `ModelDefinition.id` | 模型请求和选择。用户别名保存在 `name` |
| `sessionId` | `SessionMeta.id` 或宿主提供的会话标识 | 打开对话、读写历史和队列 |
| `projectId` | `Project.id` | 会话归属与项目管理 |
| `workspaceId` | `WorkspaceRecord.id` | 识别底层文件空间 |
| `mountId` | `WorkspaceMount.id` | 指定项目或会话中的一条目录关联 |
| `messageId` | `StoredMessage.id` | 读写历史。分页参数 `beforeId` 也指向历史消息 |
| `messageId` | `QueuedMessage.id` | 编辑、撤回或转交排队消息 |
| `taskId` | `TaskCheckpoint.taskId` | 核对正在执行的任务和计划 |
| `callId` | `ToolCall.id` | 匹配工具回执或恢复提问 |
| `questionId`、`optionIds` | 问题和选项各自的 `id` | 对应用户的回答 |
| `callId` | `suspension.callId` | 回答问题、批准或拒绝当前工具调用 |
| `operationId` | 工具派发时记录的操作标识 | 中断后检查或重试 |
| `registrationId` | `registry.get(name)?.registrationId` | 识别当前工具注册，避免沿用过期授权 |
| `templateId` | `PromptTemplate.id` | 查询、修改或应用提示词模板 |
| `userId` | 由宿主解析当前用户 | 当 `MemoryOwner.scope` 为 user 时对应 `MemoryOwner.id` |
| `agentId`、`traceId`、`subTraceId` | `EventOrigin` | 定位执行者、调用链及子链 |
| `requestId` | Worker 命令或 JSON-RPC 消息中的 `id` | 在各自传输中匹配请求和响应 |
