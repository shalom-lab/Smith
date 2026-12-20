import { z } from "zod"
import type { Result } from "./result.js"
import type { ToolSpec } from "./model.js"

/** 校验宿主为每个工具指定的功能分类。宿主可增加自己的单层分类名。 */
export const toolCategorySchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/, "需要 1 至 64 个字符的单层工具分类标识")

/** 工具的功能分类，例如文件或历史。宿主可以按分类展示工具或分配权限。 */
export type ToolCategory = z.infer<typeof toolCategorySchema>

/** 校验宿主记录的任务授权范围，包含标识和版本。 */
export const toolScopeSchema = z.object({
  id: z.string().min(1), version: z.int().nonnegative(),
  /** 任务开始时选定的默认目录。null 表示没有默认目录。 */
  defaultMountId: z.string().min(1).nullable().optional(),
  /** 会话每次变更项目归属时递增。首次变更前省略。 */
  membershipVersion: z.int().positive().optional(),
  /** 会话范围保存任务开始时直接关联的挂载 ID。项目继承的权限由 version 限定。 */
  sessionMounts: z.array(z.string().min(1)).readonly().optional()
})

/** 宿主在任务开始时记录的授权范围和版本。会话挂载快照的 id 是 sessionId，项目挂载快照的 id 是 projectId。恢复同一任务时沿用这份范围。 */
export type ToolScope = Readonly<z.infer<typeof toolScopeSchema>>

const questionId = z.string().trim().min(1)
// 问题的 id 对应 questionId，选项的 id 对应回答中的 optionIds。
const choice = z.object({ id: questionId, label: questionId })
const choices = z.array(choice).min(1).refine(xs => new Set(xs.map(x => x.id)).size === xs.length)
const common = { id: questionId, prompt: questionId }

export const askSchema = z.object({ responder: z.string().trim().min(1).optional(), context: z.string().trim().max(4000).optional(), questions: z.array(z.discriminatedUnion("kind", [
  z.object({ ...common, kind: z.literal("text") }),
  z.object({ ...common, kind: z.literal("single_select"), options: choices, allowOther: z.boolean() }),
  z.object({ ...common, kind: z.literal("multi_select"), options: choices, allowOther: z.boolean() })
])).min(1).refine(xs => new Set(xs.map(x => x.id)).size === xs.length) })

/** Smith 需要用户补充信息时提出的一组问题，可包含文本题、单选题和多选题。 */
export type Ask = z.infer<typeof askSchema>

export const answerSchema = z.object({
  questionId: z.string(), text: z.string().optional(), optionIds: z.array(z.string()).optional(), otherText: z.string().optional()
})

export const answersSchema = z.array(answerSchema.transform(({ questionId, text, optionIds, otherText }) => ({
  questionId, ...(text !== undefined && { text }), ...(optionIds !== undefined && { optionIds }),
  ...(otherText !== undefined && { otherText })
})))

/** 对某一道问题的回答。questionId 指回原题，选项题用选项 ID 表示选择。 */
export type Answer = z.infer<typeof answersSchema>[number]

export const planStepsSchema = z.array(z.strictObject({
  description: z.string().trim().min(1), status: z.enum(["pending", "in_progress", "completed"])
}))

export const planSchema = z.strictObject({ version: z.number().int().nonnegative(), steps: planStepsSchema })

/** 某次任务的计划及版本。更新方可据此检查是否有人先修改了计划。 */
export type PlanSnapshot = z.infer<typeof planSchema>
/** 控制模型怎样发现工具。resident 常驻，discoverable 可搜索后展开，internal 供工具内部调用。 */
export type Visibility = "resident" | "discoverable" | "internal"
/** 控制调用是否获准。allow 允许执行，ask 先取得批准，deny 拒绝调用。 */
export type Permission = "allow" | "ask" | "deny"
/** 标明工具涉及联网或删除，供宿主按能力限制执行。 */
export type ToolCapability = "network" | "delete"
/** 标明工具来自内置实现、本地注册还是远端 MCP 服务。 */
export type ToolSource = { readonly kind: "builtin" } | { readonly kind: "local" }
  | { readonly kind: "mcp"; readonly namespace: string; readonly remoteName: string }

