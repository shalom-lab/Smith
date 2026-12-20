import { z } from "zod"
import type { PromptManager } from "../src/host/config/prompts.js"
import { promptPresetTools } from "../src/host/config/tools.js"
import { success, type Result } from "../src/kernel/result.js"
import { reportStatusTool } from "../src/kernel/tools/builtins/report-status.js"
import { SessionHistoryReader } from "../src/session/history-reader.js"
import type { PlanStore } from "../src/session/plan.js"
import { historyTools } from "../src/session/tools/history.js"
import { planTool } from "../src/session/tools/plan.js"
import { fileTools } from "../src/workspace/tools.js"
import type { WorkspaceFiles } from "../src/workspace/files.js"
import type { Smith } from "../src/smith.js"
import type { GrantRule, ToolAccess, ToolDefinition } from "../src/interfaces/tools.js"

export const metric = z.enum(["characters", "lines"])

const statsInput = z.strictObject({ text: z.string(), metric })
const textStats: ToolDefinition<z.output<typeof statsInput>> = {
  name: "text_stats", description: "统计文本的 Unicode 码点数或行数", category: "text", readOnly: true,
  inputSchema: statsInput,
  execute: async ({ text, metric }) => success(metric === "characters"
    ? `字符数（Unicode 码点）：${Array.from(text).length}`
    : `行数：${text ? text.split(/\r\n|\n|\r/).length : 0}`)
}

const ask = { visibility: "resident", permission: "ask" } as const
const askLater = { visibility: "discoverable", permission: "ask" } as const

/** 注册 CLI 用到的工具，返回本会话的授权：统计与保存记忆常驻，其余按需展开，写入都先询问。 */
export function installTools(smith: Smith, plans: PlanStore, prompts: PromptManager,
  files?: WorkspaceFiles): Result<ToolAccess> {
  const presets = promptPresetTools(prompts)
  if (!presets.ok) return presets
  const provided = [reportStatusTool, planTool(plans), ...presets.data,
    ...historyTools(new SessionHistoryReader(smith.sessions)), ...(files ? fileTools(files) : [])]
  const registered = smith.registry.registerGroup({ tools: provided, source: { kind: "builtin" } })
  if (!registered.ok) return registered
  const local = smith.registry.register(textStats)
  if (!local.ok) return local
  const tools: Record<string, GrantRule> = { text_stats: "resident", save_memory: ask, delete_memory: askLater }
  for (const name of ["search_history", "read_message", "search_memory", "list_prompt_presets",
    "read_prompt_preset", "report_status", "plan"]) tools[name] = "discoverable"
  if (files) {
    if (files.listDirectory) tools.list_files = "discoverable"
    tools.read_file = "discoverable"
    tools.write_file = askLater
    tools.edit_file = askLater
  }
  return smith.registry.access({ tools })
}
