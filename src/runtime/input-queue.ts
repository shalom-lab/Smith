import { agentInputSchema, type AgentInput, type ModelBinding } from "../interfaces/model.js"
import { checkInput, queuedInput, userMessage } from "../model/input.js"
import { bindingRoute, selectModel } from "./model-request.js"
import { readRecent, saveSession } from "./session-io.js"
import { describe, failure, success } from "../core/result.js"
import { emitSafely } from "../core/events.js"
import type { RuntimeServices } from "./services.js"
import type { Result } from "../interfaces/result.js"
import type { InputQueue, RuntimeOptions } from "../interfaces/runtime.js"
import type { InputRoute, InputQueueEntry, Session } from "../interfaces/session.js"
import { sameInputRoute } from "../session/input-queue.js"

export async function appendInput(
  services: RuntimeServices,
  input: AgentInput | readonly AgentInput[],
  taskId: string | null,
  expectedModel: InputRoute | undefined,
  abortSignal: AbortSignal | undefined,
  selectModel: (signal: AbortSignal, stored?: InputRoute) => Promise<Result<ModelBinding>>,
  validate: () => Promise<Result<void>>
): Promise<Result<void>> {
  const inputQueue = services.sessions.inputQueue!
  try {
    const batch: readonly AgentInput[] = typeof input === "string" || "images" in input ? [input] : input
    const textOnly = batch.every(item => typeof item === "string")
    if (expectedModel || !textOnly) {
      if (!inputQueue.defer) return failure("输入队列不支持绑定模型的输入")
      const checked = await selectModel(abortSignal ?? new AbortController().signal, expectedModel)
      if (!checked.ok) return checked
      if (!textOnly) {
        if (!inputQueue.appendInputs) return failure("输入队列不支持保存图片", 501)
        for (const item of batch) {
          const valid = checkInput(item, checked.data.capabilities)
          if (!valid.ok) return valid
        }
        return await inputQueue.appendInputs(services.sessionId, batch, taskId, services.mode, bindingRoute(checked.data), validate)
      }
    }
    const text = batch.length === 1 ? batch[0] : batch
    if (services.mode === "plan") {
      if (!inputQueue.appendPlan) return failure("输入队列不支持保存规划模式", 501)
      return await inputQueue.appendPlan(services.sessionId, typeof text === "string" ? [text] : text, taskId, expectedModel, validate)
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
  route: InputRoute,
  capabilities: ModelBinding["capabilities"]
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
    if (item.expectedModel && (item.taskId !== state.taskId || !sameInputRoute(route, item.expectedModel) ||
        !checkInput(queuedInput(item), capabilities).ok)) {
      deferred.push(item.id)
      continue
    }
    if (item.taskId !== state.taskId) continue
    if ((item.mode ?? "execute") !== (state.mode ?? "execute")) return failure("补充输入与任务模式不一致", 409)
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
    state.history.push(userMessage(queuedInput(item), true))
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

// The candidate was withdrawn between selection and admission. Provider/storage failures still propagate.
export const inputWithdrawn = failure("该输入已离开待处理队列", 404)

const inputs = agentInputSchema.array().nonempty()

/** The host owns execution and cancellation. Queue operations own input identity and admission. */
export function createInputQueue(options: RuntimeOptions, host: Pick<InputQueue, "drain"> & {
  readRecent(): Promise<Result<Session | null>>
  services(): RuntimeServices
  busy(): boolean
  wake(): void
  checkTarget(taskId: string, route?: InputRoute, activeRoute?: InputRoute): Promise<Result<void>>
  interrupt(taskId: string): void
}): InputQueue {
  async function enqueue(input: AgentInput | readonly AgentInput[]): Promise<Result<void>> {
    // Snapshot before model selection or the input queue lock can yield to the host.
    const parsed = inputs.safeParse(Array.isArray(input) ? input : [input])
    if (!parsed.success) return failure("排队输入需要非空文本或有效图片", 400)
    const text = parsed.data.length === 1 ? parsed.data[0] : parsed.data
    if (!options.sessions.inputQueue) return failure("会话仓库未配置输入队列")
    const { abortSignal } = options
    if (abortSignal?.aborted) return failure("执行已停止")
    let waiting = false
    const queued = await appendInput(host.services(), text, null, options.expectedModel, abortSignal,
      (signal, stored) => selectModel(options, signal, stored),
      async () => {
        if (abortSignal?.aborted) return failure("执行已停止")
        if (options.requireExisting || !host.busy()) {
          const state = await host.readRecent()
          if (!state.ok && options.requireExisting) return state
          waiting = Boolean(state.data?.pending || state.data?.approval)
        }
        return success(undefined)
      })
    if (!queued.ok) return queued
    if (host.busy()) host.wake()
    else if (!waiting) void host.drain()
    return queued
  }

  async function changeQueued(inputId: string, change: { text: string } | { taskId: string } | null): Promise<Result<void>> {
    const { sessions, sessionId } = options
    if (!sessions.inputQueue) return failure("会话仓库未配置输入队列")
    try {
      const result = await sessions.inputQueue.updatePending(sessionId, inputId, async entry => {
        if (options.abortSignal?.aborted) return failure("执行已停止", 499)
        const loaded = await readRecent(options)
        if (!loaded.ok) return loaded
        const state = loaded.data
        if (state?.consumedInputIds?.includes(inputId)) return failure("该输入已被领取", 409)
        if (!change) return success(null)
        if ("text" in change) {
          if (!change.text.trim() && !entry.images) return failure("输入需要非空文本", 400)
          return success({ text: change.text, taskId: null })
        }
        const taskId = change.taskId
        if (!state?.active || state.taskId !== taskId || state.pending || state.approval)
          return failure("原任务已结束或正在等待确认", 409)
        if ((entry.mode ?? "execute") !== (state.mode ?? "execute")) return failure("排队消息与当前任务的模式不一致", 409)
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
      const result = await enqueue(text)
      if (result.ok) emitSafely(options.events, { type: "input_queue_changed", sessionId: options.sessionId, detail: "" })
      return result
    },
    list: async () => {
      const queue = options.sessions.inputQueue
      if (!queue) return failure("会话仓库未配置输入队列")
      const rows = await queue.read(options.sessionId)
      if (!rows.ok) return rows
      const pending = rows.data.filter(row => row.taskId === null)
      if (!pending.length) return success(pending)
      // The checkpoint may be committed while its queue acknowledgement is still pending.
      const loaded = await host.readRecent()
      if (!loaded.ok) return loaded
      const consumed = new Set(loaded.data?.consumedInputIds)
      return success(consumed.size ? pending.filter(row => !consumed.has(row.id)) : pending)
    },
    update: (inputId, text) => typeof text === "string" ? changeQueued(inputId, { text })
      : Promise.resolve(failure("输入需要非空文本")),
    delete: inputId => changeQueued(inputId, null),
    steer: (inputId, taskId) => taskId ? changeQueued(inputId, { taskId })
      : Promise.resolve(failure("需要指定正在执行的任务")),
    drain: host.drain
  }
}
