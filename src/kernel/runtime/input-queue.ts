import { readRecent, saveSession } from "./session-io.js"
import { describe, failure, success } from "../result.js"
import { emitSafely } from "../events.js"
import type { RuntimeServices } from "./services.js"
import { persistInterruptionWithServices } from "./services.js"
import type { TurnAction } from "./types.js"
import type { Result } from "../../interfaces/result.js"
import type { AgentInputQueue, Outcome, RuntimeOptions } from "../../interfaces/runtime.js"
import type { InputRoute, InputQueueEntry, Session } from "../../interfaces/session.js"
import { sameInputRoute } from "../../session/input-queue.js"

export async function appendInput(
  services: RuntimeServices,
  text: string | readonly string[],
  taskId: string | null,
  expectedModel: InputRoute | undefined,
  abortSignal: AbortSignal | undefined,
  selectModel: (signal: AbortSignal, stored?: InputRoute) => Promise<Result<unknown>>,
  validate: () => Promise<Result<void>>
): Promise<Result<void>> {
  const inputQueue = services.sessions.inputQueue!
  try {
    if (expectedModel) {
      if (!inputQueue.defer) return failure("输入队列不支持绑定模型的输入")
      const checked = await selectModel(abortSignal ?? new AbortController().signal, expectedModel)
      if (!checked.ok) return checked
    }
    if (typeof text !== "string") {
      if (!inputQueue.appendBatch) return failure("输入队列不支持批量入队", 501)
      return await inputQueue.appendBatch(services.sessionId, text, expectedModel, validate)
    }
    if (!expectedModel) return await inputQueue.append(services.sessionId, text, taskId, validate)
    if (!inputQueue.appendRouted) return failure("输入队列不支持绑定模型的输入")
    return await inputQueue.appendRouted(services.sessionId, text, taskId, expectedModel, validate)
  } catch (error) { return failure(describe(error)) }
}

export async function applySteering(
  services: RuntimeServices,
  state: Session,
  route?: InputRoute
): Promise<Result<void>> {
  const { sessions, sessionId } = services
  if (!sessions.inputQueue) return success(undefined)
  const queued = await sessions.inputQueue.read(sessionId)
  if (!queued.ok) return queued
  const receipts = new Set(state.consumedInputIds ?? [])
  const fresh: InputQueueEntry[] = []
  const deferred: string[] = []
  for (const item of queued.data) {
    if (item.taskId === null || receipts.has(item.id)) continue
    if (item.expectedModel && (item.taskId !== state.taskId || !sameInputRoute(route, item.expectedModel))) {
      deferred.push(item.id)
      continue
    }
    if (item.taskId !== state.taskId) continue
    fresh.push(item)
  }
  if (deferred.length) {
    if (!sessions.inputQueue.defer) return failure("输入队列无法保留等待原模型的输入")
    const kept = await sessions.inputQueue.defer(sessionId, deferred)
    if (!kept.ok) return kept
  }
  for (const item of fresh) {
    if (item.expectedModel && (!state.expectedModel || item.expectedModel.routeKey !== undefined)) {
      state.expectedModel = item.expectedModel
    }
    state.history.push({ role: "user", content: item.text, steer: true })
    receipts.add(item.id)
  }
  const stale = queued.data.filter(item =>
    item.taskId !== null && item.taskId !== state.taskId && !item.expectedModel)
  if (receipts.size || stale.length) {
    state.consumedInputIds = [...receipts]
    const saved = await saveSession(services, state)
    if (!saved.ok) return saved
    const ack = await sessions.inputQueue.acknowledge(sessionId, [...receipts, ...stale.map(item => item.id)])
    if (!ack.ok) return ack
    state.consumedInputIds = []
  }
  return success(undefined)
}

export type DrainQueueHost = {
  services: RuntimeServices
  readRecent: () => Promise<Result<Session | null>>
  executeAction: (action: Extract<TurnAction, { kind: "input" | "recoverSteering" }>, signal: AbortSignal) => Promise<Result<Outcome>>
  onTaskFailure: (result: Extract<Result<never>, { ok: false }>) => void
}

// The candidate was withdrawn between selection and admission. Provider/storage failures still propagate.
export const inputWithdrawn = failure("该输入已离开待处理队列", 404)

