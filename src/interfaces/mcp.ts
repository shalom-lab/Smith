import type { Result } from "./result.js"
import type { TaskOutcome } from "./task.js"
import type { Answer, ToolCategory, ToolCapability, ToolContext, ToolPreview } from "./tools.js"

/** 接入远端工具时，Smith 通过这个客户端列出和调用工具。宿主负责连接、握手、凭据和断开连接。 */
export interface McpToolClient {
  close?(): void | Promise<void>
  /** 宿主为远端工具标记可信的能力分类。HTTP 传输默认按联网处理。 */
  capabilities?(name: string): readonly ToolCapability[]
  /** 按页取得服务端工具目录。适配层会检查收到的原始数据。 */
  listTools(params: { cursor?: string }, options: { signal: AbortSignal }): Promise<unknown>
  /** 按远端名称和参数执行工具，传递取消信号及本次操作的标识。 */
  callTool(params: { name: string; arguments: Record<string, unknown> },
    options: { signal: AbortSignal; operationId: string }): Promise<unknown>
}
/** 把远端工具声明的 JSON Schema 转成参数检查函数，供 Smith 在调用前使用。 */
export type McpSchemaCompiler = (schema: Record<string, unknown>) => (args: unknown) => Result<void>
/** 宿主为需要审批的远端工具提供只读预览，并在目标端把条件检查和提交作为一个原子操作。 */
export interface McpApproval {
  readonly approvalId?: string
  prepare(args: Record<string, unknown>, ctx: ToolContext): Promise<Result<ToolPreview>>
  commit(args: Record<string, unknown>, token: string, ctx: ToolContext): Promise<Result<unknown>>
}
/** 宿主接入一批远端工具时的配置，可限制目录大小、设置分类，并接入审批。 */
export interface McpCatalogOptions {
  compileSchema?: McpSchemaCompiler
  /** 工具的业务分类由宿主指定，可用于给已经注册的工具授权。 */
  categoryFor?: (remoteName: string) => ToolCategory | undefined
  /** 每条连接使用独立信号。连接结束时撤下这条连接的工具，重连后要重新授权。 */
  connectionSignal?: AbortSignal
  readOnlyFor?: (name: string) => boolean
  approvalFor?: (remoteName: string) => McpApproval | undefined
  /** 远端工具没有声明超时时使用的默认值。 */
  timeoutMs?: number
  maxPages?: number
  maxTools?: number
}
/** 向外提供 Smith 会话时允许的操作。send 发送用户消息，answer 回答之前挂起的问题。 */
export type McpSessionCapability = "send" | "answer"
/** 外部通过 MCP 调用 Smith 时，由宿主选定获准访问的会话和操作。 */
export interface McpSessionHost {
  /** 绑定同一已授权的会话和工具权限。传入的取消信号只对这次请求有效。 */
  open(signal: AbortSignal): {
    send(text: string): Promise<Result<TaskOutcome>>
    answer(callId: string, answers: Answer[]): Promise<Result<TaskOutcome>>
  }
  capabilities: readonly McpSessionCapability[]
}
