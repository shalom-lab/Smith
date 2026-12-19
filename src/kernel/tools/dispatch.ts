import { describe, failure, success } from "../result.js"
import { inspectDefinition, isApprovable } from "./definition.js"
import { openToken, ruleMatches, sealToken } from "./approval.js"
import { expandTool, hasDiscoverable, searchTool } from "./discovery.js"
import { capResult, parseOutcomeResult, parsePreviewResult, parseToolResult } from "./results.js"
import type { ToolRegistry } from "./registry.js"
import type { Result } from "../../interfaces/result.js"
import type { ToolCall, ToolSpec } from "../../interfaces/model.js"
import {
  askSchema, TOOL_ERRORS, type DescribedTool, type DispatchContext, type DispatchResult, type OperationOutcome,
  type Permission, type ToolAccess, type ToolContext, type ToolDefinition, type ToolDispatcher
} from "../../interfaces/tools.js"

interface Resolved {
  def: ToolDefinition
  spec: ToolSpec
  permission: Permission
  /** 审批凭据绑定的工具版本。 */
  binding: string
}

const DISCOVERY = new Set(["search_tools", "expand_tool"])

function done(result: Result<unknown>): DispatchResult {
  return { kind: "done", result: capResult(result.ok && result.data === undefined ? success(null) : result) }
}

function invalidArgs(name: string, error: { issues: readonly { path: PropertyKey[]; message: string }[] }) {
  const issue = error.issues[0]
  const field = issue?.path.map(String).join(".")
  return failure(`${name} 的参数无效${field ? "：" + field : ""}${issue ? "，" + issue.message : ""}`, TOOL_ERRORS.invalidArgs)
}