/** Drain durable input queue items while holding the session controller. */
export async function drainQueuedInputs(host: DrainQueueHost, signal: AbortSignal): Promise<Result<void>> {
  const { services } = host
  const { sessions, sessionId } = services
  if (!sessions.inputQueue) return failure("会话仓库未配置输入队列")
  let taskFailed = false
  let failedReceipt: string | undefined
  while (!signal.aborted) {
    const loaded = await host.readRecent()
    if (!loaded.ok) return loaded
    const state = loaded.data
    if (state?.pending || state?.approval || (state?.active && taskFailed)) {
      return success(undefined)
    }
    const items = await sessions.inputQueue.read(sessionId)
    if (!items.ok) return items
    // A checkpoint can reach storage even when the subsequent queue write fails.
    if (state?.consumedInputIds?.length && items.data.some(item => state.consumedInputIds!.includes(item.id))) {
      const ack = await sessions.inputQueue.acknowledge(sessionId, state.consumedInputIds)
      if (!ack.ok) return ack
      continue
    }
    const stranded = items.data.filter(item => item.expectedModel && item.taskId !== null &&
      (!state?.active || item.taskId !== state.taskId) && !state?.consumedInputIds?.includes(item.id))
    if (stranded.length && sessions.inputQueue.defer) {
      const kept = await sessions.inputQueue.defer(sessionId, stranded.map(item => item.id))
      if (!kept.ok) return kept
      continue
    }
    if (state?.active) {
      if (!sessions.ownership) return failure("恢复中断的执行需要共享会话锁")
      const steering = items.data.some(item =>
        item.taskId === state.taskId && !item.expectedModel && !state.consumedInputIds?.includes(item.id))
      if (steering) {
        const resumed = await host.executeAction({ kind: "recoverSteering" }, signal)
        if (!resumed.ok) {
          host.onTaskFailure(resumed)
          if (signal.aborted) return success(undefined)
          taskFailed = true
        } else if ("pending" in resumed.data) return success(undefined)
      } else {
        const closed = await persistInterruptionWithServices(services, state)
        if (!closed.ok) return closed
        emitSafely(services.events, { type: "stopped", sessionId, detail: "上次执行已中断" }, state.origin)
      }
      continue
    }
    const next = items.data.find(item => item.taskId === null && !state?.consumedInputIds?.includes(item.id))
    if (!next || next.id === failedReceipt) return success(undefined)
    const result = await host.executeAction(
      { kind: "input", input: next.text, receipt: next.id, expectedModel: next.expectedModel }, signal)
    if (!result.ok) {
      if (result === inputWithdrawn) continue
      host.onTaskFailure(result)
      if (signal.aborted) return success(undefined)
      taskFailed = true
      failedReceipt = next.id
    } else if ("pending" in result.data) return success(undefined)
  }
  return failure("执行已停止")
}

/** The host owns execution and cancellation. Queue operations own input identity and admission. */
export function createAgentInputQueue(options: RuntimeOptions, host: Pick<AgentInputQueue, "add" | "drain"> & {
  checkTarget(taskId: string, route?: InputRoute, activeRoute?: InputRoute): Promise<Result<void>>
  interrupt(taskId: string): void
}): AgentInputQueue {
  async function changeQueued(inputId: string, change: { text: string } | { taskId: string } | null): Promise<Result<void>> {
    const { sessions, sessionId } = options
    if (!sessions.inputQueue) return failure("会话仓库未配置输入队列")
    try {
      const result = await sessions.inputQueue.updatePending(sessionId, inputId, async entry => {
        const loaded = await readRecent(options)
        if (!loaded.ok) return loaded
        const state = loaded.data
        if (state?.consumedInputIds?.includes(inputId)) return failure("该输入已被领取", 409)
        if (!change) return success(null)
        if ("text" in change) return success({ text: change.text, taskId: null })
        const taskId = change.taskId
        if (!state?.active || state.taskId !== taskId || state.pending || state.approval)
          return failure("原任务已结束或正在等待确认", 409)
        const target = await host.checkTarget(taskId, entry.expectedModel, state.expectedModel)
        if (!target.ok) return target
        return success({ text: entry.text, taskId })
      })
      if (!result.ok) return result
      if (!result.data) return failure("该输入已离开待处理队列", 404)
      if (change && "taskId" in change) host.interrupt(change.taskId)
      emitSafely(options.events, { type: "input_queue_changed", sessionId, detail: "" })
      return success(undefined)
    } catch (error) { return failure(describe(error)) }
  }

  return {
    add: async text => {
      const result = await host.add(text)
      if (result.ok) emitSafely(options.events, { type: "input_queue_changed", sessionId: options.sessionId, detail: "" })
      return result
    },
    list: async () => {
      const queue = options.sessions.inputQueue
      if (!queue) return failure("会话仓库未配置输入队列")
      const rows = await queue.read(options.sessionId)
      return rows.ok ? success(rows.data.filter(row => row.taskId === null)) : rows
    },
    update: (id, text) => typeof text === "string" && text.trim() ? changeQueued(id, { text })
      : Promise.resolve(failure("输入需要非空文本")),
    delete: id => changeQueued(id, null),
    steer: (id, taskId) => taskId ? changeQueued(id, { taskId })
      : Promise.resolve(failure("需要指定正在执行的任务")),
    drain: host.drain
  }
}
