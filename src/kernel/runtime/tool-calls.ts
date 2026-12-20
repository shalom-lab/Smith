import { failure, success } from "../result.js"
import { emit, emitTool, emitToolResult } from "./events.js"
import { historyEnd, sameTask, stoppedResult, toolMessage, unknownResult } from "./records.js"
import { STOP_GRACE_MS } from "./stop.js"
import type { RuntimeEnv } from "./env.js"
import type { Result } from "../../interfaces/result.js"
import type { SessionChange, SessionRecord } from "../../interfaces/persistence.js"
import type { ApprovalRule, DispatchContext, DispatchResult } from "../../interfaces/tools.js"
import { TOOL_ERRORS } from "../../interfaces/tools.js"
import type { PlannedCall, StoredMessage, Suspension, TaskCheckpoint } from "../../interfaces/task.js"

/** 用户批准后，下一次分发这个调用时带上的凭据。 */
export interface Approved { readonly callId: string; readonly token: string; readonly remember: boolean }

type Settled = { kind: "result"; value: DispatchResult } | { kind: "abandoned" }

/** 等待分发结果。任务被停止时，只等 grace 毫秒；仍未返回就放弃等待。 */
function settle(work: Promise<DispatchResult>, signal: AbortSignal, grace: number): Promise<Settled> {
  const result = work.then(value => ({ kind: "result" as const, value }))
  if (signal.aborted && grace === 0) return Promise.resolve({ kind: "abandoned" })
  return new Promise(resolve => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = () => { timer = setTimeout(() => resolve({ kind: "abandoned" }), grace) }
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
    void result.then(value => {
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
      resolve(value)
    })
  })
}

function dispatchContext(env: RuntimeEnv, record: SessionRecord, task: TaskCheckpoint, item: PlannedCall,
  signal: AbortSignal, expanded: Set<string>, approved?: Approved): DispatchContext {
  return {
    signal, denied: task.denied, onStart: () => emitTool(env, "tool_start", item.call), operationId: item.operationId, expanded: [...expanded], approvalRules: record.snapshot.approvalRules,
    task: { sessionId: env.sessionId, taskId: task.taskId, ...(task.toolScope && { toolScope: task.toolScope }), origin: env.origin },
    ...(approved && { approvedToken: approved.token, remember: approved.remember }),
    progress: text => { if (!signal.aborted) emitTool(env, "tool_progress", item.call, text) },
    expand: name => { expanded.add(name) }
  }
}

function suspensionFor(item: PlannedCall, result: DispatchResult): Suspension | undefined {
  if (result.kind === "suspend") return { reason: "question", callId: item.call.id, ask: result.ask }
  if (result.kind === "approval") return { reason: "approval", callId: item.call.id, ...result.preview }
  return undefined
}

/** 把一批结果连同任务的新状态一起提交。pending 的前 count 项已经处理完。 */
function commitResults(env: RuntimeEnv, task: TaskCheckpoint, count: number, messages: StoredMessage[],
  expanded: Set<string>, extra: (current: SessionRecord, next: TaskCheckpoint) => Partial<SessionChange> & { task?: TaskCheckpoint } = () => ({})) {
  return env.options.sessions.commit(env.sessionId, current => {
    const latest = sameTask(current, task.taskId)
    if (!latest.ok) return latest
    if (latest.data.pending[0]?.operationId !== task.pending[0]?.operationId) return failure("待执行的调用已被其他执行方处理", 409)
    const next: TaskCheckpoint = { ...latest.data, pending: latest.data.pending.slice(count),
      expanded: [...new Set([...latest.data.expanded, ...expanded])] }
    const more = { ...extra(current, next) }
    const finished = new Set(messages.flatMap((m, i) => m.role === "tool" && m.result.ok ? [task.pending[i]?.operationId] : []))
    if (finished.size && current.snapshot.unverified.some(op => finished.has(op.operationId)))
      more.unverified = current.snapshot.unverified.filter(op => !finished.has(op.operationId))
    return success({ ...more, append: [...messages, ...(more.append ?? [])], task: more.task ?? next })
  })
}

function remember(current: SessionRecord, rule?: ApprovalRule) {
  if (!rule) return {}
  const others = current.snapshot.approvalRules.filter(r => r.tool !== rule.tool || r.mountId !== rule.mountId)
  return { approvalRules: [...others, rule] }
}

function report(env: RuntimeEnv, item: PlannedCall, result: Result<unknown>) {
  emitToolResult(env, item.call, result.code)
}

