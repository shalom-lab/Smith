import { smithToolCategories } from "../../kernel/tools/categories.js"
import { failure, success } from "../../kernel/result.js"
import { defineTool } from "../../kernel/tools/definition.js"
import { TOOL_ERRORS, type TaskScope, type ToolDefinition } from "../../interfaces/tools.js"
import { type SessionNoteInput, noteInputSchema } from "../../interfaces/session.js"
import { noteLookupSchema, notePageSchema, type SessionNotes } from "../notes.js"

// The operation only appends. Its target is the conversation, the task and the exact approved payload.
async function target(task: TaskScope, note: SessionNoteInput): Promise<string> {
  const data = JSON.stringify([task.sessionId, task.taskId, note.title, note.body])
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data))
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("")
}

/** save_note：保存前给出预览；按 operationId 写入，停止或崩溃后可以按它核实。 */
export function saveNoteTool(notes: SessionNotes): ToolDefinition {
  return defineTool({
    name: "save_note", category: smithToolCategories.note, input: noteInputSchema, approvalId: "smith.save_note/1",
    description: "保存当前会话的笔记。Append a titled note and return its ID and sequence.",
    async prepare(note, { task }) {
      const preview = "将笔记保存到会话 " + JSON.stringify(task.sessionId) + "\n" + JSON.stringify(note, null, 2)
      return success({ preview, token: await target(task, note) })
    },
    async commit(note, token, { task, operationId, signal }) {
      if (token !== await target(task, note)) return failure("笔记内容或目标已变化，需要重新预览", TOOL_ERRORS.stalePreview)
      return notes.save(task.sessionId, note, { operationId, signal })
    },
    async checkOutcome(note, { task, operationId }) {
      const stored = await notes.read(task.sessionId, operationId)
      if (!stored.ok) return stored
      // The host may have replaced its storage after restart. Absence cannot prove that a write failed.
      if (!stored.data || stored.data.title !== note.title || stored.data.body !== note.body) return success({ status: "unknown" })
      const { body: _body, ...summary } = stored.data
      return success({ status: "completed", result: success(summary) })
    }
  })
}

/** 笔记工具。会话边界由任务给出，宿主按工具分别授权。 */
export function noteTools(notes: SessionNotes): ToolDefinition[] {
  return [
    saveNoteTool(notes),
    defineTool({
      name: "list_notes", category: smithToolCategories.note, readOnly: true, input: notePageSchema,
      description: "列出当前会话的笔记。List note summaries, oldest first. Continue with nextCursor.",
      run: (page, { task }) => notes.list(task.sessionId, page)
    }),
    defineTool({
      name: "read_note", category: smithToolCategories.note, readOnly: true, input: noteLookupSchema,
      description: "读取当前会话的笔记正文。Read a note by its ID.",
      async run({ id }, { task }) {
        const note = await notes.read(task.sessionId, id)
        return note.ok && !note.data ? failure("当前会话中没有这条笔记", 404) : note
      }
    })
  ]
}