/** 工具目录中的一个条目。界面可以显示用途、来源及是否支持审批。 */
export interface ToolInfo {
  name: string
  title?: string
  readOnly?: boolean
  capabilities?: readonly ToolCapability[]
  approvalKind?: "none" | "invocation" | "conditional"
  description: string
  category: ToolCategory
  source: ToolSource
  supportsApproval: boolean
}

/** 一页工具搜索结果。hasMore 表示还有结果，nextCursor 用于继续搜索。 */
export interface ToolSearchPage {
  items: ToolInfo[]
  hasMore: boolean
  nextCursor?: string
}

/** 宿主对联网和删除能力设置的限制，注册表会将这些限制和工具授权一起检查。 */
export interface ToolPolicy { readonly planOnly?: boolean; readonly allowNetwork?: boolean; readonly allowDelete?: boolean }

/** 对一个工具的授权。只写可见性时默认允许直接执行。需要审批时可显式指定 permission。 */
export type Grant = Visibility | { visibility: Visibility; permission: Permission }

/** 按工具名称查询授权。普通映射按名匹配，绑定到注册表的实现还可核对当前安装的工具实例。 */
export interface ToolGrants { get(name: string, registrationId?: string): Grant | undefined }

/** 工具本次执行所属的会话、任务和授权范围，便于恢复时找到同一次操作。 */
export type ExecutionScope = {
  readonly sessionId: string
  readonly toolScope?: ToolScope
} & (
  | { readonly taskId: string; readonly executionId?: string }
  | { readonly taskId?: undefined; readonly executionId: string }
)

/** 注册表交给工具的任务范围，旧工具仍可读取同值的 executionId。 */
export type BoundExecutionScope = ExecutionScope & { readonly taskId: string; readonly executionId: string }

/** 工具执行时收到的上下文。operationId 用于核实操作结果，invoke 可调用获准的其他工具。 */
export interface OperationContext {
  readonly allowNetwork?: boolean
  /** 同一次操作在中断和恢复时使用的标识，供工具核实它是否已经执行。 */
  operationId: string
  readonly execution?: BoundExecutionScope
  invoke(name: string, args: unknown): Promise<Result<unknown>>
}

/** 核实一次操作是否已经生效。completed 带回原结果，not_completed 表示尚未完成，unknown 表示仍无法确认。 */
export type OperationOutcome =
  | { status: "completed"; result: Result<unknown> }
  | { status: "not_completed" }
  | { status: "unknown" }

/** 用户审批前看到的变更说明，以及与该预览对应的目标状态凭据。 */
export interface ToolPreview {
  /** 参数确认不承诺资源版本。旧的受控工具省略此字段。 */
  kind?: "invocation" | "conditional"
  /** 由注册表根据校验后的参数生成，用于识别同一任务中已拒绝的调用。 */
  inputKey?: string
  preview: string
  preconditionToken: string
}

/** 宿主用稳定标识把审批绑定到目标资源。该标识须跨重启有效，更换目标时应更换标识。 */
export interface ApprovalBinding { readonly approvalScope: string }

/** 需要审批的工具分两步执行。prepare 生成预览，executeApproved 在提交时再次核对目标状态。 */
export interface GuardedTool<A, R> {
  /** 宿主指定的实现版本。审批含义或写入目标变化时应更换版本。 */
  readonly revision?: string
  /** 只读取目标并生成预览。返回的凭据标记生成这份预览时看到的目标状态。 */
  prepare(args: A, signal: AbortSignal, execution?: BoundExecutionScope): Promise<Result<ToolPreview>>
  /** 提交时要把核对凭据和写入作为一个原子操作。凭据过期时返回 STALE_APPROVAL，并保留目标原状。 */
  executeApproved(args: A, expectedToken: string, signal: AbortSignal,
    reportProgress: (text: string) => void, context: OperationContext): Promise<Result<R>>
}

