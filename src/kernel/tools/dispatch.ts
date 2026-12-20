import { describe, failure, success } from "../result.js"
import { inspectDefinition } from "./definition.js"
import { approvalRuleFor, inputKeyFor, ruleMatches, sealToken } from "./approval.js"
import { expandTool, hasDiscoverable, searchTool } from "./discovery.js"
import { toJsonValue } from "../storage/storage.js"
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

function validatedResult(def: ToolDefinition, raw: unknown) {
  const result = parseToolResult(raw, def.name)
  if (!result.ok || !def.outputSchema) return result
  try {
    const checked = def.outputSchema.safeParse(result.data)
    if (checked.success) return parseToolResult({ ...result, data: checked.data }, def.name)
  } catch { /* Never include the original payload or validator diagnostics in the failure. */ }
  return failure(def.name + " 返回的数据不符合输出 Schema", 422)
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
  const discover = access.allowToolDiscovery !== false && hasDiscoverable(access)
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
    if (expanded && grant.visibility === "discoverable" && !expanded.includes(name))
      return failure(`工具未展开：${name}，请先调用 expand_tool`, TOOL_ERRORS.notGranted)
    return success({ def: tool.def, spec: tool.spec, permission: grant.permission,
      binding: JSON.stringify([tool.source, tool.def.revision ?? tool.registrationId]) })
  }

  async function execute(call: ToolCall, ctx: DispatchContext, { def, permission, binding }: Resolved,
    toolCtx: ToolContext): Promise<DispatchResult> {
    const { signal, operationId, task } = toolCtx
    signal.throwIfAborted()
    const parsed = def.inputSchema.safeParse(call.args)
    if (!parsed.success) return done(invalidArgs(call.name, parsed.error))
    let args = parsed.data
    const rule = permission === "ask" ? approvalRuleFor(call.name, binding, args, task.toolScope) : undefined
    const needsApproval = rule && !ctx.approvalRules.some(saved => ruleMatches(saved, rule))
    const verify = needsApproval || ctx.approvedToken !== undefined
    let key = ""
    if (verify || ctx.denied?.length) {
      const input = toJsonValue(args)
      if (!input.ok) return done(input)
      args = input.data
      key = await inputKeyFor(call.name, args)
      if (ctx.denied?.includes(key)) return done(failure("用户已经拒绝过相同的操作", TOOL_ERRORS.notGranted))
    }
    function current() {
      signal.throwIfAborted()
      const latest = resolve(call.name, ctx.expanded, ctx.expand)
      return latest.ok && latest.data.binding === binding && latest.data.permission === permission &&
        (DISCOVERY.has(call.name) || latest.data.def === def)
    }
    const revoked = () => done(failure("工具授权已变更", TOOL_ERRORS.revoked))
    if (!current()) return revoked()
    const prepare = async () => def.prepare
      ? parsePreviewResult(await def.prepare(structuredClone(args), { task, signal, operationId }), call.name + ".prepare")
      : success({ preview: "确认调用 " + (def.title ?? call.name) + "（仅确认参数）\n" + JSON.stringify(args, null, 2),
          preconditionToken: "invocation" })
    let token = ""
    if (def.prepare || verify) {
      const preview = await prepare()
      if (!preview.ok) return done(preview)
      if (!current()) return revoked()
      token = preview.data.preconditionToken
      if (verify) {
        const sealed = sealToken(call.name, binding, task, operationId, key, token)
        if (sealed !== ctx.approvedToken)
          return { kind: "approval", preview: { preview: preview.data.preview, token: sealed, inputKey: key } }
      }
    }
    ctx.onStart?.()
    if (!current()) return revoked()
    const output = def.execute ? await def.execute(args, toolCtx) : await def.executeApproved(args, token, toolCtx)
    if (def.execute && output && typeof output === "object" && "suspend" in output) {
      const ask = askSchema.safeParse(output.suspend)
      return ask.success ? { kind: "suspend", ask: ask.data } : done(failure(call.name + " 提出的问题格式无效", TOOL_ERRORS.failed))
    }
    const result = validatedResult(def, output)
    if (!result.ok && result.code === TOOL_ERRORS.stalePreview && def.prepare && verify) {
      if (!current()) return revoked()
      const fresh = await prepare()
      if (!fresh.ok) return done(fresh)
      if (!current()) return revoked()
      return { kind: "approval", preview: { preview: fresh.data.preview, inputKey: key,
        token: sealToken(call.name, binding, task, operationId, key, fresh.data.preconditionToken) } }
    }
    const finished = done(result)
    if (finished.kind === "done" && finished.result.ok && ctx.remember && ctx.approvedToken && rule)
      return { ...finished, approvalRule: rule }
    return finished
  }

  /** 超时按失败返回并取消工具；任务取消时等工具自己结束，停止流程据此判断副作用是否完成。 */
  async function withTimeout<T>(def: ToolDefinition, ctx: DispatchContext, timedOut: T,
    work: (toolCtx: ToolContext) => Promise<T>, failed: (result: Result<never>) => T): Promise<T> {
    const controller = new AbortController()
    const forward = () => controller.abort(ctx.signal.reason)
    ctx.signal.addEventListener("abort", forward, { once: true })
    if (ctx.signal.aborted) forward()
    let timer: ReturnType<typeof setTimeout> | undefined
    let active = true
    const toolCtx: ToolContext = { allowNetwork: access.allowNetwork, signal: controller.signal, operationId: ctx.operationId, task: ctx.task,
      reportProgress(text) { if (active && !controller.signal.aborted) ctx.progress(text) } }
    const running = work(toolCtx).catch((error: unknown) => failed(ctx.signal.aborted
      ? failure("工具调用已取消", TOOL_ERRORS.cancelled) : failure(describe(error), TOOL_ERRORS.failed)))
    try {
      if (def.timeoutMs === undefined) return await running
      const timeout = new Promise<T>(resolve => {
        timer = setTimeout(() => { controller.abort(new Error("工具调用超时")); resolve(timedOut) }, def.timeoutMs)
      })
      return await Promise.race([running, timeout])
    } finally {
      active = false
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
      return withTimeout(found.data.def, ctx, done(failure(call.name + " 超时未返回", TOOL_ERRORS.timeout)),
        toolCtx => execute(call, ctx, found.data, toolCtx), done)
    },
    receipt(name, args, result) {
      const found = resolve(name, null, () => {})
      if (!found.ok) return undefined
      const { def } = found.data
      if (!def.receipt) return undefined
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
      const parsed = def.inputSchema.safeParse(call.args)
      if (!parsed.success) return invalidArgs(call.name, parsed.error)
      return withTimeout(def, ctx, failure(call.name + " 核实超时", TOOL_ERRORS.timeout),
        async toolCtx => {
          const outcome = parseOutcomeResult(await def.checkOutcome!(parsed.data, toolCtx), call.name + ".checkOutcome")
          if (!outcome.ok || outcome.data.status !== "completed" || !def.outputSchema) return outcome
          return success({ status: "completed" as const, result: validatedResult(def, outcome.data.result) })
        }, r => r)
    }
  })
}
