import { SMITH_VERSION } from "../src/index.js"
import process from "node:process"
import { createInterface } from "node:readline"
import { z } from "zod"
import { success } from "../src/kernel/result.js"
import { Smith } from "../src/smith.js"
import { createMcpSessionTools } from "../src/adapters/mcp/server.js"

// Local MCP stdio example. Only the tools capability is negotiated.
const supportedVersion = "2025-11-25"
const smith = new Smith({ currentModel: () => ({
  model: { providerId: "local", modelId: "echo" }, capabilities: { tools: false, vision: false },
  budget: { window: 16000, reserve: 256, monotonic: true, count: request => JSON.stringify(request).length },
  adapter: { async generate({ messages }, signal) {
    signal.throwIfAborted()
    const last = messages.at(-1)
    return success({ role: "assistant", content: last?.role === "user" ? last.content : "" })
  } }
}) })
const api = createMcpSessionTools({ capabilities: ["send"], open: abortSignal => {
  const runtime = smith.open({ sessionId: "mcp-demo", systemPrompt: "Echo the user's text.", allowAskUser: false, abortSignal })
  return { send: text => runtime.send(text), answer: (callId, answers) => runtime.command({ kind: "answer", callId, answers }) }
} })
const exposed = new Set(api.listTools().tools.map(tool => tool.name))
const idType = z.union([z.string(), z.number().int()])
type Id = z.infer<typeof idType>
const request = z.object({ jsonrpc: z.literal("2.0"), method: z.string(), id: idType.optional(), params: z.unknown().optional() })
const initialize = z.object({ protocolVersion: z.string().min(1), capabilities: z.object({}),
  clientInfo: z.object({ name: z.string(), version: z.string() }) })
const call = z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()).optional() })
const active = new Map<Id, AbortController>()
let phase: "new" | "negotiated" | "ready" = "new"
let closed = false

function write(id: Id | null, response: object) {
  if (!closed) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...response }) + "\n")
}
function error(id: Id | null, code: number, message: string) { write(id, { error: { code, message } }) }

async function receive(line: string) {
  if (closed) return
  let value: unknown
  try { value = JSON.parse(line) } catch { return error(null, -32700, "Parse error") }
  const parsed = request.safeParse(value)
  if (!parsed.success) return error(null, -32600, "Invalid request")
  const { id, method, params } = parsed.data
  if (id === undefined) {
    if (phase === "negotiated" && method === "notifications/initialized") phase = "ready"
    if (method === "notifications/cancelled") {
      const cancel = z.object({ requestId: idType }).safeParse(params)
      if (cancel.success) active.get(cancel.data.requestId)?.abort()
    }
    return
  }
  if (active.has(id)) return error(id, -32600, "Duplicate request id")
  if (method === "ping") return write(id, { result: {} })
  if (method === "initialize") {
    if (phase !== "new") return error(id, -32600, "Already initialized")
    if (!initialize.safeParse(params).success) return error(id, -32602, "Invalid initialize params")
    phase = "negotiated"
    // The client disconnects if it does not support the version offered by this server.
    return write(id, { result: { protocolVersion: supportedVersion, capabilities: { tools: {} },
      serverInfo: { name: "smith-session-demo", version: SMITH_VERSION } } })
  }
  if (phase !== "ready") return error(id, -32002, "Server not initialized")
  if (method === "tools/list") {
    if (!z.object({ cursor: z.never().optional() }).optional().safeParse(params).success)
      return error(id, -32602, "Invalid tools/list params or cursor")
    return write(id, { result: api.listTools() })
  }
  if (method !== "tools/call") return error(id, -32601, "Method not found")
  const input = call.safeParse(params)
  if (!input.success) return error(id, -32602, "Invalid tools/call params")
  if (!exposed.has(input.data.name)) return error(id, -32602, "Unknown tool")
  const controller = new AbortController()
  active.set(id, controller)
  try {
    const result = await api.callTool(input.data.name, input.data.arguments ?? {}, controller.signal)
    if (!controller.signal.aborted) write(id, { result })
  } catch {
    if (!controller.signal.aborted) error(id, -32603, "Internal error")
  } finally { active.delete(id) }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
function shutdown() {
  if (closed) return
  closed = true
  for (const controller of active.values()) controller.abort()
  lines.close()
  process.stdin.destroy()
  smith.close()
}

function transportError(error: NodeJS.ErrnoException) {
  // When the client has already detached its reader, an outstanding reply can hit a broken pipe.
  if (!closed && error.code !== "EPIPE" && error.code !== "ECONNRESET") {
    process.exitCode = 1
    console.error("MCP stdio transport failed", error.code ?? error.name)
  }
  shutdown()
}
lines.on("error", transportError)
process.stdout.on("error", transportError)
process.stdout.on("close", shutdown)
lines.on("line", line => { void receive(line) })
lines.on("close", shutdown)
