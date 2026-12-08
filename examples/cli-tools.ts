import { z } from "zod"
import type { PromptManager } from "../src/host/config/prompts.js"
import { failure, success, type Result } from "../src/kernel/result.js"
import { SessionHistoryReader } from "../src/session/history-reader.js"
import { noteInputSchema, type SessionNotes } from "../src/session/notes.js"
import type { Smith } from "../src/smith.js"
import { registerHistoryTools } from "../src/session/tools/history.js"
import { registerStatusTool } from "../src/kernel/tools/status.js"
import { createSaveNoteGuard, registerNoteTools } from "../src/session/tools/notes.js"
import { registerPlanTool } from "../src/session/tools/plan.js"
import type { PlanStore } from "../src/session/plan.js"
import { registerPromptPresetTools } from "../src/host/config/tools.js"
import type { Grant } from "../src/kernel/tools/registry.js"
import { registerFileTools } from "../src/workspace/tools.js"
import type { WorkspaceFiles } from "../src/workspace/files.js"

export const metric = z.enum(["characters", "lines"])
export const noteSchema = z.strictObject({ note: noteInputSchema.shape.body })
const statsSchema = z.strictObject({ text: z.string(), metric })

export function installTools(smith: Smith, notes: SessionNotes, plans: PlanStore, prompts: PromptManager,
  files?: WorkspaceFiles): Result<Map<string, Grant>> {
  const { registry } = smith
  const installs = [
    () => registerHistoryTools(registry, new SessionHistoryReader(smith.sessions)),
    () => registerNoteTools(registry, notes),
    () => registerPromptPresetTools(registry, prompts),
    () => registerPlanTool(registry, plans),
    () => registerStatusTool(registry)
  ]
  for (const install of installs) {
    const result = install()
    if (!result.ok) return result
  }
  const stats = registry.register("text_stats", "统计文本的 Unicode 码点数或行数", statsSchema,
    async ({ text, metric }) => success(metric === "characters"
      ? `字符数（Unicode 码点）：${Array.from(text).length}`
      : `行数：${text ? text.split(/\r\n|\n|\r/).length : 0}`), undefined, { category: "text" })
  if (!stats.ok) return stats

  // Demo-only alias for the offline CLI path. Product hosts should use save_note from registerNoteTools.
  const guard = createSaveNoteGuard(notes)
  const asNote = (note: string) => ({ title: "CLI 笔记", body: note })
  const savedText = (sequence: number) => "已写入本次运行的笔记本，第 " + sequence + " 条。"
  const appended = registry.registerGuarded("append_note", "将文本追加为本次会话笔记", noteSchema, {
    async prepare({ note }, signal, execution) {
      const prepared = await guard.prepare(asNote(note), signal, execution)
      return prepared.ok ? success({ ...prepared.data, preview: "将以下内容存入本次运行的笔记本：" + note }) : prepared
    },
    async executeApproved({ note }, token, signal, progress, context) {
      const saved = await guard.executeApproved(asNote(note), token, signal, progress, context)
      return saved.ok ? success(savedText(saved.data.sequence)) : saved
    }
  }, { category: "note" })
  if (!appended.ok) return appended
  const recovery = registry.registerOutcomeCheck("append_note", async (args, operationId, signal, execution) => {
    const parsed = noteSchema.safeParse(args)
    if (!parsed.success) return failure("CLI 笔记格式无效")
    const checked = await guard.checkOutcome(asNote(parsed.data.note), operationId, signal, execution)
    if (!checked.ok || checked.data.status !== "completed" || !checked.data.result.ok) return checked
    const saved = z.object({ sequence: z.number().int().positive() }).safeParse(checked.data.result.data)
    return saved.success ? success({ status: "completed", result: success(savedText(saved.data.sequence)) }) : failure("笔记回执无效")
  })
  if (!recovery.ok) return recovery
  const grants = new Map<string, Grant>([["text_stats", "resident"], ["append_note", { visibility: "resident", permission: "ask" }]])
  for (const name of ["search_history", "read_message", "list_notes", "read_note", "list_prompt_presets",
    "read_prompt_preset", "report_status", "plan"]) grants.set(name, "discoverable")
  grants.set("save_note", { visibility: "discoverable", permission: "ask" })
  if (files) {
    const registered = registerFileTools(registry, files)
    if (!registered.ok) return registered
    if (files.listDirectory) grants.set("list_files", "discoverable")
    grants.set("read_file", "discoverable")
    for (const name of ["write_file", "edit_file"]) grants.set(name, { visibility: "discoverable", permission: "ask" })
  }
  return success(grants)
}
