import { z } from "zod"
import { describe, failure, success } from "../../kernel/result.js"
import type { Result } from "../../interfaces/result.js"
import type { TaskOutcome } from "../../interfaces/task.js"
import type { McpSessionHost } from "../../interfaces/mcp.js"
import { answerSchema } from "../../interfaces/tools.js"

export type { McpSessionCapability, McpSessionHost } from "../../interfaces/mcp.js"

const sendArgs = z.strictObject({ text: z.string().min(1) })
const answerArgs = z.strictObject({
  callId: z.string().min(1),
  answers: z.array(answerSchema.extend({ questionId: answerSchema.shape.questionId.min(1) }).strict())
})

function spec(name: string, description: string, schema: z.ZodObject) {
  return { name, description, inputSchema: { ...z.toJSONSchema(schema), type: "object" as const } }
}

const tools = {
  send: spec("smith_send", "Send a user message to the Smith session selected by the host.", sendArgs),
  answer: spec("smith_answer", "Answer an outstanding question in the host-selected Smith session.", answerArgs)
}

// The approval token describes host state and stays inside Smith.
function present(result: Result<TaskOutcome>) {
  if (!result.ok || result.data.status !== "suspended" || result.data.suspension.reason !== "approval") return result
  const { reason, callId, preview } = result.data.suspension
  return success({ status: "suspended" as const, suspension: { reason, callId, preview } })
}

/** Handlers for an existing MCP server/SDK, independent of Node and the transport. */
export function createMcpSessionTools(host: McpSessionHost) {
  const grants = new Set(host.capabilities)
  let busy = false
  return {
    listTools: () => ({ tools: [...grants].map(capability => structuredClone(tools[capability])) }),
    async callTool(name: string, args: unknown, signal: AbortSignal) {
      const execute = async () => {
        if (signal.aborted) return failure("请求已取消")
        if (busy) return failure("会话正处理另一个请求")
        busy = true
        try {
          if (name === tools.send.name && grants.has("send")) {
            const input = sendArgs.safeParse(args)
            if (!input.success) return failure("smith_send 需要 text 文本")
            return present(await host.open(signal).send(input.data.text))
          }
          if (name === tools.answer.name && grants.has("answer")) {
            const input = answerArgs.safeParse(args)
            if (!input.success) return failure("smith_answer 需要 callId 和 answers")
            return present(await host.open(signal).answer(input.data.callId, input.data.answers))
          }
          return failure("未开放此会话能力")
        } catch (error) { return failure(signal.aborted ? "请求已取消" : describe(error)) }
        finally { busy = false }
      }
      const result = await execute()
      const structuredContent = { ...(signal.aborted ? failure("请求已取消") : result) }
      return { content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }],
        structuredContent, isError: !structuredContent.ok }
    }
  }
}
