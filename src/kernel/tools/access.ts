import { failure, success } from "../result.js"
import type { RegisteredTool } from "./registry.js"
import type { Result } from "../../interfaces/result.js"
import type { GrantRule, ToolAccess, ToolGrant, ToolGrantRules, ToolPolicy } from "../../interfaces/tools.js"

type Grant = ToolAccess["tools"][string]

export function normalizeGrant(rule: GrantRule): ToolGrant | undefined {
  if (rule === "resident" || rule === "discoverable") return { visibility: rule, permission: "allow" }
  if (!rule || typeof rule !== "object") return undefined
  const { visibility, permission } = rule
  if ((visibility !== "resident" && visibility !== "discoverable") ||
    (permission !== "allow" && permission !== "ask" && permission !== "deny")) return undefined
  return { visibility, permission }
}

/** 同一策略同时用于静态授权和运行时的动态授权视图。 */
export function permitsTool(tool: RegisteredTool, policy: ToolPolicy & { planOnly?: boolean }) {
  const { capabilities, readOnly, planSafe } = tool.def
  if (policy.allowNetwork === false && capabilities?.includes("network")) return false
  if ((policy.allowDelete === false || policy.planOnly) && capabilities?.includes("delete")) return false
  return !policy.planOnly || planSafe === true || (tool.source.kind !== "mcp" && readOnly === true)
}

/** 按名称的规则优先于分类授权。工具的执行形式不改变宿主指定的审批策略。 */
export function buildAccess(tools: Iterable<RegisteredTool>, rules: ToolGrantRules, policy: ToolPolicy = {}): Result<ToolAccess> {
  const allowNetwork = policy.allowNetwork !== false
  const allowDelete = policy.allowDelete !== false
  const granted: Record<string, Grant> = Object.create(null)
  for (const tool of tools) {
    const { name } = tool.def
    const named = rules.tools && Object.hasOwn(rules.tools, name) ? rules.tools[name] : undefined
    const rule = named ?? (rules.categories && Object.hasOwn(rules.categories, tool.category) ? rules.categories[tool.category] : undefined)
    if (rule === undefined) continue
    const normalized = normalizeGrant(rule)
    if (!normalized) return failure("工具授权规则无效：" + name, 400)
    if (normalized.permission === "deny" || !permitsTool(tool, policy)) continue
    granted[name] = { ...normalized, registrationId: tool.registrationId }
  }
  return success({ tools: granted, allowNetwork, allowDelete })
}

/** 子任务的授权：只保留双方都有、且来自同一次注册的工具，取更严的可见性和权限。 */
export function narrowAccess(parent: ToolAccess, child: ToolAccess): ToolAccess {
  const tools: Record<string, Grant> = Object.create(null)
  for (const [name, grant] of Object.entries(child.tools)) {
    if (!grant || grant.permission === "deny") continue
    const limit = parent.tools[name]
    if (!limit || limit.permission === "deny" || limit.registrationId !== grant.registrationId) continue
    tools[name] = {
      visibility: grant.visibility === "discoverable" || limit.visibility === "discoverable" ? "discoverable" : "resident",
      permission: grant.permission === "ask" || limit.permission === "ask" ? "ask" : "allow",
      registrationId: grant.registrationId
    }
  }
  return { tools, allowNetwork: parent.allowNetwork && child.allowNetwork, allowDelete: parent.allowDelete && child.allowDelete,
    ...(parent.allowToolDiscovery === false || child.allowToolDiscovery === false ? { allowToolDiscovery: false } : {}),
    ...(parent.planOnly || child.planOnly ? { planOnly: true } : {}) }
}
