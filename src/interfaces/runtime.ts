import type { AgentInput } from "./model.js"
import type { ModelRoute } from "./task.js"
import type { Delegation } from "./orchestration.js"
import type { Result } from "./result.js"
import type { EventSink } from "./events.js"
import type { ContextUsageSnapshot } from "./session.js"
import type { SessionStore } from "./persistence.js"
import type { ToolAccess, ToolCatalog, ToolScope } from "./tools.js"
import type { ModelSelection, ContextBuilder, ContextSections, ContextUsage, ModelBinding } from "./model.js"

/** 读取最近一次请求的实际用量快照，或估算输入草稿的用量。 */
export interface AgentContext {
  getUsage(): Promise<Result<ContextUsageSnapshot | null>>
  previewUsage(draft?: AgentInput, signal?: AbortSignal): Promise<Result<ContextUsage>>
}

/** 一次打开会话时由宿主决定的身份、提示词和协作设置，与依赖注入无关。 */
export interface RuntimeSessionOptions {
  mode?: "plan" | "execute"
  sessionId: string
  /** 新建会话时写入的系统提示。已有会话沿用自己保存的提示，由会话目录修改。 */
  systemPrompt: string
  agentId?: string
  traceId?: string
  subTraceId?: string
  /** 宿主关闭这个控制器时触发，等同于停止正在运行的任务。 */
  abortSignal?: AbortSignal
  /** 设为 false 时不提供 ask_user。 */
  allowAskUser?: boolean
  allowToolDiscovery?: boolean
  delegation?: Delegation
  buildContext?: ContextBuilder
  contextSections?: ContextSections
  /** 新任务开始时取得当前授权范围，任务恢复时沿用已经保存的范围。 */
  captureToolScope?: (signal: AbortSignal) => Promise<Result<ToolScope>>
  /** 设为 true 时只能打开已有会话。其他地方删除会话后，这个控制器不能把它重新建出来。 */
  requireExisting?: boolean
}

/** 创建运行时所需的依赖和限制：会话仓库、工具目录和授权、模型来源和步数预算。 */
export type RuntimeOptions = RuntimeSessionOptions & ModelSource & {
  sessions: SessionStore
  catalog: ToolCatalog
  /** 本会话的工具授权。委派时子任务的授权不超过它。 */
  tools: ToolAccess
  /** 每个任务默认允许的步数。预算用完后任务挂起，用户可以追加。 */
  onTaskComplete?: (taskId: string, reply: string, messageId: string) => void
  maxSteps: number
  events?: EventSink
}

/**
 * 为运行时取得模型绑定的两种方式：直接读取当前绑定，或在调用时异步解析。
 * 任务开始时绑定模型连接，之后每一步都带上 route：解析方据此取回同一个模型，会话改选的模型从下一个任务开始生效。
 */
export type ModelSource = (
  | { currentModel(): ModelBinding; resolveModel?: never }
  | { resolveModel(signal: AbortSignal, route?: ModelRoute): Promise<Result<ModelBinding>>; currentModel?: never }
)

/** 宿主先读取会话保存的模型选择，再把服务商 ID 和模型名解析为可调用的模型绑定。 */
export interface SessionModels {
  getDefault?(): Promise<Result<ModelSelection | null>>
  directory: {
    readonly requireExisting?: boolean
    getModel(id: string): Promise<Result<ModelSelection | null>>
  }
  resolve(selection: ModelSelection, signal: AbortSignal): Result<ModelBinding> | Promise<Result<ModelBinding>>
}
