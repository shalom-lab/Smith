import { z } from "zod"
import { describe, failure, success, type Result } from "../core/result.js"
import type { AgentRuntime, Outcome } from "../runtime/agent.js"

export type McpSessionCapability = "run" | "resume"
export interface McpSessionHost {
  /** Bind the same authorized session and grants. The signal belongs only to this request. */
  open(signal: AbortSignal): Pick<AgentRuntime, "run" | "resume">
  capabilities: readonly McpSessionCapability[]
}

const runArgs = z.strictObject({ input: z.string().min(1) })
const resumeArgs = z.strictObject({
  callId: z.string().min(1),
  answers: z.array(z.strictObject({ questionId: z.string().min(1), text: z.string().optional(),
    optionIds: z.array(z.string()).optional(), otherText: z.string().optional() }))
})

function spec(name: string, description: string, schema: z.ZodObject) {
  return { name, description, inputSchema: { ...z.toJSONSchema(schema), type: "object" as const } }
}

const tools = {
  run: spec("smith_run", "Send input to the Smith session selected by the host.", runArgs),
  resume: spec("smith_resume", "Answer an outstanding question in the host-selected Smith session.", resumeArgs)
}

function present(result: Result<Outcome>) {
  if (!result.ok || result.data.status !== "waiting_approval") return result
  const { approvalId, preview } = result.data.pending
  return success({ status: "waiting_approval" as const, pending: { approvalId, preview } })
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
          if (name === tools.run.name && grants.has("run")) {
            const input = runArgs.safeParse(args)
            if (!input.success) return failure("smith_run 需要 input 文本")
            return present(await host.open(signal).run(input.data.input))
          }
          if (name === tools.resume.name && grants.has("resume")) {
            const input = resumeArgs.safeParse(args)
            if (!input.success) return failure("smith_resume 需要 callId 和 answers")
            return present(await host.open(signal).resume(input.data.callId, input.data.answers))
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
