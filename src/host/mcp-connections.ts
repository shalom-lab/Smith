import { waitWithSignal } from "../kernel/abort.js"
import { describe, failure, success } from "../kernel/result.js"
import type { Result } from "../interfaces/result.js"
import type { McpCatalogOptions, McpToolClient } from "../interfaces/mcp.js"
import type { GrantRule as Grant, ToolDefinition } from "../interfaces/tools.js"
import type { ToolRegistry } from "../kernel/tools/registry.js"
import { discoverMcpTools } from "../adapters/mcp/client.js"
import { ToolPermissions, type ToolGrants } from "./permissions.js"

type Entry = ToolDefinition
type Connection = {
  namespace: string
  controller: AbortController
  client?: McpToolClient
  catalog?: readonly Entry[]
  grants: Map<string, Grant>
  registrations: WeakMap<ToolRegistry, Map<string, string>>
  permissions: ToolPermissions
}

/** One transport per namespace. All attached registries share its catalog and lifetime. */
export class McpConnections {
  private readonly connections = new Map<string, Connection>()
  private readonly registries = new Map<ToolRegistry, AbortController>()

  list() {
    return [...this.connections].map(([namespace, connection]) => ({
      namespace, connected: !!connection.catalog, tools: [...connection.grants.keys()]
    }))
  }

  permissions(namespace: string) { return this.connections.get(namespace)?.permissions }

  grantsFor(registry: ToolRegistry, local: ToolGrants): ToolGrants {
    return { get: (name, registrationId) => {
      const source = registry.describe(name)?.source
      if (source?.kind !== "mcp") return local.get(name, registrationId)
      const connection = this.connections.get(source.namespace)
      const installed = connection?.registrations.get(registry)?.get(name)
      if (!installed || installed !== (registrationId ?? registry.get(name)?.registrationId)) return undefined
      return connection?.permissions.get(name)
    } }
  }

  private install(registry: ToolRegistry, owner: AbortController, connection: Connection, entries: readonly Entry[]) {
    if (!entries.length) return success(undefined)
    const result = registry.registerGroup({ tools: entries, source: { kind: "mcp", namespace: connection.namespace }, connection: AbortSignal.any([owner.signal, connection.controller.signal]) })
    if (result.ok) {
      const ids = new Map<string, string>()
      for (const tool of entries) {
        const id = registry.get(tool.name)?.registrationId
        if (id) ids.set(tool.name, id)
      }
      connection.registrations.set(registry, ids)
    }
    return result
  }

  attach(registry: ToolRegistry): Result<void> {
    if (this.registries.has(registry)) return success(undefined)
    const owner = new AbortController()
    for (const connection of this.connections.values()) {
      if (!connection.catalog) continue
      const result = this.install(registry, owner, connection, connection.catalog)
      if (!result.ok) { owner.abort(); return result }
    }
    this.registries.set(registry, owner)
    return success(undefined)
  }

  detach(registry: ToolRegistry) {
    this.registries.get(registry)?.abort()
    this.registries.delete(registry)
  }

  async connect(namespace: string, open: (signal: AbortSignal) => Promise<McpToolClient>,
    options: Omit<McpCatalogOptions, "connectionSignal"> = {}): Promise<Result<string[]>> {
    if (!/^[a-zA-Z0-9_-]{1,48}$/.test(namespace)) return failure("服务名须为 1 至 48 位字母、数字、下划线或短横线", 400)
    if (this.connections.has(namespace)) return failure("此服务名已连接或正在连接", 409)
    const controller = new AbortController()
    const grants = new Map<string, Grant>()
    const connection: Connection = { namespace, controller, grants, registrations: new WeakMap(), permissions: new ToolPermissions(grants) }
    this.connections.set(namespace, connection)
    try {
      const client = await waitWithSignal(controller.signal, async () => {
        const opened = await open(controller.signal)
        if (controller.signal.aborted) await opened.close?.()
        else connection.client = opened
        return opened
      })
      controller.signal.throwIfAborted()
      const catalog = await discoverMcpTools(namespace, client, controller.signal, { ...options, connectionSignal: controller.signal })
      if (!catalog.ok) return catalog
      controller.signal.throwIfAborted()
      for (const [registry, owner] of this.registries) {
        const installed = this.install(registry, owner, connection, catalog.data)
        if (!installed.ok) return installed
      }
      controller.signal.throwIfAborted()
      connection.catalog = catalog.data
      for (const entry of catalog.data) grants.set(entry.name, { visibility: "discoverable", permission: "ask" })
      return success([...grants.keys()])
    } catch (error) { return failure(describe(error)) }
    finally {
      if (!connection.catalog && this.connections.get(namespace) === connection) await this.disconnect(namespace)
    }
  }

  async disconnect(namespace: string): Promise<Result<void>> {
    const connection = this.connections.get(namespace)
    if (!connection) return success(undefined)
    this.connections.delete(namespace)
    connection.grants.clear()
    connection.controller.abort()
    try { await connection.client?.close?.(); return success(undefined) }
    catch (error) { return failure(describe(error)) }
  }

  async close() {
    for (const registry of this.registries.keys()) this.detach(registry)
    return Promise.all([...this.connections.keys()].map(name => this.disconnect(name)))
  }
}
