import { failure, success } from "../core/result.js"
import { memoryDeleteSchema, memoryEntrySchema, memoryQuerySchema, memoryScopeSchema,
  type MemoryChange, type MemoryEntry, type MemoryScope, type MemoryOptions } from "../interfaces/memory.js"
import type { BoundExecutionScope, GuardedTool, OperationOutcome } from "../interfaces/tools.js"
import type { Result } from "../interfaces/result.js"
import { owners, rank } from "../memory/retrieval.js"
import { smithToolCategories } from "./categories.js"
import { boundGuardRevision, STALE_APPROVAL, type ToolRegistry } from "./registry.js"

const unavailable = () => failure("当前任务未获此记忆范围", 403)
const receipt = (change: MemoryChange) => ({ key: change.key, deleted: change.value === null })
const scope = memoryScopeSchema.optional().describe("默认 session，project 和 user 需由宿主开放")
const saveSchema = memoryEntrySchema.extend({ scope })
const deleteSchema = memoryDeleteSchema.extend({ scope })
type Mutation = { key: string; scope?: MemoryScope } & Partial<MemoryEntry>
function mutation({ scope: _scope, ...entry }: Mutation): MemoryChange {
  return entry.value === undefined ? { key: entry.key, value: null } : { ...entry, value: entry.value }
}

export function registerMemoryTools(registry: ToolRegistry, options: MemoryOptions) {
  const { store, approvalScope } = options
  const binding = approvalScope === undefined ? undefined : { approvalScope }
  async function resolve(execution?: BoundExecutionScope, scope: MemoryScope = "session") {
    if (!execution?.sessionId || !execution.taskId) return
    return (await owners(options, execution.sessionId)).find(o => o.scope === scope)
  }
  return registry.registerBuiltinGroup(smithToolCategories.memory, group => {
    const search = group.register("search_memory", "检索记忆。按键、内容或语义匹配，省略 query 返回最近记忆，使用 nextCursor 翻页。",
      memoryQuerySchema.extend({ scope }), async ({ scope, ...query }, signal, _progress, { execution, allowNetwork }) => {
        const owner = await resolve(execution, scope)
        if (!owner) return unavailable()
        if (allowNetwork === false || !options.embedding || !query.query) return store.search(owner, query)
        const result = await store.snapshot(owner)
        if (!result.ok) return result
        const ranked = await rank(options, result.data.items.map(item => ({ ...item, scope: owner.scope })), query.query, signal, false, true)
        const current = await resolve(execution, scope)
        if (!current || current.id !== owner.id) return unavailable()
        const latest = await store.snapshot(current)
        if (!latest.ok) return latest
        if (latest.data.revision !== result.data.revision) return failure("记忆已更新，请重新检索", 409)
        const { cursor = 0, limit = 8 } = query
        return success({ items: ranked.slice(cursor, cursor + limit), nextCursor: cursor + limit < ranked.length ? cursor + limit : null })
      }, undefined, { readOnly: true })
    if (!search.ok) return search

    function guard(name: string): GuardedTool<Mutation, ReturnType<typeof receipt>> {
      return {
        revision: boundGuardRevision("smith." + name + "/2", binding),
        async prepare(args, _signal, execution) {
          const target = await resolve(execution, args.scope)
          if (!target) return unavailable()
          const current = await store.snapshot(target)
          if (!current.ok) return current
          const change = mutation(args)
          const label = { session: "当前会话", project: "当前项目", user: "用户" }[target.scope]
          const action = change.value === null ? "删除" + label + "记忆" : "保存" + label + "记忆，同名内容会被替换"
          return success({ preview: action + "\n" + JSON.stringify(change, null, 2),
            preconditionToken: JSON.stringify([current.data.revision, target, change]) })
        },
        async executeApproved(args, token, signal, _progress, { execution, operationId }) {
          const target = await resolve(execution, args.scope)
          if (!target) return unavailable()
          const change = mutation(args)
          const [revision] = JSON.parse(token)
          if (typeof revision !== "string" || token !== JSON.stringify([revision, target, change]))
            return failure("记忆范围或变更与审批内容不符", STALE_APPROVAL)
          const saved = await store.change(target, change, { operationId, revision, signal })
          return saved.ok ? success(receipt(change)) : saved
        }
      }
    }
    const save = group.registerGuarded("save_memory", "保存记忆。同一范围内按键更新，可指定类型和置顶。",
      saveSchema, guard("save_memory"))
    if (!save.ok) return save
    const forget = group.registerGuarded("delete_memory", "按范围和键删除一条记忆。",
      deleteSchema, guard("delete_memory"), { capabilities: ["delete"] })
    if (!forget.ok) return forget
    for (const name of ["save_memory", "delete_memory"]) {
      const result = group.registerOutcomeCheck(name, async (args, operationId, _signal, execution): Promise<Result<OperationOutcome>> => {
        const parsed = (name === "save_memory" ? saveSchema : deleteSchema).safeParse(args)
        if (!parsed.success) return failure(parsed.error.message)
        const owner = await resolve(execution, parsed.data.scope)
        if (!owner) return unavailable()
        const change = mutation(parsed.data)
        const committed = await store.committed(owner, operationId, change)
        if (!committed.ok) return committed
        return success(committed.data ? { status: "completed", result: success(receipt(change)) } : { status: "unknown" })
      })
      if (!result.ok) return result
    }
    return success(undefined)
  })
}
