import { queuedInput } from "../model/input.js"
import { describe, failure, success } from "../core/result.js"
import { emitSafely } from "../core/events.js"
import type { Result } from "../interfaces/result.js"
import type { Outcome } from "../interfaces/runtime.js"
import type { Session } from "../interfaces/session.js"
import { inputWithdrawn } from "./input-queue.js"
import { emitRuntime, persistInterruptionWithServices, type RuntimeServices } from "./services.js"
import type { TaskAction } from "./types.js"

export class InputQueueRunner {
  private active?: Promise<Result<void>>
  private wakeRequested = false

  get running() { return this.active !== undefined }

  wake() { this.wakeRequested = true }

  settled() { return this.active }

  constructor(private readonly host: QueueHost) {}

  run(): Promise<Result<void>> {
    if (this.host.signal?.aborted) return Promise.resolve(failure("执行已停止", 499))
    if (this.active) return this.active
    const released = this.host.released()
    if (released) return released.then(() => this.run())
    if (!this.host.services().sessions.inputQueue) return Promise.resolve(failure("会话仓库未配置输入队列"))
    this.active = this.consumeUntilIdle()
    return this.active
  }

  // Inspect receipts without reacquiring the session lock behind another controller.
  async hasPendingInput() {
    if (this.wakeRequested) return true
    const services = this.host.services()
    const queue = services.sessions.inputQueue
    if (!queue) return false
    try {
      const items = await queue.read(services.sessionId)
      if (items.ok) return items.data.length > 0
      emitRuntime(services, "error", items.msg)
    } catch (error) { emitRuntime(services, "error", describe(error)) }
    return false
  }

  handoff(pending: boolean) {
    if (pending || this.wakeRequested) void this.run()
  }

  private async consumeOnce() {
    const host = this.host
    let firstFailure: Result<void> | undefined
    const result = await host.withController(signal => drainQueuedInputs({
      services: host.services(),
      readRecent: host.readRecent,
      executeAction: host.executeAction,
      onTaskFailure: failure => {
        firstFailure ??= failure
        emitRuntime(host.services(), signal.aborted ? "stopped" : "error", failure.msg)
      }
    }, signal))
    if (!result.ok) {
      emitRuntime(host.services(), host.signal?.aborted ? "stopped" : "error", result.msg)
      return result
    }
    return firstFailure ?? result
  }

  private async consumeUntilIdle() {
    let firstFailure: Result<void> | undefined
    try {
      do {
        this.wakeRequested = false
        const result = await this.consumeOnce()
        if (!result.ok) firstFailure ??= result
      } while (this.wakeRequested && !this.host.signal?.aborted)
      return firstFailure ?? success(undefined)
    } finally { this.active = undefined }
  }
}

type QueueHost = Pick<DrainQueueHost, "readRecent" | "executeAction"> & {
  services(): RuntimeServices
  released(): Promise<void> | undefined
  withController(work: (signal: AbortSignal) => Promise<Result<void>>): Promise<Result<void>>
  signal?: AbortSignal
}

type DrainQueueHost = {
  services: RuntimeServices
  readRecent: () => Promise<Result<Session | null>>
  executeAction: (action: Extract<TaskAction, { kind: "input" | "recoverSteering" }>, signal: AbortSignal) => Promise<Result<Outcome>>
  onTaskFailure: (result: Extract<Result<never>, { ok: false }>) => void
}

/** Drain durable input queue items while holding the session controller. */
async function drainQueuedInputs(host: DrainQueueHost, signal: AbortSignal): Promise<Result<void>> {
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
      if ((state.mode ?? "execute") !== services.mode) return failure("请切回原任务模式", 409)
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
    if ((next.mode ?? "execute") !== services.mode) return failure("请使用排队消息原有的模式继续", 409)
    const result = await host.executeAction(
      { kind: "input", input: queuedInput(next), receipt: next.id, expectedModel: next.expectedModel }, signal)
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
