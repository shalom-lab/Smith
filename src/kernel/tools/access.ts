import { failure, success } from "../result.js"
import { isApprovable } from "./definition.js"
import type { RegisteredTool } from "./registry.js"
import type { Result } from "../../interfaces/result.js"
import type { GrantRule, ToolAccess, ToolGrant, ToolGrantRules, ToolPolicy } from "../../interfaces/tools.js"

type Grant = ToolAccess["tools"][string]

function normalize(rule: GrantRule): ToolGrant | undefined {
  if (rule === "resident" || rule === "discoverable") return { visibility: rule, permission: "allow" }
  if (!rule || typeof rule !== "object") return undefined
  const { visibility, permission } = rule
  if ((visibility !== "resident" && visibility !== "discoverable") ||
    (permission !== "allow" && permission !== "ask" && permission !== "deny")) return undefined
  return { visibility, permission }
}

/**
 * 按名称的规则优先于分类规则。拒绝和受能力限制的工具不进入授权。
 * 只能直接执行的工具无法询问：按名称授权为询问时报错；分类授权为询问时，只读工具直接允许，
 * 有副作用的工具拒绝，避免整类授权意外放宽。
 */
export function buildAccess(tools: Iterable<RegisteredTool>, rules: ToolGrantRules, policy: ToolPolicy = {}): Result<ToolAccess> {
  const allowNetwork = policy.allowNetwork !== false
  const allowDelete = policy.allowDelete !== false
  const granted: Record<string, Grant> = {}
  for (const tool of tools) {
    const { name, capabilities = [] } = tool.def
    const named = rules.tools && Object.hasOwn(rules.tools, name) ? rules.tools[name] : undefined
    const rule = named ?? (rules.categories && Object.hasOwn(rules.categories, tool.category) ? rules.categories[tool.category] : undefined)
    if (rule === undefined) continue
    const normalized = normalize(rule)
    if (!normalized) return failure("工具授权规则无效：" + name, 400)
    let grant = normalized
    if (grant.permission === "ask" && !isApprovable(tool.def)) {
      if (named !== undefined) return failure(name + " 只能直接执行，不能授权为询问", 400)
      grant = { ...grant, permission: tool.def.readOnly ? "allow" : "deny" }
    }
    if (grant.permission === "deny" || (!allowNetwork && capabilities.includes("network")) ||
      (!allowDelete && capabilities.includes("delete"))) continue
    granted[name] = { ...grant, registrationId: tool.registrationId }
  }
  return success({ tools: granted, allowNetwork, allowDelete })
}

/** 子任务的授权：只保留双方都有、且来自同一次注册的工具，取更严的可见性和权限。 */
export function narrowAccess(parent: ToolAccess, child: ToolAccess): ToolAccess {
  const tools: Record<string, Grant> = {}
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
  return { tools, allowNetwork: parent.allowNetwork && child.allowNetwork, allowDelete: parent.allowDelete && child.allowDelete }
}
