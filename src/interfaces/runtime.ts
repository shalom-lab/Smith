import type { MemoryOptions } from "./memory.js"
import type { EventBus } from "../core/events.js"
import type { Delegation } from "./orchestration.js"
import type { Result } from "./result.js"
import type { EventSink } from "./events.js"
import type { Logger } from "./logging.js"
import type { ContextUsageSnapshot, Pending, InputQueueEntry, InputRoute, PendingApproval, SessionStore } from "./session.js"
import type { OperationOutcome, ToolScope, ScopedTools, ToolGrants } from "./tools.js"
import type { JsonValue } from "./storage.js"
import type { AgentInput, ModelSelection, ContextBuilder, ContextSections, ContextUsage, ModelBinding } from "./model.js"
import type { ToolRegistry } from "../tools/registry.js"

/** 一次执行返回给宿主的状态。完成或截断时读取正文，等待回答或审批时读取 pending。 */
export type Outcome =
  | { status: "done"; text: string; structured?: Record<string, JsonValue> }
  | { status: "truncated"; text: string }
  | { status: "waiting_user_reply"; pending: Pending }
  | { status: "waiting_approval"; pending: PendingApproval }

/** 兼容旧版宿主的队列类型名。 */
export type AgentInputQueue = InputQueue

/** 宿主操作当前会话的待处理输入，输入 ID 在编辑和立即发送时保持不变。 */
export interface InputQueue {
  /** 保存普通输入，由运行时依序领取。成功表示已经入队。 */
  add(input: AgentInput | readonly AgentInput[]): Promise<Result<void>>
  list(): Promise<Result<InputQueueEntry[]>>
  update(inputId: string, text: string): Promise<Result<void>>
  delete(inputId: string): Promise<Result<void>>
  /** 立即把已有输入交给指定的运行中任务。任务已切换时原输入继续排队。 */
  steer(inputId: string, taskId: string): Promise<Result<void>>
  /** 唤醒队列，或等待现有队列运行结束。 */
  drain(): Promise<Result<void>>
}

/** 根据审批单 ID 提交一次决定，并继续原任务。 */
export interface AgentApprovals {
  approve(approvalId: string): Promise<Result<Outcome>>
  deny(approvalId: string): Promise<Result<Outcome>>
}

/** 按工具操作 ID 核对结果，或显式重试。 */
export interface AgentOperations {
  check(operationId: string): Promise<Result<OperationOutcome>>
  retry(operationId: string, options?: { requireNotCompleted?: boolean }): Promise<Result<Outcome>>
}

/** 读取最近一次请求的实际用量快照，或估算输入草稿的用量。 */
export interface AgentContext {
  getUsage(): Promise<Result<ContextUsageSnapshot | null>>
  previewUsage(draft?: AgentInput, signal?: AbortSignal): Promise<Result<ContextUsage>>
}

interface CommonOptions {
  mode?: import("./session.js").AgentMode
  agentId?: string
  traceId?: string
  subTraceId?: string
  abortSignal?: AbortSignal
  allowAskUser?: boolean
  /** 关闭后不提供 search_tools 和 expand_tool，也拒绝模型直接请求这两项。 */
  allowToolDiscovery?: boolean
  delegation?: Delegation
  buildContext?: ContextBuilder
  contextSections?: ContextSections
  /** 第一次请求模型前取得当前授权范围，任务恢复时沿用已经保存的范围。 */
  captureToolScope?: (signal: AbortSignal) => Promise<Result<ToolScope>>
  sessionId: string
  /** 设为 true 时只能打开已有会话。其他地方删除会话后，这个控制器不能把它重新建出来。 */
  requireExisting?: boolean
  /** 用户授权本次操作时在界面看到的模型连接，用于执行时核对。 */
  expectedModel?: InputRoute
  systemPrompt: string
}

/** 创建运行时控制器所需的依赖和限制，包括会话仓库、已授权工具、模型来源和请求次数上限。 */
export type RuntimeOptions = CommonOptions & ModelSource & {
  sessions: SessionStore
  onTaskComplete?: (taskId: string, reply: string) => void
  tools: ScopedTools
  maxModelRequests: number
  events?: EventSink
}

/** 为运行时取得模型绑定的两种方式：直接读取当前绑定，或在调用时异步解析。 */
export type ModelSource = (
  | { currentModel(): ModelBinding; resolveModel?: never }
  | { resolveModel(signal: AbortSignal): Promise<Result<ModelBinding>>; currentModel?: never }
)

/** 宿主先读取会话保存的模型选择，再把服务商 ID 和模型 ID 解析为可调用的模型绑定。 */
export interface SessionModels {
  directory: {
    readonly requireExisting?: boolean
    getModel(sessionId: string): Promise<Result<ModelSelection | null>>
  }
  /** 未指定会话模型时，可按需读取持久化的默认选择。 */
  getDefault?(): Promise<Result<ModelSelection | null>>
  resolve(selection: ModelSelection, signal: AbortSignal): Result<ModelBinding> | Promise<Result<ModelBinding>>
}

/** 宿主创建 Smith 时装配的共享依赖。currentModel 提供默认模型，也可以传入仓库、工具注册表和日志。 */
export interface SmithOptions {
  currentModel(): ModelBinding
  sessionModels?: SessionModels
  sessions?: SessionStore
  events?: EventBus
  registry?: ToolRegistry
  /** 省略时不装配记忆工具，也不向模型提供会话记忆。 */
  memory?: MemoryOptions
  logger?: Logger
  onLogFailure?: (message: string) => void
}

/** 打开某个会话时使用的配置。sessionId 指向对话，本次的系统提示、权限和模型选择在这里给出。 */
export interface SmithSessionOptions extends CommonOptions {
  grants?: ToolGrants
  allowNetwork?: boolean
  allowDelete?: boolean
  maxModelRequests?: number
  currentModel?: () => ModelBinding
}
