import { compileJsonSchema } from "../core/json-schema.js"
import { z } from "zod"
import { describe, failure, success } from "../core/result.js"
import { waitWithSignal } from "../core/abort.js"
import type { ToolRegistry } from "./registry.js"
import { createToolResultParser } from "./results.js"
import type { Result } from "../interfaces/result.js"
import type { McpToolClient, McpCatalogOptions, McpSchemaCompiler } from "../interfaces/mcp.js"
export type { McpToolClient, McpCatalogOptions, McpSchemaCompiler } from "../interfaces/mcp.js"

const jsonObject = z.record(z.string(), z.unknown())
const pageSchema = z.object({
  tools: z.array(z.object({ name: z.string().min(1), description: z.string().optional(), inputSchema: jsonObject })),
  nextCursor: z.string().min(1).optional()
})
const resultSchema = z.object({
  content: z.array(z.looseObject({ type: z.string() })), structuredContent: jsonObject.optional(), isError: z.boolean().optional()
})
const parseValidationResult = createToolResultParser(z.void())

const compileWithZod: McpSchemaCompiler = schema => {
  const validator = compileJsonSchema(schema)
  return input => {
    const result = validator.safeParse(input)
    return result.success ? success(undefined) : failure(result.error.message)
  }
}

async function modelToolName(namespace: string, name: string) {
  const candidate = "mcp__" + namespace + "__" + name
  if (/^[a-zA-Z0-9_-]{1,64}$/.test(candidate)) return candidate
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([namespace, name])))
  const suffix = Array.from(new Uint8Array(hash).slice(0, 8), byte => byte.toString(16).padStart(2, "0")).join("")
  return candidate.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 46) + "__" + suffix
}

/** The discovery signal bounds this call. Use connectionSignal to retire the catalog on disconnect. */
type RemoteEntry = Parameters<ToolRegistry["registerCatalog"]>[0][number]

export async function registerMcpTools(registry: ToolRegistry, namespace: string, client: McpToolClient,
  signal: AbortSignal, options: McpSchemaCompiler | McpCatalogOptions = {}): Promise<Result<string[]>> {
  const catalog = await loadMcpCatalog(namespace, client, signal, options)
  if (!catalog.ok) return catalog
  const added = registry.registerCatalog(catalog.data, typeof options === "function" ? undefined : options.connectionSignal)
  return added.ok ? success(catalog.data.map(entry => entry.name)) : added
}

/** Public discovery also allows standalone calls outside ToolRegistry. Keep those callbacks validating. */
export async function discoverMcpTools(namespace: string, client: McpToolClient,
  signal: AbortSignal, options: McpSchemaCompiler | McpCatalogOptions = {}): Promise<Result<RemoteEntry[]>> {
  const catalog = await loadMcpCatalog(namespace, client, signal, options)
  if (!catalog.ok) return catalog
  return success(catalog.data.map(entry => {
    const { guard, parseInput } = entry
    return {
      ...entry,
      async handler(input, ...rest) {
        const args = parseInput(input)
        return args.ok ? entry.handler(args.data, ...rest) : args
      },
      guard: guard && {
        revision: guard.revision,
        async prepare(input, ...rest) {
          const args = parseInput(input)
          return args.ok ? guard.prepare(args.data, ...rest) : args
        },
        async executeApproved(input, ...rest) {
          const args = parseInput(input)
          return args.ok ? guard.executeApproved(args.data, ...rest) : args
        }
      }
    } satisfies RemoteEntry
  }))
}

type ParsedEntry = RemoteEntry & Required<Pick<RemoteEntry, "parseInput">>

/** Internal installation path. The registry calls parseInput before preview and dispatch. */
export async function loadMcpCatalog(namespace: string, client: McpToolClient,
  signal: AbortSignal, options: McpSchemaCompiler | McpCatalogOptions = {}): Promise<Result<ParsedEntry[]>> {
  try {
    if (!namespace.trim()) return failure("缺少 MCP 服务名称")
    const { compileSchema = compileWithZod, guardFor, categoryFor, readOnlyFor, connectionSignal, maxPages = 64, maxTools = 1024 } =
      typeof options === "function" ? { compileSchema: options } : options
    if (![maxPages, maxTools].every(n => Number.isSafeInteger(n) && n > 0)) return failure("MCP 目录上限须为正整数")
    const entries: ParsedEntry[] = []
    const discovery = connectionSignal ? AbortSignal.any([signal, connectionSignal]) : signal
    const callRemote = client.callTool.bind(client)
    const cursors = new Set<string>()
    let cursor: string | undefined
    do {
      if (cursors.size >= maxPages) return failure("MCP 目录超过页数上限")
      const raw = await waitWithSignal(discovery, () => client.listTools(cursor === undefined ? {} : { cursor }, { signal: discovery }))
      discovery.throwIfAborted()
      if (raw && typeof raw === "object" && "tools" in raw && Array.isArray(raw.tools) &&
          raw.tools.length > maxTools - entries.length) return failure("MCP 目录超过工具数上限")
      const page = pageSchema.parse(raw)
      for (const tool of page.tools) {
        if (tool.inputSchema.type !== "object") return failure("MCP 工具输入必须为对象：" + tool.name)
        const inputSchema = structuredClone(tool.inputSchema)
        const validate = compileSchema(inputSchema)
        const parseArgs = (input: unknown) => {
          const args = jsonObject.safeParse(input)
          if (!args.success) return failure("MCP 工具输入必须为对象")
          const checked = parseValidationResult(validate(args.data), tool.name + ".validate")
          return checked.ok ? success(args.data) : checked
        }
        const hostGuard = guardFor?.(tool.name)
        const prepare = hostGuard?.prepare.bind(hostGuard)
        const commit = hostGuard?.executeApproved.bind(hostGuard)
        entries.push({
          name: await modelToolName(namespace, tool.name), description: tool.description ?? tool.name, inputSchema,
          source: { kind: "mcp", namespace, remoteName: tool.name }, category: categoryFor?.(tool.name),
          readOnly: readOnlyFor?.(tool.name) === true,
          capabilities: client.capabilities?.(tool.name) ?? ["network"],
          parseInput: parseArgs,
          guard: prepare && commit && {
            revision: hostGuard?.revision,
            prepare: (input, signal, execution) => prepare(input as Record<string, unknown>, signal, execution),
            executeApproved: (input, token, signal, progress, context) =>
              commit(input as Record<string, unknown>, token, signal, progress, context)
          },
          async handler(input, signal, _progress, context) {
            signal.throwIfAborted()
            const active = connectionSignal ? AbortSignal.any([connectionSignal, signal]) : signal
            const result = resultSchema.parse(await waitWithSignal(active, () =>
              callRemote({ name: tool.name, arguments: input as Record<string, unknown> }, { signal: active, operationId: context.operationId })))
            signal.throwIfAborted()
            if (result.isError) {
              const msg = result.content.filter(block => block.type === "text" && typeof block.text === "string")
                .map(block => block.text).join("\n")
              return failure(msg || "MCP 工具执行失败")
            }
            return success(result)
          }
        })
      }
      cursor = page.nextCursor
      if (cursor !== undefined) {
        if (cursors.has(cursor)) return failure("MCP 工具目录游标重复")
        cursors.add(cursor)
      }
    } while (cursor !== undefined)
    discovery.throwIfAborted()
    return success(entries)
  } catch (error) { return failure(describe(error)) }
}
