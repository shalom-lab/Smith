import { agentInputSchema, type AgentInput } from "./model.js"
import { modelErrorKinds } from "./result.js"
import { z } from "zod"
import type { Result } from "./result.js"
import type { Message } from "./model.js"
import { answerSchema, askSchema, toolCallSchema, toolScopeSchema, type ApprovalRule, type OperationOutcome } from "./tools.js"
import type { ContextUsageSnapshot } from "./session.js"

/*
 * 执行模型：
 * - Turn：一条非插话的用户消息，加上 Agent 为它做的全部回应。由历史推导边界，没有独立类型。
 * - Task：运行时为一个 Turn 执行的过程。唯一有身份和状态的实体，即本文件的 TaskCheckpoint。
 * - Step：一次模型请求，加上执行它返回的那批工具调用。只体现为 steps 计数和 stepLimit 预算。
 */

const id = z.string().min(1)
const count = z.int().nonnegative()

/** 任务挂起的原因。等回答、等审批、预算用完、出错四种，都表示任务保留现场、等外部给一个决定。 */
export const SUSPEND_REASONS = ["question", "approval", "budget", "error"] as const
export type SuspendReason = typeof SUSPEND_REASONS[number]

/** 用户发送消息或任务开始时选定的模型连接。消息与当前任务的模型不一致时不能并入。 */
export const modelRouteSchema = z.strictObject({ providerId: id, modelId: id, routeKey: z.string().optional(), fromHost: z.literal(true).optional() })
export type ModelRoute = z.infer<typeof modelRouteSchema>

/** 挂起的内容。每种原因只带解除它所需的数据；等回答和等审批的调用仍在 pending 的第一项。 */
export const suspensionSchema = z.discriminatedUnion("reason", [
  z.strictObject({ reason: z.literal("question"), callId: id, ask: askSchema }),
  z.strictObject({ reason: z.literal("approval"), callId: id, preview: z.string(), token: z.string(), inputKey: id }),
  z.strictObject({ reason: z.literal("budget") }),
  z.strictObject({ reason: z.literal("error"), errorKind: z.enum(modelErrorKinds).optional(), code: z.int(), message: z.string() })
])
export type Suspension = z.infer<typeof suspensionSchema>

/**
 * 模型本步给出、还没写入结果的调用，按模型给出的顺序排列。
 * started 表示有副作用的调用已经记账、开始执行；崩溃或停止后按 operationId 核实它是否已经生效。
 */
export const plannedCallSchema = z.strictObject({ call: toolCallSchema, operationId: id, started: z.literal(true).optional() })
export type PlannedCall = z.infer<typeof plannedCallSchema>

/** 事件来源，子 Agent 的事件据此归到父任务下。 */
export const eventOriginSchema = z.strictObject({ agentId: id, traceId: id, subTraceId: z.string().optional() })

/**
 * 任务检查点，保存在会话快照的 task 字段。task 为 null 表示空闲；
 * suspension 为 null 表示运行中，否则为挂起。状态由结构推导，不另存状态字段。
 */
export const taskCheckpointSchema = z.strictObject({
  mode: z.enum(["plan", "execute"]).optional(),
  taskId: id,
  /** 已经完成的步数。 */
  steps: count,
  /** 本任务允许的步数。预算用完后挂起，继续时追加。 */
  stepLimit: z.int().positive(),
  /** 任务开始时记录的授权范围，恢复时沿用。 */
  toolScope: toolScopeSchema.optional(),
  /** 任务开始时绑定的模型连接。 */
  route: modelRouteSchema.optional(),
  origin: eventOriginSchema.optional(),
  /** 模型用 expand_tool 展开过的可发现工具。 */
  expanded: z.array(id),
  pending: z.array(plannedCallSchema),
  /** 用户在本任务中拒绝过的调用，相同调用直接拒绝。 */
  denied: z.array(z.string()),
  suspension: suspensionSchema.nullable(),
  /** 另一处请求了停止，执行方在每一步开始前检查。 */
  stopRequested: z.literal(true).optional()
}).refine(task => task.steps <= task.stepLimit, "已完成步数超过预算")
  .refine(task => task.suspension?.reason !== "budget" || task.steps === task.stepLimit, "预算挂起时步数应等于预算")
  .refine(task => task.suspension === null || task.pending.every(item => !item.started), "挂起的任务不能还有执行中的调用")
  .refine(task => !(task.suspension?.reason === "question" || task.suspension?.reason === "approval") ||
    task.pending[0]?.call.id === task.suspension.callId, "等回答或审批的调用应排在待执行调用的第一项")
export type TaskCheckpoint = z.infer<typeof taskCheckpointSchema>

