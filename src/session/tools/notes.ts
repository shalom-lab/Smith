import { smithToolCategories } from "../../kernel/tools/categories.js"
import { failure, success } from "../../kernel/result.js"
import { boundGuardRevision, STALE_APPROVAL, type ToolRegistry } from "../../kernel/tools/registry.js"
import type { Result } from "../../interfaces/result.js"
import type { ApprovalBinding, ExecutionScope, GuardedTool, OperationOutcome } from "../../interfaces/tools.js"
import { type SessionNoteInput, type SessionNoteSummary, noteInputSchema } from "../../interfaces/session.js"
import { noteLookupSchema, notePageSchema, type SessionNotes } from "../notes.js"

const missingScope = () => failure("笔记工具需要当前会话和执行标识")
const bound = (scope?: ExecutionScope): scope is ExecutionScope => Boolean(scope?.sessionId && scope.executionId)

// The operation only appends. Its target is the conversation and the exact approved payload.
async function target(scope: ExecutionScope, note: SessionNoteInput): Promise<string> {
  const data = JSON.stringify([scope.sessionId, scope.executionId, note.title, note.body])
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data))
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("")
}

interface NoteGuard extends GuardedTool<SessionNoteInput, SessionNoteSummary> {
  checkOutcome(input: unknown, operationId: string, signal: AbortSignal, execution?: ExecutionScope): Promise<Result<OperationOutcome>>
}

/** Also used by host aliases applying their own input and output mapping. */
export function createSaveNoteGuard(notes: SessionNotes): NoteGuard {
  return {
    async prepare(note, _signal, execution) {
      if (!bound(execution)) return missingScope()
      const preview = "将笔记保存到会话 " + JSON.stringify(execution.sessionId) + "\n" + JSON.stringify(note, null, 2)
      return success({ preview, preconditionToken: await target(execution, note) })
    },
    async executeApproved(note, token, signal, _progress, { execution, operationId }) {
      if (!bound(execution)) return missingScope()
      const scope = { ...execution }
      if (token !== await target(scope, note)) return failure("笔记内容或目标已变化，需要重新预览", STALE_APPROVAL)
      return notes.save(scope.sessionId, note, { operationId, signal })
    },
    async checkOutcome(input, operationId, _signal, execution) {
      if (!bound(execution)) return missingScope()
      const note = noteInputSchema.safeParse(input)
      if (!note.success) return failure(note.error.message)
      const stored = await notes.read(execution.sessionId, operationId)
      if (!stored.ok) return stored
      // The host may have replaced its storage after restart. Absence cannot prove that a write failed.
      if (!stored.data || stored.data.title !== note.data.title || stored.data.body !== note.data.body)
        return success({ status: "unknown" })
      const { body: _body, ...summary } = stored.data
      return success({ status: "completed", result: success(summary) })
    }
  }
}

/** The host grants each tool independently, and the execution supplies the conversation boundary. */
export function registerNoteTools(registry: ToolRegistry, notes: SessionNotes, binding?: ApprovalBinding): Result<void> {
  return registry.registerBuiltinGroup(smithToolCategories.note, group => {
    const guard = createSaveNoteGuard(notes)
    const save = group.registerGuarded("save_note", "保存当前会话的笔记。Append a titled note and return its ID and sequence.",
      noteInputSchema, { ...guard, revision: boundGuardRevision("smith.save_note/1", binding) })
    if (!save.ok) return save
    const receipt = group.registerOutcomeCheck("save_note", guard.checkOutcome)
    if (!receipt.ok) return receipt
    const list = group.register("list_notes", "列出当前会话的笔记。List note summaries, oldest first. Continue with nextCursor.",
      notePageSchema, async (page, _signal, _progress, { execution }) =>
        bound(execution) ? notes.list(execution.sessionId, page) : missingScope())
    if (!list.ok) return list
    return group.register("read_note", "读取当前会话的笔记正文。Read a note by its ID.", noteLookupSchema,
      async ({ id }, _signal, _progress, { execution }) => {
        if (!bound(execution)) return missingScope()
        const note = await notes.read(execution.sessionId, id)
        return note.ok && !note.data ? failure("当前会话中没有这条笔记", 404) : note
      })
  })
}
