import { z } from "zod"
import { describe, failure, success, type Result } from "../core/result.js"
import { waitWithSignal } from "../core/abort.js"
import type { GuardedTool, ToolCapability, ToolRegistry } from "./registry.js"
import type { ToolCategory } from "./categories.js"
import { createToolResultParser } from "./results.js"

/** The host owns the MCP transport, handshake, credentials and connection lifetime. */
export interface McpToolClient {
  /** Trusted host classification. HTTP transports default to network access. */
  capabilities?(name: string): readonly ToolCapability[]
  listTools(params: { cursor?: string }, options: { signal: AbortSignal }): Promise<unknown>
  callTool(params: { name: string; arguments: Record<string, unknown> },
    options: { signal: AbortSignal; operationId: string }): Promise<unknown>
}
const jsonObject = z.record(z.string(), z.unknown())
const pageSchema = z.object({
  tools: z.array(z.object({ name: z.string().min(1), description: z.string().optional(), inputSchema: jsonObject })),
  nextCursor: z.string().min(1).optional()
})
const resultSchema = z.object({
  content: z.array(z.looseObject({ type: z.string() })), structuredContent: jsonObject.optional(), isError: z.boolean().optional()
})
export type McpSchemaCompiler = (schema: Record<string, unknown>) => (args: unknown) => Result<void>
export interface McpCatalogOptions {
  compileSchema?: McpSchemaCompiler
  /** Only the host assigns domain categories, which can be used when granting registered tools. */
  categoryFor?: (remoteName: string) => ToolCategory | undefined
  /** A distinct signal per live connection. Closing it unregisters the tools that still belong to that connection. */
  connectionSignal?: AbortSignal
  /** The host must implement read-only preview and atomic conditional commit at the target. */
  guardFor?: (remoteName: string) => GuardedTool<Record<string, unknown>, unknown> | undefined
  maxPages?: number
  maxTools?: number
}
const parseValidationResult = createToolResultParser(z.void())

// Zod's JSON Schema importer ignores some assertion keywords. Reject those contracts
// at registration; hosts can inject a full draft-specific validator when needed.
const annotations = ["$schema", "$id", "description", "title", "default", "examples", "$comment"]
const supported: Record<string, string[]> = {
  object: ["properties", "required", "additionalProperties"], array: ["items", "minItems", "maxItems"],
  string: ["minLength", "maxLength", "pattern"], number: ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"],
  integer: ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"], boolean: [], null: []
}
function checkSchema(value: unknown) {
  if (typeof value === "boolean") return
  const schema = jsonObject.parse(value)
  const type = schema.type
  const keys = Object.keys(schema).filter(key => !annotations.includes(key))
  if (type !== undefined && (typeof type !== "string" || !Object.hasOwn(supported, type))) {
    throw new Error("此 MCP schema 需要宿主提供校验器")
  }
  // enum/const short-circuit the Zod importer. Combining them with other
  // assertions needs a full validator. A matching primitive type is redundant.
  if ("enum" in schema || "const" in schema) {
    const values = "enum" in schema ? schema.enum : [schema.const]
    if (!Array.isArray(values) || keys.some(key => !["type", "enum", "const"].includes(key)) ||
        ("enum" in schema && "const" in schema) || values.some(val =>
          (val !== null && !["boolean", "number", "string"].includes(typeof val)) ||
          (type !== undefined && (type === "integer" ? !Number.isInteger(val) : type !== (val === null ? "null" : typeof val))))) {
      throw new Error("此 MCP 枚举 schema 需要宿主提供校验器")
    }
    return
  }
  const allowed = typeof type === "string" ? ["type", ...supported[type]] : []
  const unsupported = keys.find(key => !allowed.includes(key))
  if (unsupported) throw new Error("此 MCP schema 关键字需要宿主提供校验器：" + unsupported)
  if (type === "object") {
    const props = schema.properties === undefined ? {} : jsonObject.parse(schema.properties)
    for (const child of Object.values(props)) checkSchema(child)
    if (schema.required !== undefined && (!Array.isArray(schema.required) ||
        schema.required.some(key => typeof key !== "string" || !Object.hasOwn(props, key)))) {
      throw new Error("此 MCP required 定义需要宿主提供校验器")
    }
    if (schema.additionalProperties !== undefined) checkSchema(schema.additionalProperties)
  }
  if (type === "array") {
    if (schema.items !== undefined) checkSchema(schema.items)
    else if ("minItems" in schema || "maxItems" in schema) throw new Error("此数组长度约束需要宿主提供校验器")
  }
}
const compileWithZod: McpSchemaCompiler = schema => {
  checkSchema(schema)
  const validator = z.fromJSONSchema(schema)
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
export async function registerMcpTools(registry: ToolRegistry, namespace: string, client: McpToolClient,
  signal: AbortSignal, options: McpSchemaCompiler | McpCatalogOptions = {}): Promise<Result<string[]>> {
  try {
    if (!namespace.trim()) return failure("缺少 MCP 服务名称")
    const { compileSchema = compileWithZod, guardFor, categoryFor, connectionSignal, maxPages = 64, maxTools = 1024 } =
      typeof options === "function" ? { compileSchema: options } : options
    if (![maxPages, maxTools].every(n => Number.isSafeInteger(n) && n > 0)) return failure("MCP 目录上限须为正整数")
    const entries: Parameters<ToolRegistry["registerCatalog"]>[0][number][] = []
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
          capabilities: client.capabilities?.(tool.name) ?? ["network"],
          guard: prepare && commit && {
            revision: hostGuard?.revision,
            async prepare(input, signal, execution) {
              const args = parseArgs(input)
              return args.ok ? prepare(args.data, signal, execution) : args
            },
            async executeApproved(input, token, signal, progress, context) {
              const args = parseArgs(input)
              return args.ok ? commit(args.data, token, signal, progress, context) : args
            }
          },
          async handler(input, signal, _progress, context) {
            const args = parseArgs(input)
            if (!args.ok) return args
            signal.throwIfAborted()
            const result = resultSchema.parse(await callRemote({ name: tool.name, arguments: args.data },
              { signal, operationId: context.operationId }))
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
    const added = registry.registerCatalog(entries, connectionSignal)
    return added.ok ? success(entries.map(entry => entry.name)) : added
  } catch (error) { return failure(describe(error)) }
}
