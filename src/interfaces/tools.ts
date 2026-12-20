import { z } from "zod"
import type { Result } from "./result.js"
import type { EventOrigin } from "./events.js"
import type { ToolCall, ToolSpec } from "./model.js"
import type { JsonValue } from "./storage.js"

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

/** 宿主在任务开始时记录的授权范围和版本。恢复同一任务时沿用这份范围。 */
export type ToolScope = Readonly<z.infer<typeof toolScopeSchema>>

const questionId = z.string().trim().min(1)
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

const id = z.string().min(1)

/** 模型提出的一次工具调用。工具结果通过同一个 id 与它配对。 */
export const toolCallSchema = z.strictObject({ id, name: id, args: z.json() as unknown as z.ZodType<JsonValue> })

/** 标明工具涉及联网或删除，供宿主按能力限制执行。 */
export type ToolCapability = "network" | "delete"
/** 标明工具来自内置实现、本地注册还是远端 MCP 服务。 */
export type ToolSource = { readonly kind: "builtin" } | { readonly kind: "local" }
  | { readonly kind: "mcp"; readonly namespace: string }

/** 核实一次操作是否已经生效。completed 带回原结果，not_completed 表示尚未完成，unknown 表示仍无法确认。 */
export type OperationOutcome =
  | { status: "completed"; result: Result<unknown> }
  | { status: "not_completed" }
  | { status: "unknown" }

/** 调用所在的任务。工具据此定位会话、工作区和授权范围。 */
export interface TaskScope {
  readonly sessionId: string
  readonly taskId: string
  readonly toolScope?: ToolScope
  readonly origin?: EventOrigin
}

/** 工具执行时的任务范围和取消信号。 */
export interface ToolPreviewContext {
  readonly signal: AbortSignal
  /** 本次调用的操作 ID。重试同一调用时不变，用于幂等和核实。 */
  readonly operationId: string
  readonly task: TaskScope
}

export interface ToolContext extends ToolPreviewContext {
  readonly allowNetwork: boolean
  reportProgress(text: string): void
}

/** 工具请求等用户回答。运行时据此把任务挂起。 */
export interface ToolSuspend { readonly suspend: Ask }

/** 工具的返回：成功、失败，或请求挂起等用户回答。 */
export type ToolResult<R> = Result<R> | ToolSuspend

/** 审批前的预览。token 描述预览时看到的状态，提交时状态变了就返回"需重新预览"。 */
export interface ToolPreview { readonly preview: string; readonly preconditionToken: string }

type Returned<T> = T | Promise<T>

/**
 * A 是 inputSchema 解析后的参数，R 是交给 outputSchema 校验前的成功数据。
 * 内联注册时直接传对象。独立定义可用 ToolDefinition<z.output<typeof inputSchema>, z.input<typeof outputSchema>>。
 * 工具决定如何执行，宿主授权决定是否询问。
 */
export type ToolDefinition<A = unknown, R = unknown> = {
  readonly title?: string
  readonly outputSchema?: z.ZodType<unknown, R>
  readonly name: string
  readonly description: string
  readonly inputSchema: z.ZodType<A>
  /** 给模型看的参数 JSON Schema，默认由 inputSchema 生成。远端工具用它原样转交对方声明的格式。 */
  readonly wireSchema?: object
  readonly category?: ToolCategory
  readonly capabilities?: readonly ToolCapability[]
  /** 不改变任何外部状态。只读调用可以并行，执行前不记账，停止时不需要核实。 */
  readonly readOnly?: boolean
  /** 宿主明确允许在规划阶段使用的查询或任务内计划工具。 */
  readonly planSafe?: boolean
  /** 重复执行和执行一次效果相同。有副作用的工具必须声明它或实现 checkOutcome，注册时检查。 */
  readonly idempotent?: boolean
  /** 超过这个时间仍未返回，按"超时"失败。 */
  readonly timeoutMs?: number
  /** 崩溃或停止后，按 operationId 核实这次调用是否已经生效。 */
  checkOutcome?(args: A, ctx: ToolContext): Promise<Result<OperationOutcome>>
  /**
   * 旧轮放不进窗口时，给模型留下的短纸条。只看这次调用的参数和结果，同步返回，不能读文件或访问网络。
   * 返回空或 undefined 时，内核只留工具名、成败和错误码。当前任务的调用和结果始终完整，不会用到它。
   */
  receipt?(args: A, result: Result<R>): string | undefined
  /** 指定稳定版本时，同一实现和资源可跨重启复核。未指定时仅对本次注册有效。 */
  readonly revision?: string
} & ({
  execute(args: A, ctx: ToolContext): Returned<ToolResult<R>>
  readonly prepare?: never
  readonly executeApproved?: never
} | {
  readonly execute?: never
  prepare(args: A, ctx: ToolPreviewContext): Returned<Result<ToolPreview>>
  /** 在目标端原子核对预览条件并执行。条件不符时返回 TOOL_ERRORS.stalePreview。 */
  executeApproved(args: A, token: string, ctx: ToolContext): Returned<Result<R>>
})

/** 同一批工具共享的注册信息。 */
export interface ToolRegistration {
  readonly category?: ToolCategory
  readonly source?: ToolSource
  /** 所属连接，例如 MCP 服务。连接结束时整批撤销，重连后要重新授权。 */
  readonly connection?: AbortSignal
}

