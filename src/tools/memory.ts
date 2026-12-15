import { failure, success } from "../core/result.js"
import { memoryDeleteSchema, memoryEntrySchema, memoryQuerySchema,
  type MemoryChange, type MemoryEntry, type MemoryStore } from "../interfaces/memory.js"
import type { ContextSections } from "../interfaces/model.js"
import type { BoundExecutionScope, GuardedTool, ScopedTools, OperationOutcome } from "../interfaces/tools.js"
import type { Result } from "../interfaces/result.js"
import { smithToolCategories } from "./categories.js"
import { boundGuardRevision, STALE_APPROVAL, type ToolRegistry } from "./registry.js"

const unbound = () => failure("记忆工具需要绑定当前会话和任务")
const bound = (scope?: BoundExecutionScope): scope is BoundExecutionScope => Boolean(scope?.sessionId && scope.taskId)
const receipt = (change: MemoryChange) => ({ key: change.key, deleted: change.value === null })

export function registerMemoryTools(registry: ToolRegistry, store: MemoryStore, approvalScope?: string) {
  const binding = approvalScope === undefined ? undefined : { approvalScope }
  return registry.registerBuiltinGroup(smithToolCategories.memory, group => {
    const search = group.register("search_memory", "检索当前会话记忆。按键或内容匹配，省略 query 返回最近记忆，使用 nextCursor 翻页。",
      memoryQuerySchema, async (query, _signal, _progress, { execution }) =>
        bound(execution) ? store.search(execution.sessionId, query) : unbound(), undefined, { readOnly: true })
    if (!search.ok) return search

    function guard<T extends { key: string }>(name: string, normalize: (args: T) => MemoryChange):
      GuardedTool<T, ReturnType<typeof receipt>> {
      return {
        revision: boundGuardRevision("smith." + name + "/1", binding),
        async prepare(args, _signal, execution) {
          if (!bound(execution)) return unbound()
          const current = await store.revision(execution.sessionId)
          if (!current.ok) return current
          const change = normalize(args)
          const action = change.value === null ? "删除当前会话记忆" : "保存当前会话记忆，同名内容会被替换"
          return success({ preview: action + "\n" + JSON.stringify(args, null, 2),
            preconditionToken: JSON.stringify([current.data, change.key, change.value]) })
        },
        async executeApproved(args, token, signal, _progress, { execution, operationId }) {
          if (!bound(execution)) return unbound()
          const change = normalize(args)
          const [revision, key, value] = JSON.parse(token)
          if (typeof revision !== "string" || key !== change.key || value !== change.value)
            return failure("记忆变更与审批内容不符", STALE_APPROVAL)
          const saved = await store.change(execution.sessionId, change, { operationId, revision, signal })
          return saved.ok ? success(receipt(change)) : saved
        }
      }
    }
    const save = group.registerGuarded("save_memory", "保存当前会话记忆。用稳定的键记录简短事实或约定，同名即更新。",
      memoryEntrySchema, guard("save_memory", (entry: MemoryEntry) => entry))
    if (!save.ok) return save
    const forget = group.registerGuarded("delete_memory", "按键删除当前会话的一条记忆。",
      memoryDeleteSchema, guard("delete_memory", ({ key }) => ({ key, value: null })), { capabilities: ["delete"] })
    if (!forget.ok) return forget

    for (const name of ["save_memory", "delete_memory"]) {
      const result = group.registerOutcomeCheck(name, async (args, operationId, _signal, execution): Promise<Result<OperationOutcome>> => {
        if (!bound(execution)) return unbound()
        const parsed = (name === "save_memory" ? memoryEntrySchema : memoryDeleteSchema).safeParse(args)
        if (!parsed.success) return failure(parsed.error.message)
        const change = { value: null, ...parsed.data }
        const committed = await store.committed(execution.sessionId, operationId, change)
        if (!committed.ok) return committed
        return success(committed.data ? { status: "completed", result: success(receipt(change)) } : { status: "unknown" })
      })
      if (!result.ok) return result
    }
    return success(undefined)
  })
}

/** The same live read grant controls recall in requests and usage previews. */
export function withMemory(store: MemoryStore, tools: ScopedTools, sections?: ContextSections): ContextSections {
  const allowed = () => tools.has("search_memory") && tools.permission("search_memory") === "allow"
  return async scope => {
    const base = typeof sections === "function" ? await sections(scope) : sections ?? []
    scope.signal.throwIfAborted()
    if (!allowed()) return base
    const recent = await store.search(scope.sessionId, { limit: 3 })
    scope.signal.throwIfAborted()
    if (!recent.ok || !recent.data.items.length || !allowed()) return base
    return [...base, ...recent.data.items.map(item => ({ kind: "memory" as const, content: JSON.stringify(item) }))]
  }
}