/** 按授权为一个任务创建工具入口。local 工具由运行时按会话提供，常驻且允许。 */
export function createDispatcher(registry: ToolRegistry, access: ToolAccess, local: readonly ToolDefinition[]): Result<ToolDispatcher> {
  const locals = new Map<string, { def: ToolDefinition; spec: ToolSpec }>()
  for (const def of local) {
    const spec = inspectDefinition(def)
    if (!spec.ok) return spec
    if (locals.has(def.name) || DISCOVERY.has(def.name) || Object.hasOwn(access.tools, def.name))
      return failure("工具名称重复：" + def.name)
    locals.set(def.name, { def, spec: spec.data })
  }
  const discover = hasDiscoverable(access)
  const discoveryTool = (name: string, expand: (name: string) => void) =>
    name === "search_tools" ? searchTool(registry, access) : expandTool(registry, access, expand)
  const discoverySpecs = discover ? [...DISCOVERY].map(name => inspectDefinition(discoveryTool(name, () => {}))) : []

  function resolve(name: string, expanded: readonly string[] | null, expand: (name: string) => void): Result<Resolved> {
    const own = locals.get(name)
    if (own) return success({ ...own, permission: "allow", binding: name })
    if (discover && DISCOVERY.has(name)) {
      const def = discoveryTool(name, expand)
      const spec = inspectDefinition(def)
      return spec.ok ? success({ def, spec: spec.data, permission: "allow", binding: name }) : spec
    }
    const grant = Object.hasOwn(access.tools, name) ? access.tools[name] : undefined
    if (!grant || grant.permission === "deny") return failure("工具未开放：" + name, TOOL_ERRORS.notGranted)
    const tool = registry.get(name)
    if (!tool || tool.registrationId !== grant.registrationId) return failure("工具已撤销：" + name, TOOL_ERRORS.revoked)
    if (grant.permission === "ask" && !isApprovable(tool.def)) return failure("此工具不支持审批", TOOL_ERRORS.notGranted)
    if (expanded && grant.visibility === "discoverable" && !expanded.includes(name))
      return failure(`工具未展开：${name}，请先调用 expand_tool`, TOOL_ERRORS.notGranted)
    return success({ def: tool.def, spec: tool.spec, permission: grant.permission,
      binding: (isApprovable(tool.def) && tool.def.approvalId) || tool.registrationId })
  }

  async function execute(call: ToolCall, ctx: DispatchContext, { def, permission, binding }: Resolved,
    toolCtx: ToolContext): Promise<DispatchResult> {
    const parsed = def.input.safeParse(call.args)
    if (!parsed.success) return done(invalidArgs(call.name, parsed.error))
    const args = parsed.data
    if (!isApprovable(def)) {
      const out = await def.run!(args, toolCtx)
      if (out && typeof out === "object" && "suspend" in out) {
        const ask = askSchema.safeParse(out.suspend)
        return ask.success ? { kind: "suspend", ask: ask.data } : done(failure(call.name + " 提出的问题格式无效", TOOL_ERRORS.failed))
      }
      return done(parseToolResult(out, call.name))
    }
    const prepare = async (): Promise<Result<{ preview: string; token: string }>> =>
      parsePreviewResult(await def.prepare(args, toolCtx), call.name + ".prepare")
    const ask = async (): Promise<DispatchResult> => {
      const preview = await prepare()
      if (!preview.ok) return done(preview)
      return { kind: "approval", preview: { preview: preview.data.preview, token: sealToken(call.name, binding, ctx.task, preview.data.token) } }
    }
    if (ctx.approvedToken !== undefined) {
      const token = openToken(call.name, binding, ctx.task, ctx.approvedToken)
      if (token === undefined) return ask()
      const committed = parseToolResult(await def.commit(args, token, toolCtx), call.name + ".commit")
      return !committed.ok && committed.code === TOOL_ERRORS.stalePreview ? ask() : done(committed)
    }
    if (permission === "ask" && !ctx.approvalRules.some(rule => ruleMatches(rule, call, ctx.task.toolScope))) return ask()
    const preview = await prepare()
    if (!preview.ok) return done(preview)
    const latest = resolve(call.name, ctx.expanded, ctx.expand)
    if (!latest.ok) return done(latest)
    if (latest.data.binding !== binding || latest.data.permission !== permission || toolCtx.signal.aborted)
      return done(failure("工具授权已变更", TOOL_ERRORS.revoked))
    return done(parseToolResult(await def.commit(args, preview.data.token, toolCtx), call.name + ".commit"))
  }

  /** 超时按失败返回并取消工具；任务取消时等工具自己结束，停止流程据此判断副作用是否完成。 */
  async function guarded<T>(def: ToolDefinition, ctx: DispatchContext, timedOut: T,
    work: (toolCtx: ToolContext) => Promise<T>, failed: (result: Result<never>) => T): Promise<T> {
    const controller = new AbortController()
    const forward = () => controller.abort(ctx.signal.reason)
    ctx.signal.addEventListener("abort", forward, { once: true })
    if (ctx.signal.aborted) forward()
    let timer: ReturnType<typeof setTimeout> | undefined
    const toolCtx: ToolContext = { signal: controller.signal, operationId: ctx.operationId, task: ctx.task, progress: ctx.progress }
    const running = work(toolCtx).catch((error: unknown) => failed(ctx.signal.aborted
      ? failure("工具调用已取消", TOOL_ERRORS.cancelled) : failure(describe(error), TOOL_ERRORS.failed)))
    try {
      if (def.timeoutMs === undefined) return await running
      const timeout = new Promise<T>(resolve => {
        timer = setTimeout(() => { controller.abort(new Error("工具调用超时")); resolve(timedOut) }, def.timeoutMs)
      })
      return await Promise.race([running, timeout])
    } finally {
      clearTimeout(timer)
      ctx.signal.removeEventListener("abort", forward)
    }
  }

  return success({
    describe(expanded) {
      const tools: DescribedTool[] = [...locals.values()].map(({ def, spec }) => ({ spec: structuredClone(spec), readOnly: def.readOnly === true }))
      for (const spec of discoverySpecs) if (spec.ok) tools.push({ spec: structuredClone(spec.data), readOnly: spec.data.name === "search_tools" })
      for (const name of Object.keys(access.tools)) {
        const found = resolve(name, expanded, () => {})
        if (found.ok) tools.push({ spec: structuredClone(found.data.spec), readOnly: found.data.def.readOnly === true })
      }
      return tools
    },
    async dispatch(call, ctx) {
      const found = resolve(call.name, ctx.expanded, ctx.expand)
      if (!found.ok) return done(found)
      return guarded(found.data.def, ctx, done(failure(call.name + " 超时未返回", TOOL_ERRORS.timeout)),
        toolCtx => execute(call, ctx, found.data, toolCtx), done)
    },
    receipt(name, args, result) {
      const def = locals.get(name)?.def ?? registry.get(name)?.def
      if (typeof def?.receipt !== "function") return undefined
      try {
        const text = def.receipt(args, result)
        return typeof text === "string" ? text : undefined
      } catch { return undefined }
    },
    async checkOutcome(call, ctx): Promise<Result<OperationOutcome>> {
      const found = resolve(call.name, null, () => {})
      if (!found.ok) return found
      const { def } = found.data
      if (!def.checkOutcome) return success({ status: "unknown" })
      const parsed = def.input.safeParse(call.args)
      if (!parsed.success) return invalidArgs(call.name, parsed.error)
      return guarded(def, ctx, failure(call.name + " 核实超时", TOOL_ERRORS.timeout),
        async toolCtx => parseOutcomeResult(await def.checkOutcome!(parsed.data, toolCtx), call.name + ".checkOutcome"), r => r)
    }
  })
}
