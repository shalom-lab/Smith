import type { Grant, ToolGrants, ToolRegistry } from "./registry.js"

export interface ToolGrantRules {
  /** Capture the currently installed tools in each category. */
  readonly categories?: Readonly<Record<string, Grant>>
  /** An explicit name takes precedence and follows the same name-based semantics as an ordinary grants map. */
  readonly tools?: Readonly<Record<string, Grant>>
}

function snapshotGrant(grant: Grant): Grant {
  return typeof grant === "string" ? grant : Object.freeze({ ...grant })
}

/** Build a grant lookup for this registry, for Smith.open or AgentRole.grants.
 * New or replaced registrations require a fresh category grant from the host.
 * Runtime-only tools such as ask_user and spawn_agent keep their own controls.
 */
export function createToolGrants(registry: ToolRegistry, rules: ToolGrantRules): ToolGrants {
  const grants = new Map<string, { grant: Grant; registrationId?: string }>()
  const categories = new Map(Object.entries(rules.categories ?? {}))
  if (categories.size) {
    for (const tool of registry.list()) {
      const grant = categories.get(tool.category)
      const registrationId = registry.registrationId(tool.name)
      if (grant && registrationId) grants.set(tool.name, { grant: snapshotGrant(grant), registrationId })
    }
  }
  for (const [name, grant] of Object.entries(rules.tools ?? {})) {
    grants.set(name, { grant: snapshotGrant(grant) })
  }
  return { get(name, registrationId) {
    const entry = grants.get(name)
    if (entry?.registrationId && entry.registrationId !== (registrationId ?? registry.registrationId(name))) return undefined
    return entry?.grant
  } }
}
