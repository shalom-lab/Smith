import { z } from "zod"
import type { PromptManager } from "../src/host/config/prompts.js"
import { promptPresetTools } from "../src/host/config/tools.js"
import { success, type Result } from "../src/kernel/result.js"
import { defineTool } from "../src/kernel/tools/definition.js"
import { reportStatusTool } from "../src/kernel/tools/builtins/report-status.js"
import { SessionHistoryReader } from "../src/session/history-reader.js"
import type { SessionNotes } from "../src/session/notes.js"
import type { PlanStore } from "../src/session/plan.js"
import { historyTools } from "../src/session/tools/history.js"
import { noteTools } from "../src/session/tools/notes.js"
import { planTool } from "../src/session/tools/plan.js"
import { fileTools } from "../src/workspace/tools.js"
import type { WorkspaceFiles } from "../src/workspace/files.js"
import type { Smith } from "../src/smith.js"
import type { GrantRule, ToolAccess } from "../src/interfaces/tools.js"

export const metric = z.enum(["characters", "lines"])

const textStats = defineTool({
  name: "text_stats", description: "统计文本的 Unicode 码点数或行数", category: "text", readOnly: true,
  input: z.strictObject({ text: z.string(), metric }),
  run: async ({ text, metric }) => success(metric === "characters"
    ? `字符数（Unicode 码点）：${Array.from(text).length}`
    : `行数：${text ? text.split(/\r\n|\n|\r/).length : 0}`)
})

const ask = { visibility: "resident", permission: "ask" } as const
const askLater = { visibility: "discoverable", permission: "ask" } as const

/** 注册 CLI 用到的工具，返回本会话的授权：统计与保存笔记常驻，其余按需展开，写入都先询问。 */
export function installTools(smith: Smith, notes: SessionNotes, plans: PlanStore, prompts: PromptManager,
  files?: WorkspaceFiles): Result<ToolAccess> {
  const presets = promptPresetTools(prompts)
  if (!presets.ok) return presets
  const provided = [reportStatusTool, planTool(plans), ...noteTools(notes), ...presets.data,
    ...historyTools(new SessionHistoryReader(smith.sessions)), ...(files ? fileTools(files) : [])]
  const registered = smith.registry.registerAll(provided, { source: { kind: "builtin" } })
  if (!registered.ok) return registered
  const local = smith.registry.register(textStats)
  if (!local.ok) return local
  const tools: Record<string, GrantRule> = { text_stats: "resident", save_note: ask }
  for (const name of ["search_history", "read_message", "list_notes", "read_note", "list_prompt_presets",
    "read_prompt_preset", "report_status", "plan"]) tools[name] = "discoverable"
  if (files) {
    if (files.listDirectory) tools.list_files = "discoverable"
    tools.read_file = "discoverable"
    tools.write_file = askLater
    tools.edit_file = askLater
  }
  return smith.registry.access({ tools })
}
