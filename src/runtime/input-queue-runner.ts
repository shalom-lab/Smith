import { failure, success } from "../core/result.js"
import { emitSafely } from "../core/events.js"
import type { Result } from "../interfaces/result.js"
import type { Outcome } from "../interfaces/runtime.js"
import type { Session } from "../interfaces/session.js"
import { inputWithdrawn } from "./input-queue.js"
import { persistInterruptionWithServices, type RuntimeServices } from "./services.js"
import type { TurnAction } from "./types.js"

export class InputQueueRunner {
  private active?: Promise<Result<void>>
  private wakeRequested = false

  get running() { return this.active !== undefined }

  wake() { this.wakeRequested = true }

  run(consume: () => Promise<Result<void>>, signal?: AbortSignal) {
    return this.active ??= this.consumeUntilIdle(consume, signal)
  }

  private async consumeUntilIdle(consume: () => Promise<Result<void>>, signal?: AbortSignal) {
    let firstFailure: Result<void> | undefined
    try {
      do {
        this.wakeRequested = false
        const result = await consume()
        if (!result.ok) firstFailure ??= result
      } while (this.wakeRequested && !signal?.aborted)
      return firstFailure ?? success(undefined)
    } finally { this.active = undefined }
  }
}

export type DrainQueueHost = {
  services: RuntimeServices
  readRecent: () => Promise<Result<Session | null>>
  executeAction: (action: Extract<TurnAction, { kind: "input" | "recoverSteering" }>, signal: AbortSignal) => Promise<Result<Outcome>>
  onTaskFailure: (result: Extract<Result<never>, { ok: false }>) => void
}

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
