import { z } from "zod"
import { waitWithSignal } from "../../kernel/abort.js"
import { failure, success } from "../../kernel/result.js"
import { smithToolCategories } from "../../kernel/tools/categories.js"
import { defineTool } from "../../kernel/tools/definition.js"
import type { ToolDefinition } from "../../interfaces/tools.js"
import type { AgentEvent } from "../../interfaces/events.js"
import type { LogEntry, LogStore } from "../../interfaces/logging.js"

const page = {
  cursor: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(32).optional()
}

const diagnosticPhases: ReadonlySet<string> = new Set<AgentEvent["type"]>([
  "session_loaded", "session_saved", "session_model_changed", "session_project_changed", "session_workspaces_changed", "session_error", "notes_changed",
  "context_ready", "model_capabilities", "model_start", "model_end", "task_started",
  "suspended", "tool_call", "tool_progress", "tool_result", "error", "stopped", "done", "output_truncated"
])

function diagnosticEntry({ timestamp, level, data }: LogEntry) {
  const fields = data && typeof data === "object" && "phase" in data ? data : undefined
  const phase = fields?.phase
  const code = fields?.code
  return { timestamp, level,
    ...(typeof phase === "string" && diagnosticPhases.has(phase) && { phase }),
    ...(phase === "tool_result" && typeof code === "number" && Number.isSafeInteger(code) && { code }) }
}

export function diagnosticsTool(logs: Required<Pick<LogStore, "listPage">>): ToolDefinition {
  return defineTool({
    name: "read_diagnostics", category: smithToolCategories.diagnostics, readOnly: true,
    description: "查看当前会话的诊断摘要，按记录顺序分页。默认查询 error 级别。用 nextCursor 继续读取。",
    input: z.strictObject({ ...page, level: z.enum(["debug", "info", "warn", "error"]).optional() }),
    async run({ cursor = 0, limit = 10, level = "error" }, { signal, task }) {
      const { sessionId } = task
      try {
        const result = await waitWithSignal(signal, () => logs.listPage({ sessionId, level }, cursor, limit))
        if (!result.ok) return failure("读取诊断日志失败")
        const { entries, nextCursor } = result.data
        if (nextCursor !== null && (!Number.isSafeInteger(nextCursor) || nextCursor <= cursor))
          return failure("诊断日志游标无效")
        // A custom reader may ignore the filters. Check scope again at the model boundary.
        const items = entries.filter(entry => entry.sessionId === sessionId && entry.level === level &&
          Number.isSafeInteger(entry.timestamp) && entry.timestamp >= 0).slice(0, limit).map(diagnosticEntry)
        return success({ items, nextCursor })
      } catch { return failure(signal.aborted ? "读取诊断日志已取消" : "读取诊断日志失败") }
    }
  })
}
