import { describe, failure, success, type Result } from "../core/result.js"
import { emitSafely } from "../core/events.js"
import { sameInputRoute, type InboxInput, type InputRoute } from "../session/inbox.js"
import type { Session } from "../session/store.js"
import type { RuntimeServices } from "./services.js"
import { persistInterruptionWithServices, saveWithServices } from "./services.js"
import type { Outcome } from "./types.js"

export async function appendInput(
  services: RuntimeServices,
  text: string,
  taskId: string | null,
  expectedModel: InputRoute | undefined,
  abortSignal: AbortSignal | undefined,
  selectModel: (signal: AbortSignal, stored?: InputRoute) => Promise<Result<unknown>>,
  validate: () => Promise<Result<void>>
): Promise<Result<void>> {
  const inbox = services.sessions.inbox!
  if (!expectedModel) return inbox.append(services.sessionId, text, taskId, validate)
  if (!inbox.appendRouted || !inbox.defer) return failure("收件箱不支持绑定模型的输入")
  try {
    const route = await selectModel(abortSignal ?? new AbortController().signal, expectedModel)
    if (!route.ok) return route
    return await inbox.appendRouted(services.sessionId, text, taskId, expectedModel, validate)
  } catch (error) { return failure(describe(error)) }
}

export async function applySteering(
  services: RuntimeServices,
  state: Session,
  route?: InputRoute
): Promise<Result<void>> {
  const { sessions, sessionId } = services
  if (!sessions.inbox) return success(undefined)
  const inbox = await sessions.inbox.read(sessionId)
  if (!inbox.ok) return inbox
  const receipts = new Set(state.consumedInputIds ?? [])
  const fresh: InboxInput[] = []
  const deferred: string[] = []
  for (const item of inbox.data) {
    if (item.taskId === null || receipts.has(item.id)) continue
    if (item.expectedModel && (item.taskId !== state.taskId || !sameInputRoute(route, item.expectedModel))) {
      deferred.push(item.id)
      continue
    }
    if (item.taskId !== state.taskId) continue
    fresh.push(item)
  }
  if (deferred.length) {
    if (!sessions.inbox.defer) return failure("收件箱无法保留等待原模型的输入")
    const kept = await sessions.inbox.defer(sessionId, deferred)
    if (!kept.ok) return kept
  }
  for (const item of fresh) {
    if (item.expectedModel && (!state.expectedModel || item.expectedModel.routeKey !== undefined)) {
      state.expectedModel = item.expectedModel
    }
    state.history.push({ role: "user", content: item.text, steer: true })
    receipts.add(item.id)
  }
  const stale = inbox.data.filter(item =>
    item.taskId !== null && item.taskId !== state.taskId && !item.expectedModel)
  if (receipts.size || stale.length) {
    state.consumedInputIds = [...receipts]
    const saved = await saveWithServices(services, state)
    if (!saved.ok) return saved
    const ack = await sessions.inbox.acknowledge(sessionId, [...receipts, ...stale.map(item => item.id)])
    if (!ack.ok) return ack
    state.consumedInputIds = []
  }
  return success(undefined)
}

export type QueueAction =
  | { input: string; receipt?: string; expectedModel?: InputRoute }
  | { recoverSteering: true }

export type DrainQueueHost = {
  services: RuntimeServices
  loadForUpdate: () => Promise<Result<Session | null>>
  executeAction: (action: QueueAction, signal: AbortSignal) => Promise<Result<Outcome>>
  emitErrorOrStopped: (aborted: boolean, msg: string) => void
}

/** Drain durable inbox items while holding the session controller. */
export async function drainQueuedInputs(host: DrainQueueHost, signal: AbortSignal): Promise<Result<void>> {
  const { services } = host
  const { sessions, sessionId } = services
  if (!sessions.inbox) return failure("会话仓库未配置输入收件箱")
  let firstFailure: Result<void> | undefined
  let failedReceipt: string | undefined
  while (!signal.aborted) {
    const loaded = await host.loadForUpdate()
    if (!loaded.ok) return loaded
    const state = loaded.data
    if (state?.pending || state?.approval || (state?.active && firstFailure)) {
      return firstFailure ?? success(undefined)
    }
    const items = await sessions.inbox.read(sessionId)
    if (!items.ok) return items
    const stranded = items.data.filter(item => item.expectedModel && item.taskId !== null &&
      (!state?.active || item.taskId !== state.taskId) && !state?.consumedInputIds?.includes(item.id))
    if (stranded.length && sessions.inbox.defer) {
      const kept = await sessions.inbox.defer(sessionId, stranded.map(item => item.id))
      if (!kept.ok) return kept
      continue
    }
    if (state?.active) {
      if (!sessions.ownership) return failure("恢复中断的执行需要共享会话锁")
      const steering = items.data.some(item =>
        item.taskId === state.taskId && !item.expectedModel && !state.consumedInputIds?.includes(item.id))
      if (steering) {
        const resumed = await host.executeAction({ recoverSteering: true }, signal)
        if (!resumed.ok) {
          host.emitErrorOrStopped(false, resumed.msg)
          firstFailure = resumed
        } else if ("pending" in resumed.data) return success(undefined)
      } else {
        const closed = await persistInterruptionWithServices(services, state)
        if (!closed.ok) return closed
        emitSafely(services.events, { type: "stopped", sessionId, detail: "上次执行已中断" }, state.origin)
      }
      continue
    }
    const next = items.data.find(item => item.taskId === null && !state?.consumedInputIds?.includes(item.id))
    if (!next || next.id === failedReceipt) return firstFailure ?? success(undefined)
    const result = await host.executeAction(
      { input: next.text, receipt: next.id, expectedModel: next.expectedModel }, signal)
    if (!result.ok) {
      host.emitErrorOrStopped(signal.aborted, result.msg)
      firstFailure ??= result
      failedReceipt = next.id
    } else if ("pending" in result.data) return firstFailure ?? success(undefined)
  }
  return failure("执行已停止")
}
