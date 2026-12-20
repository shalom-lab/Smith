import { queuedInput, checkInput } from "../model/input.js"
import { describe, failure, success } from "../result.js"
import { sameRoute } from "../session/route.js"
import { liveRules } from "../tools/approval.js"
import { emit } from "./events.js"
import { executePending, type Approved } from "./tool-calls.js"
import { modelStep } from "./step.js"
import { closeStopped } from "./stop.js"
import { selectModel, bindingRoute } from "./model.js"
import { verifyAll } from "./operations.js"
import { lastMessage, messagesFor, newTask, outcomeOf, sameTask, userMessage } from "./records.js"
import type { RuntimeEnv } from "./env.js"
import type { Result } from "../../interfaces/result.js"
import type { QueuedMessage, SessionLock } from "../../interfaces/persistence.js"
import type { TaskCheckpoint, TaskOutcome } from "../../interfaces/task.js"

/** 本进程里正在执行的任务。只用于直接停止和打断模型生成；跨进程靠存储里的 stopRequested 和会话锁。 */
interface LiveTask {
  abort(): void
  interruptModel(): void
  readonly settled: Promise<Result<TaskOutcome>>
}

const live = new WeakMap<SessionLock, Map<string, LiveTask>>()

export function liveTask(env: RuntimeEnv): LiveTask | undefined {
  return live.get(env.options.sessions.lock)?.get(env.sessionId)
}

/** 登记本进程正在执行的任务，返回注销函数。 */
function track(env: RuntimeEnv, entry: LiveTask): () => void {
  let tasks = live.get(env.options.sessions.lock)
  if (!tasks) live.set(env.options.sessions.lock, tasks = new Map())
  tasks.set(env.sessionId, entry)
  return () => { if (tasks.get(env.sessionId) === entry) tasks.delete(env.sessionId) }
}

const STEERS_PENDING = 425

/** 有插话还没取走时不结束任务；否则在同一次提交里清空任务，会话回到空闲。 */
async function finish(env: RuntimeEnv, task: TaskCheckpoint): Promise<Result<TaskOutcome | null>> {
  const saved = await env.options.sessions.commit(env.sessionId, current => {
    const latest = sameTask(current, task.taskId)
    if (!latest.ok) return latest
    if (messagesFor(current, task.taskId).length) return failure("还有插话没有处理", STEERS_PENDING)
    return success({ task: null })
  })
  if (!saved.ok) return saved.code === STEERS_PENDING ? success(null) : saved
  const outcome = outcomeOf(saved.data)
  const last = lastMessage(saved.data)
  if (outcome.status === "done" && !outcome.truncated && last?.role === "assistant")
    env.options.onTaskComplete?.(task.taskId, outcome.text, last.id)
  emit(env, outcome.status === "done" && outcome.truncated ? "output_truncated" : "done",
    outcome.status === "done" ? outcome.text : "")
  return success(outcome)
}

async function suspend(env: RuntimeEnv, task: TaskCheckpoint, suspension: NonNullable<TaskCheckpoint["suspension"]>): Promise<Result<TaskOutcome>> {
  const saved = await env.options.sessions.commit(env.sessionId, current => {
    const latest = sameTask(current, task.taskId)
    if (!latest.ok) return latest
    return success({ task: { ...latest.data, suspension } })
  })
  if (!saved.ok) return saved
  emit(env, "suspended", suspension.reason)
  if (suspension.reason === "error") emit(env, "error", suspension.message)
  return success({ status: "suspended", suspension })
}

/** 取走插话：出队和追加用户消息在同一次提交里完成。 */
async function takeSteers(env: RuntimeEnv, task: TaskCheckpoint, steers: readonly QueuedMessage[]): Promise<Result<void>> {
  const saved = await env.options.sessions.commit(env.sessionId, current => {
    const latest = sameTask(current, task.taskId)
    if (!latest.ok) return latest
    const still = messagesFor(current, task.taskId).filter(item => steers.some(steer => steer.id === item.id))
    return success({ dequeue: still.map(item => item.id), append: still.map(item => userMessage(queuedInput(item), true)) })
  })
  return saved.ok ? success(undefined) : saved
}

/**
 * 执行当前任务直到它停下来：完成、挂起或停止。调用方须持有会话锁。
 * 每一步都从存储重新读取状态，所以崩溃后从检查点继续执行的逻辑与正常执行相同。
 */
