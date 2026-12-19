import { failure, success } from "../result.js"
import { toolMessage } from "./records.js"
import type { RuntimeEnv } from "./env.js"
import type { Result } from "../../interfaces/result.js"
import type { OperationOutcome } from "../../interfaces/tools.js"
import type { UnverifiedOperation } from "../../interfaces/task.js"

async function check(env: RuntimeEnv, op: UnverifiedOperation, signal: AbortSignal): Promise<Result<OperationOutcome>> {
  return env.tools.checkOutcome(op.call, {
    signal, operationId: op.operationId, expanded: [op.call.name], approvalRules: [],
    task: { sessionId: env.sessionId, taskId: op.taskId, ...(op.toolScope && { toolScope: op.toolScope }), origin: env.origin },
    progress: () => {}, expand: () => {}
  })
}

/** 核实结果写回历史中那条"结果未知"的消息，并把操作移出待核实列表。仍无法确认时保持原样。 */
async function record(env: RuntimeEnv, op: UnverifiedOperation, outcome: OperationOutcome): Promise<Result<void>> {
  if (outcome.status === "unknown") return success(undefined)
  const result = outcome.status === "completed" ? outcome.result : failure("核实结果：操作没有生效", 410)
  const saved = await env.options.sessions.commit(env.sessionId, current => {
    const listed = current.snapshot.unverified.find(item => item.operationId === op.operationId)
    if (!listed || listed.taskId !== op.taskId || current.snapshot.task?.pending.some(item => item.operationId === op.operationId)) return failure("操作已经核实或重试", 409)
    const message = { ...toolMessage(op.call.id, result) }
    return success({
      rewrite: [{ index: listed.historyIndex, message }],
      unverified: current.snapshot.unverified.filter(item => item.operationId !== op.operationId)
    })
  })
  return saved.ok ? success(undefined) : saved
}

/** 核实一个结果未知的操作。任何状态下都可以调用。 */
export async function checkOperation(env: RuntimeEnv, operationId: string, signal: AbortSignal, retry = false): Promise<Result<OperationOutcome>> {
  const read = await env.options.sessions.read(env.sessionId)
  if (!read.ok) return read
  if (read.data?.snapshot.task?.pending.some(item => item.operationId === operationId)) return failure("操作正在重试", 409)
  const op = read.data?.snapshot.unverified.find(item => item.operationId === operationId)
  if (!op) return failure("没有这个待核实的操作", 404)
  const outcome = await check(env, op, signal)
  if (!outcome.ok) return outcome
  if (retry && outcome.data.status !== "completed") return outcome
  const saved = await record(env, op, outcome.data)
  return saved.ok ? outcome : saved
}

/** 新任务开始前核实全部待核实操作。失败或仍无法确认的保留，不阻止任务开始。 */
export async function verifyAll(env: RuntimeEnv, unverified: readonly UnverifiedOperation[], signal: AbortSignal): Promise<void> {
  for (const op of unverified) {
    if (signal.aborted) return
    const outcome = await check(env, op, signal).catch(() => undefined)
    if (outcome?.ok) await record(env, op, outcome.data)
  }
}
