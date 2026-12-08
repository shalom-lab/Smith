import { z } from "zod"
import type { Result } from "./result.js"
import type { JsonValue } from "./storage.js"
import type { ToolSpec } from "./model.js"
import type { Ask, OperationOutcome, ToolCapability, ToolCategory, ToolScope, ToolSource } from "./tools.js"

const id = z.string().min(1)

/** 模型提出的一次工具调用。工具结果通过同一个 id 与它配对。 */
export const toolCallSchema = z.strictObject({ id, name: id, args: z.json() })

/** 调用所在的任务。工具据此定位会话、工作区和授权范围。 */
export interface TaskScope {
  readonly sessionId: string
  readonly taskId: string
  readonly toolScope?: ToolScope
}

/** 工具执行时能拿到的全部东西。工具不能调用别的工具，也不能直接改任务状态。 */
export interface ToolContext {
  readonly signal: AbortSignal
  /** 本次调用的操作 ID。重试同一调用时不变，用于幂等和核实。 */
  readonly operationId: string
  readonly task: TaskScope
  /** 报告进度，宿主可以展示。 */
  progress(text: string): void
  /** 展开一个可发现工具，供 expand_tool 使用。是否允许由分发器按授权判断。 */
  expand(name: string): Result<void>
}

/** 工具请求等用户回答。只有 ask_user 这类工具需要返回它；运行时据此把任务挂起。 */
export interface ToolSuspend { readonly suspend: Ask }

/** 工具的返回：成功、失败，或请求挂起等用户回答。 */
export type ToolResult<R> = Result<R> | ToolSuspend

/** 审批前的预览。token 描述预览时看到的状态，提交时状态变了就返回"需重新预览"。 */
export interface ToolPreview { readonly preview: string; readonly token: string }

interface ToolMeta<A> {
  readonly name: string
  readonly description: string
  readonly input: z.ZodType<A>
  readonly category?: ToolCategory
  readonly capabilities?: readonly ToolCapability[]
  /** 不改变任何外部状态。只读调用可以并行，执行前不记账，停止时不需要核实。 */
  readonly readOnly?: boolean
  /** 重复执行和执行一次效果相同。有副作用的工具必须声明它或实现 checkOutcome，注册时检查。 */
  readonly idempotent?: boolean
  /** 超过这个时间仍未返回，按"超时"失败。 */
  readonly timeoutMs?: number
  /** 崩溃或停止后，按 operationId 核实这次调用是否已经生效。 */
  checkOutcome?(args: A, ctx: ToolContext): Promise<Result<OperationOutcome>>
  /** 写入历史、给模型看的结果摘要。默认使用完整结果。具体形式在上下文工程讨论后定稿。 */
  receipt?(args: A, result: Result<unknown>): JsonValue
}

/** 直接执行的工具。不能被授权为"询问"，构建授权时检查。 */
export type DirectTool<A = unknown, R = unknown> = ToolMeta<A> & {
  run(args: A, ctx: ToolContext): Promise<ToolResult<R>>
  readonly prepare?: never
  readonly commit?: never
  readonly approvalId?: never
}

/** 先预览、后提交的工具。授权为"允许"时同样先预览再提交，只是不等用户确认。 */
export type ApprovableTool<A = unknown, R = unknown> = ToolMeta<A> & {
  prepare(args: A, ctx: ToolContext): Promise<Result<ToolPreview>>
  commit(args: A, token: string, ctx: ToolContext): Promise<Result<R>>
  /** 审批绑定的工具版本。工具行为变化时更换它，未完成的审批随之失效。默认为工具名。 */
  readonly approvalId?: string
  readonly run?: never
}

/** 一个工具就是一份定义。两种执行方式互斥，由类型保证。 */
export type ToolDefinition<A = unknown, R = unknown> = DirectTool<A, R> | ApprovableTool<A, R>

/** 同一批工具共享的注册信息。 */
export interface ToolRegistration {
  readonly category?: ToolCategory
  readonly source?: ToolSource
  /** 所属连接，例如 MCP 服务。连接断开时整批撤销，重连后要重新授权。 */
  readonly connection?: string
}

/** 模型如何看到工具：常驻在每次请求里，或可发现、按需展开。 */
export type Visibility = "resident" | "discoverable"
/** 调用是否被允许：直接执行、先问用户、拒绝。 */
export type Permission = "allow" | "ask" | "deny"
export interface ToolGrant { readonly visibility: Visibility; readonly permission: Permission }

/**
 * 某个任务能用哪些工具、怎么用。纯数据，由内核根据工具目录和项目授权规则构建。
 * registrationId 把授权绑定到构建时的那次注册，工具撤销或重注册后授权自动失效。
 */
export interface ToolAccess {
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
  /** 限定的工作区挂载点。缺省表示该工具的所有调用。 */
  mountId: id.optional(),
  scope: z.strictObject({ id, version: z.int().nonnegative(), membershipVersion: z.int().nonnegative().optional() })
})
export type ApprovalRule = z.infer<typeof approvalRuleSchema>

/** 分发一次调用所需的任务信息。 */
export interface DispatchContext extends Omit<ToolContext, "expand"> {
  readonly expanded: readonly string[]
  readonly approvalRules: readonly ApprovalRule[]
  /** 用户批准后再次分发时带上预览的 token，分发器直接提交。 */
  readonly approvedToken?: string
  expand(name: string): void
}

/** 分发的结果：调用已经结束、工具请求等回答，或需要用户审批。 */
export type DispatchResult =
  | { readonly kind: "done"; readonly result: Result<unknown> }
  | { readonly kind: "suspend"; readonly ask: Ask }
  | { readonly kind: "approval"; readonly approvalId: string; readonly preview: ToolPreview }

/** 运行时需要知道的工具信息：给模型的说明，以及能否并行。 */
export interface DescribedTool { readonly spec: ToolSpec; readonly readOnly: boolean }

/** 一个任务的工具入口，由工具目录按 ToolAccess 创建。运行时只通过它使用工具。 */
export interface ToolDispatcher {
  /** 本任务当前对模型可见的工具：常驻工具加上已展开的可发现工具。 */
  describe(expanded: readonly string[]): readonly DescribedTool[]
  /** 授权检查、参数校验、审批、超时、结果大小上限都在这里完成。 */
  dispatch(call: z.infer<typeof toolCallSchema>, ctx: DispatchContext): Promise<DispatchResult>
  checkOutcome(call: z.infer<typeof toolCallSchema>, ctx: DispatchContext): Promise<Result<OperationOutcome>>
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
  /** 执行失败：工具抛出异常，或结果超过大小上限。 */
  failed: 500
} as const
export type ToolErrorCode = typeof TOOL_ERRORS[keyof typeof TOOL_ERRORS]