/** 结果未知的操作。记在会话上，不阻止新任务开始；新任务开始时自动核实。 */
export const unverifiedOperationSchema = z.strictObject({
  operationId: id, taskId: id, call: toolCallSchema, toolScope: toolScopeSchema.optional(),
  /** 历史里那条"结果未知"工具消息的位置，核实或重试后据此更新。 */
  historyIndex: count
})
export type UnverifiedOperation = z.infer<typeof unverifiedOperationSchema>

/** 带稳定 ID 的历史消息。 */
export type StoredMessage = Message & { readonly id: string }

/** 对话部分：系统提示和历史的近期窗口。发给模型的内容由上下文构建投影出来，不在这里另存一份。 */
export interface ConversationState {
  readonly prompt: string
  /** 近期窗口里的消息，按时间顺序排列。 */
  readonly messages: readonly StoredMessage[]
  /** 近期窗口之前还有多少条更早的消息，按需分页读取。 */
  readonly offset: number
}

/** 一个会话保存的完整状态：对话、当前任务，以及跨任务保留的待核实操作和审批规则。 */
export interface SessionSnapshot {
  readonly conversation: ConversationState
  readonly task: TaskCheckpoint | null
  readonly unverified: readonly UnverifiedOperation[]
  readonly approvalRules: readonly ApprovalRule[]
  readonly contextUsage?: ContextUsageSnapshot
  readonly updatedAt?: number
}

/** 宿主看到的任务状态。stalled 由"存储里是运行中、但会话锁没有持有者"推导，不写入存储。 */
export const taskStateSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("idle") }),
  z.strictObject({ status: z.literal("running"), taskId: id }),
  z.strictObject({ status: z.literal("suspended"), taskId: id, suspension: suspensionSchema }),
  z.strictObject({ status: z.literal("stalled"), taskId: id })
])
export type TaskState = z.infer<typeof taskStateSchema>

/**
 * 按钮类操作。它们不是用户说的话，不进输入队列，直接作用于当前任务，在会话锁下按状态校验。
 * 用户说的话只通过 TaskControl.send 进入输入队列。
 */
export const taskCommandSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("stop") }),
  z.strictObject({ kind: z.literal("answer"), callId: id, answers: z.array(answerSchema.strict()) }),
  z.strictObject({ kind: z.literal("approve"), callId: id, remember: z.boolean().optional() }),
  z.strictObject({ kind: z.literal("deny"), callId: id, reason: z.string().optional() }),
  z.strictObject({ kind: z.literal("continue"), extraSteps: z.int().positive().optional() }),
  z.strictObject({ kind: z.literal("retry") }),
  z.strictObject({ kind: z.literal("resume") }),
  z.strictObject({ kind: z.literal("retryOperation"), operationId: id, requireNotCompleted: z.boolean().optional() })
])
export type TaskCommand = z.infer<typeof taskCommandSchema>

/** 一次操作之后，任务停下来时的样子。stopped 的 drafts 是停止时还没被取出的用户消息，退回给宿主作为草稿。 */
export const taskOutcomeSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("done"), text: z.string(), structured: z.record(z.string(), z.json() as unknown as z.ZodType<import("../interfaces/storage.js").JsonValue>).optional(), truncated: z.literal(true).optional() }),
  z.strictObject({ status: z.literal("suspended"), suspension: suspensionSchema }),
  z.strictObject({ status: z.literal("stopped"), drafts: z.array(agentInputSchema) })
])
export type TaskOutcome = z.infer<typeof taskOutcomeSchema>

/** 停止时还没开始的调用，结果记为这个错误码。 */
export const STOPPED_CALL = 499
/** 崩溃或停止时已经开始、无法确认是否生效的调用，结果记为这个错误码，并列入待核实操作。 */
export const UNKNOWN_OUTCOME = 520

/** 命令在当前状态下不合法时返回的错误码。失败结果的 msg 写明当前状态，宿主据此刷新界面。 */
export const INVALID_COMMAND = 409

/** 宿主驱动一个会话的全部入口。每个会改变任务的方法都在任务停下来（完成、挂起或停止）时返回。 */
export interface TaskControl {
  readonly sessionId: string
  /** 当前任务状态。 */
  state(): Promise<Result<TaskState>>
  /**
   * 用户说的话。先写入输入队列：空闲时开始新任务；运行中时作为插话并入当前任务；
   * 挂起时作为用户的回应解除挂起（未回答、拒绝、追加步数、重试），任务带着这句话继续；失联时拒绝。
   */
  send(text: AgentInput, route?: ModelRoute): Promise<Result<TaskOutcome>>
  command(command: TaskCommand): Promise<Result<TaskOutcome>>
  /** 核实一个结果未知的操作。任何状态下都可以调用，核实结果会写回历史。 */
  checkOperation(operationId: string): Promise<Result<OperationOutcome>>
  /** 会话内"不再询问"的规则：列出，或撤销一条。 */
  listApprovalRules(): Promise<Result<ApprovalRule[]>>
  revokeApprovalRule(rule: Pick<ApprovalRule, "tool" | "mountId">): Promise<Result<void>>
}
