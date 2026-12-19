import { z } from "zod"
import { describe, failure, success } from "../../kernel/result.js"
import { waitWithSignal } from "../../kernel/abort.js"
import type { ToolRegistry } from "../../kernel/tools/registry.js"
import { createToolResultParser } from "../../kernel/tools/results.js"
import { confirmInvocation, defineTool } from "../../kernel/tools/definition.js"
import type { Result } from "../../interfaces/result.js"
import type { ToolDefinition } from "../../interfaces/tools.js"
import type { McpToolClient, McpCatalogOptions, McpSchemaCompiler } from "../../interfaces/mcp.js"
export type { McpToolClient, McpCatalogOptions, McpSchemaCompiler } from "../../interfaces/mcp.js"

const jsonObject = z.record(z.string(), z.unknown())
const pageSchema = z.object({
  tools: z.array(z.object({ name: z.string().min(1), description: z.string().optional(), inputSchema: jsonObject,
    annotations: z.looseObject({ readOnlyHint: z.boolean().optional(), idempotentHint: z.boolean().optional() }).optional() })),
  nextCursor: z.string().min(1).optional()
})
const resultSchema = z.object({
  content: z.array(z.looseObject({ type: z.string() })), structuredContent: jsonObject.optional(), isError: z.boolean().optional()
})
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

/**
 * 列出远端工具并整批注册。远端声明 readOnlyHint 的按只读处理，声明 idempotentHint 的按幂等处理；
 * 其余工具停止或崩溃后无法核实，checkOutcome 返回结果未知。discovery 信号只限制这次列目录，
 * connectionSignal 结束时撤下这条连接的全部工具。
 */
export async function registerMcpTools(registry: ToolRegistry, namespace: string, client: McpToolClient,
  signal: AbortSignal, options: McpSchemaCompiler | McpCatalogOptions = {}): Promise<Result<string[]>> {
  const found = await discoverMcpTools(namespace, client, signal, options)
  if (!found.ok) return found
  const connection = typeof options === "function" ? undefined : options.connectionSignal
  const added = registry.registerAll(found.data, { source: { kind: "mcp", namespace }, connection })
  return added.ok ? success(found.data.map(tool => tool.name)) : added
}

export async function discoverMcpTools(namespace: string, client: McpToolClient, signal: AbortSignal,
  options: McpSchemaCompiler | McpCatalogOptions = {}): Promise<Result<ToolDefinition[]>> {
  try {
    if (!namespace.trim()) return failure("缺少 MCP 服务名称")
    const { compileSchema = compileWithZod, approvalFor, categoryFor, connectionSignal, timeoutMs, maxPages = 64, maxTools = 1024 } =
      typeof options === "function" ? { compileSchema: options } : options
    if (![maxPages, maxTools].every(n => Number.isSafeInteger(n) && n > 0)) return failure("MCP 目录上限须为正整数")
    const tools: ToolDefinition[] = []
    const discovery = connectionSignal ? AbortSignal.any([signal, connectionSignal]) : signal
    const callRemote = client.callTool.bind(client)
    const cursors = new Set<string>()
    let cursor: string | undefined
    do {
      if (cursors.size >= maxPages) return failure("MCP 目录超过页数上限")
      const raw = await waitWithSignal(discovery, () => client.listTools(cursor === undefined ? {} : { cursor }, { signal: discovery }))
      discovery.throwIfAborted()
      if (raw && typeof raw === "object" && "tools" in raw && Array.isArray(raw.tools) &&
          raw.tools.length > maxTools - tools.length) return failure("MCP 目录超过工具数上限")
      const page = pageSchema.parse(raw)
      for (const tool of page.tools) {
        if (tool.inputSchema.type !== "object") return failure("MCP 工具输入必须为对象：" + tool.name)
        const inputSchema = structuredClone(tool.inputSchema)
        const validate = compileSchema(inputSchema)
        const input = z.unknown().transform((value, ctx) => {
          const args = jsonObject.safeParse(value)
          if (!args.success) { ctx.addIssue({ code: "custom", message: "MCP 工具输入必须为对象" }); return z.NEVER }
          const checked = parseValidationResult(validate(args.data), tool.name + ".validate")
          if (!checked.ok) { ctx.addIssue({ code: "custom", message: checked.msg }); return z.NEVER }
          return args.data
        })
        const readOnly = typeof options !== "function" && options.readOnlyFor ? options.readOnlyFor(tool.name) : tool.annotations?.readOnlyHint === true
        const idempotent = tool.annotations?.idempotentHint === true
        const meta = {
          name: await modelToolName(namespace, tool.name), description: tool.description ?? tool.name, input, inputSchema,
          ...(categoryFor?.(tool.name) !== undefined && { category: categoryFor(tool.name) }),
          capabilities: client.capabilities?.(tool.name) ?? ["network" as const],
          ...(typeof options !== "function" && options.readOnlyFor && readOnly && { planSafe: true }),
          ...(readOnly && { readOnly }), ...(idempotent && { idempotent }), ...(timeoutMs !== undefined && { timeoutMs }),
          ...(!readOnly && !idempotent && { checkOutcome: async () => success({ status: "unknown" as const }) })
        }
        const approval = approvalFor?.(tool.name)
        tools.push(approval ? defineTool({
          ...meta, ...(approval.approvalId !== undefined && { approvalId: approval.approvalId }),
          prepare: (args, ctx) => approval.prepare(args, ctx),
          commit: (args, token, ctx) => approval.commit(args, token, ctx)
        }) : confirmInvocation({
          ...meta,
          async run(args, { signal, operationId }) {
            const callSignal = connectionSignal ? AbortSignal.any([signal, connectionSignal]) : signal
            const result = resultSchema.parse(await waitWithSignal(callSignal, () => callRemote({ name: tool.name, arguments: args }, { signal: callSignal, operationId })))
            callSignal.throwIfAborted()
            if (result.isError) {
              const msg = result.content.filter(block => block.type === "text" && typeof block.text === "string")
                .map(block => block.text).join("\n")
              return failure(msg || "MCP 工具执行失败")
            }
            return success(result)
          }
        }))
      }
      cursor = page.nextCursor
      if (cursor !== undefined) {
        if (cursors.has(cursor)) return failure("MCP 工具目录游标重复")
        cursors.add(cursor)
      }
    } while (cursor !== undefined)
    discovery.throwIfAborted()
    return success(tools)
  } catch (error) { return failure(describe(error)) }
}