/**
 * 执行 pending 的第一项，或开头连续的一组只读调用。只读调用并行执行，结果按模型给出的顺序写入；
 * 其中一个挂起时，它之后的结果丢弃，留在 pending 里稍后重新执行。有副作用的调用逐个执行，执行前记账。
 * 状态变化都已提交；调用方重新读取记录决定下一步。
 */
export async function executePending(env: RuntimeEnv, record: SessionRecord, task: TaskCheckpoint,
  signal: AbortSignal, approved?: Approved): Promise<Result<void>> {
  const readOnly = new Map(env.tools.describe(task.expanded).map(tool => [tool.spec.name, tool.readOnly]))
  const expanded = new Set(task.expanded)
  const first = task.pending[0]
  if (first.started) return failure("调用已经开始但没有结果，请恢复任务后核实", 409)
  if (approved?.callId !== first.call.id) approved = undefined

  if (readOnly.get(first.call.name)) {
    // 只读工具在批准后仍不记写入账。先单独提交这次审批，再按新规则处理其余调用。
    let size = 1
    while (!approved && size < task.pending.length && readOnly.get(task.pending[size].call.name)) size++
    const group = task.pending.slice(0, size)
    for (const item of group) emitTool(env, "tool_call", item.call)
    const settled = await Promise.all(group.map(item =>
      settle(env.tools.dispatch(item.call, dispatchContext(env, record, task, item, signal, expanded, approved)), signal, 0)))
    const messages: StoredMessage[] = []
    let suspension: Suspension | undefined
    let rule: ApprovalRule | undefined
    for (const [index, item] of group.entries()) {
      const outcome = settled[index]
      if (outcome.kind === "abandoned") { messages.push(toolMessage(item.call.id, stoppedResult())); continue }
      suspension = suspensionFor(item, outcome.value)
      if (suspension) break
      if (outcome.value.kind !== "done") break
      if (approved?.remember && outcome.value.result.ok) rule = outcome.value.approvalRule
      messages.push(toolMessage(item.call.id, outcome.value.result))
      report(env, item, outcome.value.result)
    }
    const saved = await commitResults(env, task, messages.length, messages, expanded,
      (current, next) => suspension ? { task: { ...next, suspension } } : remember(current, rule))
    if (!saved.ok) return saved
    if (suspension) emit(env, "suspended", suspension.reason)
    return success(undefined)
  }

  const started = await env.options.sessions.commit(env.sessionId, current => {
    const latest = sameTask(current, task.taskId)
    if (!latest.ok) return latest
    if (latest.data.pending[0]?.operationId !== first.operationId || latest.data.suspension) return failure("待执行的调用已被其他执行方处理", 409)
    return success({ task: { ...latest.data, pending: [{ ...first, started: true }, ...latest.data.pending.slice(1)] } })
  })
  if (!started.ok) return started
  emitTool(env, "tool_call", first.call)
  const outcome = await settle(env.tools.dispatch(first.call, dispatchContext(env, started.data, task, first, signal, expanded, approved)),
    signal, STOP_GRACE_MS)
  const unknown = outcome.kind === "abandoned" ? unknownResult()
    : outcome.value.kind === "done" && outcome.value.result.code === TOOL_ERRORS.timeout ? unknownResult(outcome.value.result.msg) : undefined
  if (unknown) {
    const saved = await commitResults(env, task, 1, [toolMessage(first.call.id, unknown)], expanded, current => ({
      unverified: [...current.snapshot.unverified.filter(op => op.operationId !== first.operationId), { operationId: first.operationId, taskId: task.taskId, call: first.call,
        ...(task.toolScope && { toolScope: task.toolScope }), historyIndex: historyEnd(current) }]
    }))
    if (saved.ok) report(env, first, unknown)
    return saved.ok ? success(undefined) : saved
  }
  const value = (outcome as Extract<Settled, { kind: "result" }>).value
  const suspension = suspensionFor(first, value)
  if (suspension) {
    const saved = await commitResults(env, task, 0, [], expanded, (_current, next) => ({
      task: { ...next, pending: [first, ...next.pending.slice(1)], suspension }
    }))
    if (saved.ok) emit(env, "suspended", suspension.reason)
    return saved.ok ? success(undefined) : saved
  }
  const result = value.kind === "done" ? value.result : failure("工具返回了无效的分发结果", TOOL_ERRORS.failed)
  const rule = value.kind === "done" && result.ok && approved?.remember ? value.approvalRule : undefined
  const saved = await commitResults(env, task, 1, [toolMessage(first.call.id, result)], expanded,
    current => remember(current, rule))
  if (saved.ok) report(env, first, result)
  return saved.ok ? success(undefined) : saved
}
