import { z } from "zod"
import type { PromptManager } from "../src/config/prompts.js"
import { success, type Result } from "../src/core/result.js"
import { SessionHistoryReader } from "../src/session/history-reader.js"
import type { Smith } from "../src/smith.js"
import { registerHistoryTools } from "../src/tools/history.js"
import { registerStatusTool } from "../src/tools/host-services.js"
import { registerPlanTool, type PlanStore } from "../src/tools/plan.js"
import { registerPromptPresetTools } from "../src/tools/prompt-presets.js"
import { defineTool } from "../src/tools/definition.js"
import type { Grant } from "../src/tools/registry.js"
import { registerFileTools } from "../src/tools/workspace.js"
import type { WorkspaceFiles } from "../src/workspace/files.js"

export const metric = z.enum(["characters", "lines"])
const statsSchema = z.strictObject({ text: z.string(), metric })

const textStats = defineTool({
  name: "text_stats", title: "文本统计", description: "统计文本的 Unicode 码点数或行数",
  category: "text", readOnly: true, inputSchema: statsSchema, outputSchema: z.string(),
  execute: ({ text, metric }) => success(metric === "characters"
      ? `字符数（Unicode 码点）：${Array.from(text).length}`
      : `行数：${text ? text.split(/\r\n|\n|\r/).length : 0}`)
})

export function installTools(smith: Smith, plans: PlanStore, prompts: PromptManager,
  files?: WorkspaceFiles): Result<Map<string, Grant>> {
  const { registry } = smith
  const installs = [
    () => registerHistoryTools(registry, new SessionHistoryReader(smith.sessions)),
    () => registerPromptPresetTools(registry, prompts),
    () => registerPlanTool(registry, plans),
    () => registerStatusTool(registry)
  ]
  for (const install of installs) {
    const result = install()
    if (!result.ok) return result
  }
  const stats = registry.register(textStats)
  if (!stats.ok) return stats

  const grants = new Map<string, Grant>([["text_stats", "resident"], ["save_memory", { visibility: "resident", permission: "ask" }]])
  for (const name of ["search_history", "read_message", "search_memory", "list_prompt_presets",
    "read_prompt_preset", "report_status", "plan"]) grants.set(name, "discoverable")
  grants.set("delete_memory", { visibility: "discoverable", permission: "ask" })
  if (files) {
    const registered = registerFileTools(registry, files)
    if (!registered.ok) return registered
    if (files.listDirectory) grants.set("list_files", "discoverable")
    grants.set("read_file", "discoverable")
    for (const name of ["write_file", "edit_file"]) grants.set(name, { visibility: "discoverable", permission: "ask" })
  }
  return success(grants)
}
