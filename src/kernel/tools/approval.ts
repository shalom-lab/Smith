import type { ToolCall } from "../../interfaces/model.js"
import type { ApprovalRule, TaskScope, ToolScope } from "../../interfaces/tools.js"

/** 与键顺序无关的 JSON 文本，用于比较参数和授权范围。 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
  })
}

/** 同名同参的调用视为同一操作。用户拒绝后，模型重复提出它时直接拒绝。 */
export function callKey(call: Pick<ToolCall, "name" | "args">): string {
  return canonicalJson([call.name, call.args])
}

/**
 * 把工具给出的 token 封装进审批凭据。凭据绑定工具版本（approvalId，或没有时的本次注册）、
 * 会话、任务和授权范围，其中任何一项变化都会让审批失效。
 */
export function sealToken(tool: string, binding: string, task: TaskScope, token: string): string {
  return canonicalJson({ v: 1, tool, binding, session: task.sessionId, task: task.taskId, scope: task.toolScope ?? null, token })
}

export function openToken(tool: string, binding: string, task: TaskScope, sealed: string): string | undefined {
  try {
    const saved = JSON.parse(sealed) as { token?: unknown }
    if (typeof saved?.token !== "string") return undefined
    return sealToken(tool, binding, task, saved.token) === sealed ? saved.token : undefined
  } catch { return undefined }
}

function mountOf(args: unknown): string | undefined {
  const mountId = args && typeof args === "object" && !Array.isArray(args) ? (args as { mountId?: unknown }).mountId : undefined
  return typeof mountId === "string" ? mountId : undefined
}

function ruleScope(scope?: ToolScope): ApprovalRule["scope"] {
  return scope && { id: scope.id, version: scope.version,
    ...(scope.membershipVersion !== undefined && { membershipVersion: scope.membershipVersion }) }
}

/** 用户选择"不再询问"时记下的规则：同一工具、同一挂载点、同一授权范围版本。 */
export function approvalRuleFor(call: Pick<ToolCall, "name" | "args">, scope?: ToolScope): ApprovalRule {
  const mountId = mountOf(call.args)
  const bound = ruleScope(scope)
  return { tool: call.name, ...(mountId !== undefined && { mountId }), ...(bound && { scope: bound }) }
}

export function ruleMatches(rule: ApprovalRule, call: Pick<ToolCall, "name" | "args">, scope?: ToolScope): boolean {
  return canonicalJson(rule) === canonicalJson(approvalRuleFor(call, scope))
}

/** 授权范围版本变化后，旧规则不再匹配任何调用，任务开始时清掉。 */
export function liveRules(rules: readonly ApprovalRule[], scope?: ToolScope): ApprovalRule[] {
  const current = canonicalJson(ruleScope(scope) ?? null)
  return rules.filter(rule => canonicalJson(rule.scope ?? null) === current)
}
