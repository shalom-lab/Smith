import { setCheckpoint } from "../session/checkpoint.js"
import { saveSession } from "./session-io.js"
import { failure, success } from "../core/result.js"
import { callKey, recordResult, waitForApproval } from "./approval.js"
import { markOperation } from "./operations.js"
import { handleAskUser } from "./ask-user.js"
import { emitToolEvent, executionScope, type RuntimeServices } from "./services.js"
import { executeBuiltinOrHost, isBuiltinToolName } from "./tool-builtins.js"
import type { Result } from "../interfaces/result.js"
import type { Session } from "../interfaces/session.js"
import type { Outcome } from "../interfaces/runtime.js"

type Waiting = Extract<Outcome, { status: "waiting_user_reply" | "waiting_approval" }>

/** A waiting outcome has its own durable checkpoint. A drained batch commits its receipts before the next model request. */
export async function runToolBatch(
  services: RuntimeServices, state: Session, signal: AbortSignal
): Promise<Result<Waiting | null>> {
  const { tools } = services
  while (state.remaining.length) {
    const call = state.remaining.shift()!
    emitToolEvent(services, "tool_call", call, call.name)
    let result: Result<unknown>
    if (call.name === "ask_user") {
      const handled = await handleAskUser(services, state, call, signal)
      if (!handled.ok) return handled
      if (handled.data.status === "waiting") return success(handled.data.outcome)
      result = handled.data.result
    } else if (state.denied?.includes(callKey(call))) {
      result = failure("用户已拒绝相同操作")
    } else if (tools.permission(call.name) === "ask") {
      if (!services.sessions.ownership) return failure("此存储未提供授权领取机制")
      const preview = await tools.prepare(call.name, call.args, state.expanded, signal, undefined,
        executionScope(services, state.taskId!, state.toolScope))
      if (preview.ok) {
        const waiting = await waitForApproval(services, state, call, preview.data)
        return waiting.ok ? success({ status: "waiting_approval", pending: waiting.data }) : waiting
      }
      result = preview
    } else if (!isBuiltinToolName(call.name) && tools.permission(call.name) === "deny") {
      result = failure("工具未开放")
    } else {
      const marked = await markOperation(services, state, call)
      if (!marked.ok) return marked
      result = await executeBuiltinOrHost(services, call, state, signal)
      setCheckpoint(state, { kind: "running" })
    }
    recordResult(services, state, call, result)
    signal.throwIfAborted()
  }
  const saved = await saveSession(services, state)
  return saved.ok ? success(null) : saved
}
