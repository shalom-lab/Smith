import { failure, success } from "../kernel/result.js"
import type { GrantRule as Grant, Permission, ToolAccess } from "../interfaces/tools.js"
import type { Result } from "../interfaces/result.js"
import type { ToolRegistry } from "../kernel/tools/registry.js"

export interface ToolGrants { get(name: string, registrationId?: string): Grant | undefined }

export const toolPermissions = ["allow", "ask", "deny"] as const

/** Reusable host defaults. Only registered, explicitly listed tools are candidates. */
export function standardToolGrants(): Map<string, Grant> {
  const defaults = new Map<string, Grant>()
  for (const name of ["list_mounts", "list_files", "read_file", "search_history", "read_message",
    "list_notes", "read_note", "plan", "list_prompt_presets", "read_prompt_preset", "report_status", "read_diagnostics"])
    defaults.set(name, "discoverable")
  for (const name of ["write_file", "edit_file", "save_note"])
    defaults.set(name, { visibility: "discoverable", permission: "ask" })
  return defaults
}

/** Live preferences within a host's explicit grant set. A host denial always wins. */
export class ToolPermissions implements ToolGrants {
  private readonly overrides = new Map<string, Permission>()
  constructor(private readonly defaults: ToolGrants) {}

  get(name: string, registrationId?: string): Grant | undefined {
    const base = this.defaults.get(name, registrationId)
    const permission = this.overrides.get(name)
    if (!base || !permission || (typeof base !== "string" && base.permission === "deny")) return base
    return { visibility: typeof base === "string" ? base : base.visibility, permission }
  }

  set(name: string, permission: Permission | null): Result<void> {
    if (permission === null) {
      this.overrides.delete(name)
      return success(undefined)
    }
    const base = this.defaults.get(name)
    if (!base || (typeof base !== "string" && base.permission === "deny")) return failure("宿主未开放此工具", 403)
    if (!toolPermissions.includes(permission)) return failure("无效的工具权限", 400)
    this.overrides.set(name, permission)
    return success(undefined)
  }

  reset() { this.overrides.clear() }
}

/** Bind only currently registered tools. Live preferences can revoke, never replace, a registration. */
export function liveAccess(registry: ToolRegistry, grants: ToolGrants): ToolAccess {
  const tools = Object.create(null)
  for (const { name } of registry.list()) {
    const id = registry.get(name)!.registrationId
    const current = () => grants.get(name, id)
    if (!current()) continue
    Object.defineProperty(tools, name, { enumerable: true, get() {
      const rule = current()
      if (!rule || typeof rule !== "string" && rule.permission === "deny") return undefined
      return { registrationId: id, ...(typeof rule === "string" ? { visibility: rule, permission: "allow" } : rule) }
    } })
  }
  return { tools, allowNetwork: true, allowDelete: true }
}
