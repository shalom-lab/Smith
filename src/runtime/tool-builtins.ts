import { z } from "zod"
import { describe, failure, success } from "../core/result.js"
import { createToolResultParser } from "../tools/results.js"
import { builtinSpecs, expandToolSchema, searchToolsSchema } from "../tools/builtins.js"
import type { RuntimeServices } from "./services.js"
import { emitToolEvent, toolInvocation } from "./services.js"
import type { Result } from "../interfaces/result.js"
import type { ToolCall, ToolSpec } from "../interfaces/model.js"
import type { Session } from "../interfaces/session.js"
import { answersSchema } from "../interfaces/tools.js"
import { type SpawnRequest, spawnSchema, type AgentReport, type Delegation } from "../interfaces/orchestration.js"
import { spawnToolSchema } from "../orchestration/protocol.js"

const parseReport = createToolResultParser(z.object({
  agentId: z.string(), sessionId: z.string(), subTraceId: z.string(), text: z.string()
}) satisfies z.ZodType<AgentReport>)
export const parseAnswers = createToolResultParser(answersSchema)

export async function invokeDelegation<T>(
  source: string,
  parse: (raw: unknown, source: string) => Result<T>,
  invoke: () => Promise<Result<T>>
): Promise<Result<T>> {
  try { return parse(await invoke(), source) }
  catch (error) { return failure(source + " 委派调用失败：" + describe(error)) }
}

function isDiscoveryTool(name: string) {
  return name === "search_tools" || name === "expand_tool"
}

export function listBuiltinSpecs(options: {
  allowAskUser?: boolean
  /** 关闭后不提供 search_tools 和 expand_tool，也拒绝模型直接请求这两项。 */
  allowToolDiscovery?: boolean
  delegation?: Delegation
}): ToolSpec[] {
  const { allowAskUser, delegation } = options
  return builtinSpecs.flatMap(tool => {
    if (options.allowToolDiscovery === false && isDiscoveryTool(tool.name)) return []
    if (tool.name === "ask_user" && allowAskUser === false) return []
    if (tool.name === "spawn_agent") {
      return delegation?.spawn && delegation.roles.length
        ? [{ ...tool, description: tool.description + " Roles: " + delegation.roles.join(", ") }]
        : []
    }
    return [tool]
  }).map(tool => structuredClone(tool))
}

export function isBuiltinToolName(name: string): boolean {
  return builtinSpecs.some(tool => tool.name === name)
}

export async function executeBuiltinOrHost(
  services: RuntimeServices,
  call: ToolCall,
  state: Session,
  signal: AbortSignal
): Promise<Result<unknown>> {
  const { tools } = services
  if (services.allowToolDiscovery === false && isDiscoveryTool(call.name)) return failure("当前实例未开放工具发现")
  const start = () => {
    emitToolEvent(services, "tool_start", call, call.name)
    signal.throwIfAborted()
  }
  if (call.name === "spawn_agent") {
    const delegation = services.delegation
    const spawn = delegation?.spawn
    if (!spawn || !services.origin) return failure("当前实例未开放 spawn_agent")
    const runChild = (task: SpawnRequest) => delegation.roles.includes(task.role)
      ? invokeDelegation("spawn_agent", parseReport,
        () => spawn.call(delegation, task, services.origin!, signal, tools.permission,
          state.toolScope && Object.freeze({ ...state.toolScope })))
      : Promise.resolve(failure("该角色不在本次委派范围内"))
    const batch = spawnToolSchema.safeParse(call.args)
    if (batch.success && batch.data.tasks) {
      if (Object.keys(batch.data).length !== 1) return failure("请提交单项任务或一组 tasks")
      start()
      const replies = await Promise.all(batch.data.tasks.map(runChild))
      return success(replies)
    }
    const parsed = spawnSchema.safeParse(call.args)
    if (!parsed.success) return failure(parsed.error.message)
    start()
    return runChild(parsed.data)
  }
  if (call.name === "search_tools") {
    const args = searchToolsSchema.safeParse(call.args)
    if (!args.success) return failure(args.error.message)
    start()
    const { query, category, cursor, limit } = args.data
    if (!tools.searchPage) {
      return query !== undefined && category === undefined && cursor === undefined && limit === undefined
        ? success(tools.search(query))
        : failure("此宿主工具目录未提供分页检索")
    }
    const page = tools.searchPage(query ?? "", { cursor, limit, category })
    if (!page.ok) return page
    if (query === undefined || category !== undefined || cursor !== undefined || limit !== undefined) {
      // Host display metadata does not belong in the model's discovery results.
      const items = page.data.items.map(({ name, description, source, category, supportsApproval }) =>
        ({ name, description, source, category: category ?? "other", supportsApproval }))
      if (category !== undefined && items.some(tool => tool.category !== category)) {
        return failure("宿主工具目录未按指定分类筛选", 501)
      }
      return { ...page, data: { ...page.data, items } }
    }
    const cards = page.data.items.map(({ name, description }) => ({ name, description }))
    return {
      ...success(cards),
      msg: page.data.hasMore
        ? "More tools: repeat search_tools with cursor " + JSON.stringify(page.data.nextCursor)
        : ""
    }
  }
  if (call.name === "expand_tool") {
    const args = expandToolSchema.safeParse(call.args)
    if (!args.success || !tools.has(args.data.name)) return failure("没有可开放的匹配工具")
    start()
    if (!state.expanded.includes(args.data.name)) state.expanded.push(args.data.name)
    return success(args.data.name)
  }
  let running = true
  try {
    return await tools.execute(call.name, call.args, state.expanded, signal, text => {
      if (running && !signal.aborted) emitToolEvent(services, "tool_progress", call, text)
    }, state.operationId, toolInvocation(services, state, call))
  } finally { running = false }
}

export { parseReport }