/** 工具目录中的一个条目。界面可以显示用途、来源及审批时展示的内容。 */
export interface ToolInfo {
  title?: string
  capabilities: readonly ToolCapability[]
  approvalKind: "invocation" | "conditional"
  name: string
  description: string
  category: ToolCategory
  source: ToolSource
  readOnly: boolean
}

/** 一页工具搜索结果。hasMore 表示还有结果，nextCursor 用于继续搜索。 */
export interface ToolSearchPage {
  items: ToolInfo[]
  hasMore: boolean
  nextCursor?: string
}

/** 模型如何看到工具：常驻在每次请求里，或可发现、按需展开。 */
export type Visibility = "resident" | "discoverable"
/** 调用是否被允许：直接执行、先问用户、拒绝。 */
export type Permission = "allow" | "ask" | "deny"
export interface ToolGrant { readonly visibility: Visibility; readonly permission: Permission }

/** 宿主写授权规则时的简写：只写可见性表示允许直接执行。 */
export type GrantRule = Visibility | ToolGrant

/** 宿主可以按分类或工具名授权。按名称的规则优先于分类规则。 */
export interface ToolGrantRules {
  readonly categories?: Readonly<Record<string, GrantRule>>
  readonly tools?: Readonly<Record<string, GrantRule>>
}

/** 宿主对联网和删除能力设置的限制，与工具授权一起检查。 */
export interface ToolPolicy { readonly allowNetwork?: boolean; readonly allowDelete?: boolean }

/**
 * 某个任务能用哪些工具、怎么用。纯数据，由工具目录根据授权规则构建。
 * registrationId 把授权绑定到构建时的那次注册，工具撤销或重注册后授权自动失效。
 */
export interface ToolAccess {
  readonly allowToolDiscovery?: boolean
  readonly planOnly?: boolean
  readonly tools: Readonly<Record<string, ToolGrant & { readonly registrationId: string }>>
  readonly allowNetwork: boolean
  readonly allowDelete: boolean
}

/**
 * 会话内"不再询问"的规则。只能把"询问"放宽为"允许"，不能越过"拒绝"。
 * 绑定在创建时的授权范围版本上，项目授权变化后自动失效。
 */
export const approvalRuleSchema = z.strictObject({
  tool: id,
  binding: id,
  /** 限定的工作区挂载点。缺省表示默认目录，即调用没有指定 mountId。 */
  mountId: id.optional(),
  scope: z.strictObject({ id, version: z.int().nonnegative(), membershipVersion: z.int().nonnegative().optional() }).optional()
})
export type ApprovalRule = z.infer<typeof approvalRuleSchema>

/** 分发一次调用所需的任务信息。 */
export interface DispatchContext {
  readonly signal: AbortSignal
  readonly operationId: string
  readonly task: TaskScope
  readonly expanded: readonly string[]
  readonly approvalRules: readonly ApprovalRule[]
  /** 用户批准后再次分发时带上预览的 token，分发器复核通过后执行。 */
  readonly approvedToken?: string
  readonly remember?: boolean
  readonly denied?: readonly string[]
  onStart?(): void
  progress(text: string): void
  /** 分发器确认可以展开后，由运行时记到任务上。 */
  expand(name: string): void
}

/** 分发的结果：调用已经结束、工具请求等回答，或需要用户审批。 */
export type DispatchResult =
  | { readonly kind: "done"; readonly result: Result<unknown>; readonly approvalRule?: ApprovalRule }
  | { readonly kind: "suspend"; readonly ask: Ask }
  | { readonly kind: "approval"; readonly preview: { preview: string; token: string; inputKey: string } }

/** 运行时需要知道的工具信息：给模型的说明，以及能否并行。 */
export interface DescribedTool { readonly spec: ToolSpec; readonly readOnly: boolean }

/** 一个任务的工具入口，由工具目录按 ToolAccess 创建。运行时只通过它使用工具。 */
export interface ToolDispatcher {
  /** 本任务当前对模型可见的工具：常驻工具加上已展开的可发现工具。 */
  describe(expanded: readonly string[]): readonly DescribedTool[]
  /** 授权检查、参数校验、审批、超时、结果大小上限都在这里完成。 */
  dispatch(call: ToolCall, ctx: DispatchContext): Promise<DispatchResult>
  checkOutcome(call: ToolCall, ctx: DispatchContext): Promise<Result<OperationOutcome>>
  /** 向已注册的工具要一张短纸条。工具没有提供、已撤销或执行出错时返回 undefined。 */
  receipt(name: string, args: unknown, result: Result<unknown>): string | undefined
}

/** 运行时用它为一个任务创建工具入口。local 是运行时按会话提供的工具，例如 ask_user。 */
export interface ToolCatalog {
  dispatcher(access: ToolAccess, local?: readonly ToolDefinition[]): Result<ToolDispatcher>
}

/** 分发器自己产生的错误码。工具自己的失败原样透传。 */
export const TOOL_ERRORS = {
  /** 未开放：没有授权、被拒绝，或不在当前可见范围。 */
  notGranted: 403,
  /** 参数无效：不符合 input 的 schema。 */
  invalidArgs: 400,
  /** 需重新预览：提交时状态和预览时不一致，或审批已失效。 */
  stalePreview: 409,
  /** 工具已撤销：授权后工具被撤销或重注册。 */
  revoked: 410,
  timeout: 408,
  cancelled: 499,
  /** 执行失败：工具抛出异常，或结果不是 JSON 数据。 */
  failed: 500
} as const
export type ToolErrorCode = typeof TOOL_ERRORS[keyof typeof TOOL_ERRORS]
