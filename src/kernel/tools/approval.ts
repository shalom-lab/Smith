import type { ApprovalRule, TaskScope, ToolScope } from "../../interfaces/tools.js"

/** 与键顺序无关的 JSON 文本，用于比较参数和授权范围。 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
  })
}

/** 只保存校验后参数的指纹，不把文件正文再复制到审批凭据中。 */
export async function inputKeyFor(name: string, args: unknown) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson([name, args])))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")
}

export function sealToken(tool: string, binding: string, task: TaskScope, operationId: string, inputKey: string, token: string) {
  return canonicalJson({ v: 2, tool, binding, session: task.sessionId, task: task.taskId,
    scope: task.toolScope ?? null, operationId, inputKey, token })
}

function mountOf(args: unknown): string | undefined {
  const mountId = args && typeof args === "object" && !Array.isArray(args) ? (args as { mountId?: unknown }).mountId : undefined
  return typeof mountId === "string" ? mountId : undefined
}

function ruleScope(scope?: ToolScope): ApprovalRule["scope"] {
  return scope && { id: scope.id, version: scope.version,
    ...(scope.membershipVersion !== undefined && { membershipVersion: scope.membershipVersion }) }
}

/** 只按校验后的目标和当前注册版本记住审批。工具重装或更换来源会使原规则失效。 */
export function approvalRuleFor(tool: string, binding: string, args: unknown, scope?: ToolScope): ApprovalRule {
  const mountId = mountOf(args)
  const bound = ruleScope(scope)
  return { tool, binding, ...(mountId !== undefined && { mountId }), ...(bound && { scope: bound }) }
}

export function ruleMatches(rule: ApprovalRule, expected: ApprovalRule): boolean {
  return canonicalJson(rule) === canonicalJson(expected)
}

/** 授权范围版本变化后，旧规则不再匹配任何调用，任务开始时清掉。 */
export function liveRules(rules: readonly ApprovalRule[], scope?: ToolScope): ApprovalRule[] {
  const current = canonicalJson(ruleScope(scope) ?? null)
  return rules.filter(rule => canonicalJson(rule.scope ?? null) === current)
}
