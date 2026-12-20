import { SMITH_VERSION } from "../kernel/version.js"
import { z } from "zod"
import { fetchWithSignal, readJson, readSseData } from "../kernel/response-stream.js"
import type { McpToolClient } from "../interfaces/mcp.js"

const protocol = "2025-06-18"
const maxBytes = 8 * 1024 * 1024
const reply = z.object({
  jsonrpc: z.literal("2.0"), id: z.number(), result: z.unknown().optional(),
  error: z.object({ code: z.number() }).optional()
})

/** Streamable HTTP client for the MCP tools subset. Credentials belong to this connection only. */
export async function openMcpHttp(endpoint: string, signal: AbortSignal,
  options: { token?: string; fetch?: typeof fetch } = {}): Promise<McpToolClient> {
  const url = new URL(endpoint)
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  if ((url.protocol !== "https:" && !(loopback && url.protocol === "http:")) || url.username || url.password || url.hash)
    throw new Error("请使用 HTTPS 服务地址或本机 HTTP 地址，凭据请单独填写")
  const request = options.fetch ?? fetch
  const headers = new Headers({ Accept: "application/json, text/event-stream", "Content-Type": "application/json" })
  if (options.token) headers.set("Authorization", "Bearer " + options.token)
  const lifetime = new AbortController()
  let sequence = 0
  async function post(method: string, params: object, caller: AbortSignal, notification = false) {
    const active = AbortSignal.any([signal, caller, lifetime.signal, AbortSignal.timeout(60000)])
    const requestId = notification ? undefined : ++sequence
    const response = await fetchWithSignal(request, url, active, { method: "POST", headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) })
    if (!response.ok || notification) {
      void response.body?.cancel().catch(() => {})
      if (!response.ok) throw new Error("MCP 请求失败，HTTP " + response.status)
      return
    }
    const session = response.headers.get("Mcp-Session-Id")
    if (method === "initialize" && session) headers.set("Mcp-Session-Id", session)
    function result(raw: unknown) {
      const envelope = reply.parse(raw)
      if (envelope.id !== requestId) throw new Error("MCP 响应 ID 不匹配")
      if (envelope.error) throw new Error("MCP 服务返回错误 " + envelope.error.code)
      if (envelope.result === undefined) throw new Error("MCP 响应缺少结果")
      return envelope.result
    }
    if (response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream")) {
      for await (const data of readSseData(response, active, maxBytes)) {
        const message = JSON.parse(data)
        if (message?.id === requestId && !message.method) return result(message)
      }
      throw new Error("MCP 响应流结束前未收到对应结果")
    }
    return result(await readJson(response, active, maxBytes))
  }
  async function close() {
    if (lifetime.signal.aborted) return
    lifetime.abort()
    if (!headers.has("Mcp-Session-Id")) return
    const response = await fetchWithSignal(request, url, AbortSignal.timeout(5000), { method: "DELETE", headers })
    void response.body?.cancel().catch(() => {})
    if (!response.ok && ![404, 405].includes(response.status)) throw new Error("无法结束远端 MCP 会话")
  }
  try {
    const initialized = await post("initialize", { protocolVersion: protocol, capabilities: {},
      clientInfo: { name: "smith", version: SMITH_VERSION } }, signal)
    const info = z.object({ protocolVersion: z.enum([protocol, "2025-03-26", "2025-11-25"]),
      capabilities: z.object({ tools: z.object({}) }) }).safeParse(initialized)
    if (!info.success) throw new Error("服务未提供兼容的 MCP 工具协议")
    headers.set("MCP-Protocol-Version", info.data.protocolVersion)
    await post("notifications/initialized", {}, signal, true)
    return {
      listTools: (params, context) => post("tools/list", params, context.signal),
      callTool: (params, context) => post("tools/call", params, context.signal),
      close
    }
  } catch (error) {
    await close().catch(() => {})
    throw error
  }
}
