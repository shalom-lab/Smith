import { smithToolCategories } from "./categories.js"
import { z } from "zod"
import type { ProviderManager } from "../config/providers.js"
import { waitWithSignal } from "../core/abort.js"
import { failure, success } from "../core/result.js"
import { redactText } from "../logging/redact.js"
import type { ToolRegistry } from "./registry.js"
import type { AgentEvent } from "../interfaces/events.js"
import type { Result } from "../interfaces/result.js"
import type { LogEntry, LogStore } from "../interfaces/logging.js"

const page = {
  cursor: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(32).optional()
}

export function registerStatusTool(registry: ToolRegistry): Result<void> {
  return registry.registerBuiltinGroup(smithToolCategories.status, group => group.register("report_status",
    "向用户报告一句当前任务的进度。界面通过当前工具调用接收这段文本。",
    z.strictObject({ text: z.string().trim().min(1).max(400) }),
    async ({ text }, _signal, reportProgress) => {
      reportProgress(text)
      return success(null)
    }))
}

const diagnosticPhases: ReadonlySet<string> = new Set<AgentEvent["type"]>([
  "session_loaded", "session_saved", "session_model_changed", "session_project_changed", "session_workspaces_changed", "session_error", "memory_changed",
  "context_ready", "model_capabilities", "model_start", "model_end", "waiting_user_reply",
  "waiting_approval", "tool_call", "tool_start", "tool_progress", "tool_result", "error", "stopped", "done", "output_truncated"
])

function diagnosticEntry({ timestamp, level, data }: LogEntry) {
  const fields = data && typeof data === "object" && "phase" in data ? data : undefined
  const phase = fields?.phase
  const code = fields?.code
  return { timestamp, level,
    ...(typeof phase === "string" && diagnosticPhases.has(phase) && { phase }),
    ...(phase === "tool_result" && typeof code === "number" && Number.isSafeInteger(code) && { code }) }
}

export function registerDiagnosticsTool(registry: ToolRegistry, logs: Required<Pick<LogStore, "listPage">>): Result<void> {
  return registry.registerBuiltinGroup(smithToolCategories.diagnostics, group => group.register("read_diagnostics",
    "查看当前会话的诊断摘要，按记录顺序分页。默认查询 error 级别。用 nextCursor 继续读取。",
    z.strictObject({ ...page, level: z.enum(["debug", "info", "warn", "error"]).optional() }),
    async ({ cursor = 0, limit = 10, level = "error" }, signal, _report, context) => {
      const sessionId = context.execution?.sessionId
      if (!sessionId) return failure("缺少当前会话")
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
    }))
}

function displayName(value: string) {
  const text = redactText(value)
  return text.length > 256 ? text.slice(0, 255) + "…" : text
}

interface ModelCatalogPage {
  items: { providerId: string; providerName: string; modelId: string; modelName: string }[]
  nextCursor: number | null
}

export function registerModelCatalogTool(registry: ToolRegistry, providers: Pick<ProviderManager, "list">): Result<void> {
  return registry.registerBuiltinGroup(smithToolCategories.model, group => group.register("list_models",
    "列出宿主配置的 Provider 和模型名称。每行一个模型，超过 256 字符的名称以省略号结尾。用 nextCursor 继续读取。",
    z.strictObject(page),
    async ({ cursor = 0, limit = 10 }, signal): Promise<Result<ModelCatalogPage>> => {
      try {
        const result = await waitWithSignal(signal, () => providers.list())
        if (!result.ok) return failure("读取模型目录失败")
        const items: ModelCatalogPage["items"] = []
        let offset = cursor
        for (const { id: providerId, name, models } of result.data) {
          if (offset >= models.length) {
            offset -= models.length
            continue
          }
          for (let index = offset; index < models.length; index++) {
            if (items.length === limit) return success({ items, nextCursor: cursor + items.length })
            const model = models[index]
            items.push({ providerId: displayName(providerId), providerName: displayName(name), modelId: displayName(model.id),
              modelName: displayName(model.name || model.id) })
          }
          offset = 0
        }
        return success({ items, nextCursor: null })
      } catch { return failure(signal.aborted ? "读取模型目录已取消" : "读取模型目录失败") }
    }))
}