/** 注册工具时附加的分类和能力声明，可供授权策略判断。 */
export interface ToolRegistrationOptions {
  /** 宿主界面的显示名，不改变模型使用的工具名。 */
  title?: string
  /** 宿主确认工具只读，允许在规划模式中按原授权使用。 */
  readOnly?: boolean
  category?: ToolCategory
  capabilities?: readonly ToolCapability[]
}

/** 预览阶段仅提供取消信号和执行范围。 */
export interface ToolPreviewContext {
  readonly signal: AbortSignal
  readonly sessionId?: string
  readonly taskId?: string
  readonly toolScope?: ToolScope
}

/** 声明式工具的执行上下文。独立调用时可没有会话和任务。 */
export interface ToolContext extends ToolPreviewContext, OperationContext {
  reportProgress(text: string): void
}

type ToolReturn<T> = Result<T> | Promise<Result<T>>

/** 普通处理器和条件提交二选一。授权由宿主在打开会话时提供。 */
export type ToolDefinition<S extends z.ZodType = z.ZodType, O extends z.ZodType = z.ZodType> =
  ToolRegistrationOptions & {
    name: string
    description: string
    inputSchema: S
    /** 校验成功结果的 data，失败结果保留原业务错误。 */
    outputSchema?: O
  } & ({
    execute(args: z.output<S>, context: ToolContext): ToolReturn<z.input<O>>
    prepare?: never
    executeApproved?: never
    revision?: never
  } | {
    execute?: never
    revision?: string
    prepare(args: z.output<S>, context: ToolPreviewContext): ToolReturn<ToolPreview>
    executeApproved(args: z.output<S>, expectedToken: string, context: ToolContext): ToolReturn<z.input<O>>
  })

/** 仅本次调度使用，注册表不会把回调和拒绝记录交给工具或写入存储。 */
export type ToolInvocation = ExecutionScope & {
  readonly denied?: readonly string[]
  onStart?(): void
}

type ScopedInfo = Omit<ToolInfo, "category"> & { category?: ToolCategory }

/** 本次运行获准使用的工具集合。运行时通过它查看、预览和执行工具，由注册表落实权限。 */
export interface ScopedTools {
  /** 返回同一授权的规划子集。省略时规划模式不开放注册工具。 */
  forPlan?(): ScopedTools
  permission: (name: string) => Permission
  has: (name: string) => boolean
  /** 返回这次可以发给模型的工具说明，包含已展开且获准使用的工具。 */
  visible: (expanded: readonly string[]) => ToolSpec[]
  search: (query: string) => Pick<ToolInfo, "name" | "description">[]
  list?(category?: ToolCategory): ScopedInfo[]
  searchPage?(query: string, options?: { cursor?: string; limit?: number; category?: ToolCategory }):
    Result<Omit<ToolSearchPage, "items"> & { items: ScopedInfo[] }>
  /** 任务中断后按 operationId 核实结果，帮助运行时决定能否重试。 */
  checkOutcome(name: string, args: unknown, operationId: string, signal: AbortSignal,
    execution?: ExecutionScope): Promise<Result<OperationOutcome>>
  prepare(name: string, args: unknown, expanded: readonly string[], signal: AbortSignal,
    previousToken?: string, execution?: ToolInvocation): Promise<Result<ToolPreview>>
  executeApproved(name: string, args: unknown, expectedToken: string, expanded: readonly string[], signal: AbortSignal,
    reportProgress?: (text: string) => void, operationId?: string, execution?: ToolInvocation): Promise<Result<unknown>>
  execute(name: string, args: unknown, expanded: readonly string[], signal: AbortSignal,
    reportProgress?: (text: string) => void, operationId?: string, execution?: ToolInvocation): Promise<Result<unknown>>
}

/** 宿主可以按分类或工具名授权，由注册表生成此次使用的授权集合。 */
export interface ToolGrantRules {
  /** 按分类记录授权时，范围是当时已经安装的工具。 */
  readonly categories?: Readonly<Record<string, Grant>>
  /** 按名称列出的工具优先于分类规则，遵循普通按名授权的语义。 */
  readonly tools?: Readonly<Record<string, Grant>>
}