export async function runTask(env: RuntimeEnv, approved?: Approved): Promise<Result<TaskOutcome>> {
  const controller = new AbortController()
  const host = env.options.abortSignal
  const signal = host ? AbortSignal.any([controller.signal, host]) : controller.signal
  let interrupt: AbortController | undefined
  let partial = ""
  let settle!: (result: Result<TaskOutcome>) => void
  const entry: LiveTask = {
    abort: () => controller.abort(),
    interruptModel: () => interrupt?.abort(),
    settled: new Promise(resolve => { settle = resolve })
  }
  const release = track(env, entry)
  const run = async (): Promise<Result<TaskOutcome>> => {
    for (;;) {
      const read = await env.options.sessions.read(env.sessionId)
      if (!read.ok) return read
      if (!read.data) return failure("会话不存在", 404)
      const record = read.data
      const task = record.snapshot.task
      if (!task) return success(outcomeOf(record))
      if (task.suspension) return success(outcomeOf(record))
      if (signal.aborted || task.stopRequested) return closeStopped(env, partial)
      partial = ""
      if (task.pending.length) {
        const executed = await executePending(env, record, task, signal, approved)
        approved = undefined
        if (!executed.ok) return executed
        continue
      }
      const steers = messagesFor(record, task.taskId)
      if (steers.length) {
        const taken = await takeSteers(env, task, steers)
        if (!taken.ok) return taken
        continue
      }
      const last = lastMessage(record)
      if (last?.role === "assistant" && !last.calls?.length && last.stopReason !== "stopped") {
        const finished = await finish(env, task)
        if (!finished.ok) return finished
        if (finished.data) return success(finished.data)
        continue
      }
      if (task.steps >= task.stepLimit) return suspend(env, task, { reason: "budget" })
      try {
        const stepped = await modelStep(env, record, task, {
          signal,
          interruption: () => (interrupt = new AbortController()).signal,
          onText: text => { partial += text }
        })
        if (!stepped.ok) return suspend(env, task, { reason: "error", code: stepped.code, message: stepped.msg, ...(stepped.errorKind && { errorKind: stepped.errorKind }) })
      } catch (error) {
        if (signal.aborted) continue
        return suspend(env, task, { reason: "error", code: 500, message: describe(error) })
      }
    }
  }
  try {
    const result = await run().catch((error: unknown) => failure(describe(error)))
    if (!result.ok) emit(env, "error", result.msg)
    settle(result)
    return result
  } finally { release() }
}

/**
 * 用队列里的一条新消息开始任务：先核实遗留的结果未知操作，再在一次提交里出队、
 * 追加用户消息、建立任务检查点并清掉过期的审批规则。调用方须持有会话锁。
 * 解析模型和授权范围可能要等宿主（例如读取凭据），这期间也可以停止：
 * 返回 null 表示任务已经开始，返回结果表示还没执行就停下了。
 */
export async function startTask(env: RuntimeEnv, message: QueuedMessage, host: AbortSignal): Promise<Result<TaskOutcome | null>> {
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, host])
  let settle!: (result: Result<TaskOutcome>) => void
  const release = track(env, { abort: () => controller.abort(), interruptModel() {},
    settled: new Promise(resolve => { settle = resolve }) })
  try {
    const started = await prepareTask(env, message, signal).catch((error: unknown) => failure(describe(error)))
    if (!signal.aborted) {
      settle(started.ok ? success({ status: "stopped", drafts: [] }) : started)
      return started.ok ? success(null) : started
    }
    const stopped: Result<TaskOutcome> = started.ok ? await closeStopped(env)
      : await env.options.sessions.commit(env.sessionId, { dequeue: [message.id] })
        .then(saved => saved.ok ? success({ status: "stopped" as const, drafts: [queuedInput(message)] }) : saved)
    settle(stopped)
    return stopped
  } finally { release() }
}

async function prepareTask(env: RuntimeEnv, message: QueuedMessage, signal: AbortSignal): Promise<Result<void>> {
  const { options } = env
  const read = await options.sessions.read(env.sessionId)
  if (!read.ok) return read
  if (read.data?.snapshot.unverified.length) await verifyAll(env, read.data.snapshot.unverified, signal)
  const binding = await selectModel(options, signal)
  if (binding.ok && !sameRoute(bindingRoute(binding.data), message.route)) return failure("排队消息绑定的模型已变更", 409)
  signal.throwIfAborted()
  if (binding.ok) {
    const valid = checkInput(queuedInput(message), binding.data.capabilities)
    if (!valid.ok) return valid
  }
  const scope = binding.ok && options.captureToolScope ? await options.captureToolScope(signal) : undefined
  signal.throwIfAborted()
  const problem = !binding.ok ? binding : scope && !scope.ok ? scope : undefined
  if (problem) {
    await options.sessions.commit(env.sessionId, { dequeue: [message.id] })
    return problem
  }
  const toolScope = scope?.ok ? scope.data : undefined
  const task = newTask(options.maxSteps, toolScope, binding.ok ? bindingRoute(binding.data) : undefined, env.origin)
  if (options.mode === "plan") task.mode = "plan"
  const saved = await options.sessions.commit(env.sessionId, current => {
    if (current.snapshot.task) return failure("会话已有任务", 409)
    const latest = current.queue.find(item => item.id === message.id)
    if (!latest) return failure("消息已被撤回", 409)
    return success({ dequeue: [message.id], append: [userMessage(queuedInput(latest))], task,
      approvalRules: liveRules(current.snapshot.approvalRules, toolScope) })
  })
  if (!saved.ok) return saved
  emit(env, "task_started", task.taskId)
  return success(undefined)
}
