import { failure, success } from "../../kernel/result.js"
import { memoryDeleteSchema, memoryEntrySchema, memoryQuerySchema, memoryScopeSchema,
  type MemoryChange, type MemoryEntry, type MemoryScope, type MemoryOptions } from "../../interfaces/memory.js"
import { TOOL_ERRORS, type TaskScope, type ToolContext, type ToolPreviewContext, type ToolDefinition, type OperationOutcome } from "../../interfaces/tools.js"
import type { Result } from "../../interfaces/result.js"
import { owners, rank } from "../../kernel/memory/retrieval.js"
import { smithToolCategories } from "../../kernel/tools/categories.js"
import { defineTool } from "../../kernel/tools/definition.js"

const unavailable = () => failure("当前任务未获此记忆范围", 403)
const receipt = (change: MemoryChange) => ({ key: change.key, deleted: change.value === null })
const scope = memoryScopeSchema.optional().describe("默认 session，project 和 user 需由宿主开放")
const saveSchema = memoryEntrySchema.extend({ scope })
const deleteSchema = memoryDeleteSchema.extend({ scope })
type Mutation = { key: string; scope?: MemoryScope } & Partial<MemoryEntry>
function mutation({ scope: _scope, ...entry }: Mutation): MemoryChange {
  return entry.value === undefined ? { key: entry.key, value: null } : { ...entry, value: entry.value }
}

export function memoryTools(options: MemoryOptions): ToolDefinition[] {
  const { store, approvalScope } = options
  async function resolve(task?: TaskScope, scope: MemoryScope = "session") {
    if (!task?.sessionId || !task.taskId) return
    return (await owners(options, task.sessionId)).find(o => o.scope === scope)
  }
  const search = defineTool({
    name: "search_memory", description: "检索记忆，支持按键、内容或语义查询", category: smithToolCategories.memory,
    inputSchema: memoryQuerySchema.extend({ scope }), readOnly: true,
    async execute({ scope, ...query }, { signal, task, allowNetwork }) {
      const owner = await resolve(task, scope)
      if (!owner) return unavailable()
      if (allowNetwork === false || !options.embedding || !query.query) return store.search(owner, query)
      const result = await store.snapshot(owner)
      if (!result.ok) return result
      const ranked = await rank(options, result.data.items.map(item => ({ ...item, scope: owner.scope })), query.query, signal, false, true)
      const current = await resolve(task, scope)
      if (!current || current.id !== owner.id) return unavailable()
      const latest = await store.snapshot(current)
      if (!latest.ok) return latest
      if (latest.data.revision !== result.data.revision) return failure("记忆已更新，请重新检索", 409)
      const { cursor = 0, limit = 8 } = query
      return success({ items: ranked.slice(cursor, cursor + limit), nextCursor: cursor + limit < ranked.length ? cursor + limit : null })
    }
  })

  function mutationTool(name: "save_memory" | "delete_memory"): ToolDefinition {
    const save = name === "save_memory"
    return defineTool({
      name, category: smithToolCategories.memory,
      description: save ? "保存记忆，同一范围内按键更新" : "按范围和键删除记忆",
      inputSchema: save ? saveSchema : deleteSchema,
      capabilities: save ? [] : ["delete"],
      ...(approvalScope && { revision: JSON.stringify([name, approvalScope]) }),
      async prepare(args: Mutation, { task }: ToolPreviewContext) {
        const target = await resolve(task, args.scope)
        if (!target) return unavailable()
        const current = await store.snapshot(target)
        if (!current.ok) return current
        const change = mutation(args)
        const label = { session: "当前会话", project: "当前项目", user: "用户" }[target.scope]
        const action = change.value === null ? "删除" + label + "记忆" : "保存" + label + "记忆，同名内容会被替换"
        return success({ preview: action + "\n" + JSON.stringify(change, null, 2),
          preconditionToken: JSON.stringify([current.data.revision, target, change]) })
      },
      async executeApproved(args: Mutation, token: string, { task, operationId, signal }: ToolContext) {
        const target = await resolve(task, args.scope)
        if (!target) return unavailable()
        const change = mutation(args)
        const [revision] = JSON.parse(token)
        if (typeof revision !== "string" || token !== JSON.stringify([revision, target, change]))
          return failure("记忆范围或变更与审批内容不符", TOOL_ERRORS.stalePreview)
        const saved = await store.change(target, change, { operationId, revision, signal })
        return saved.ok ? success(receipt(change)) : saved
      },
      async checkOutcome(args: Mutation, { task, operationId }: ToolContext): Promise<Result<OperationOutcome>> {
        const owner = await resolve(task, args.scope)
        if (!owner) return unavailable()
        const change = mutation(args)
        const committed = await store.committed(owner, operationId, change)
        if (!committed.ok) return committed
        return success(committed.data ? { status: "completed", result: success(receipt(change)) } : { status: "unknown" })
      }
    })
  }
  return [search, mutationTool("save_memory"), mutationTool("delete_memory")]
}
