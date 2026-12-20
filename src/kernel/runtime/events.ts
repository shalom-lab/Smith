import { emitKernel } from "../events.js"
import type { RuntimeEnv } from "./env.js"
import type { KernelEvent } from "../../interfaces/events.js"
import type { ToolCall } from "../../interfaces/model.js"

type SimpleType = "task_started" | "suspended" | "done" | "output_truncated" | "model_start" | "model_delta" | "error" | "stopped"

export function emit(env: RuntimeEnv, type: SimpleType, detail = "") {
  emitKernel(env.options.events, { type, sessionId: env.sessionId, detail }, env.origin)
}

export function emitEvent(env: RuntimeEnv, event: KernelEvent) {
  emitKernel(env.options.events, event, env.origin)
}

export function emitTool(env: RuntimeEnv, type: "tool_call" | "tool_start" | "tool_progress", call: ToolCall, detail = call.name) {
  emitKernel(env.options.events, { type, sessionId: env.sessionId, callId: call.id, detail }, env.origin)
}

export function emitToolResult(env: RuntimeEnv, call: ToolCall, code: number) {
  emitKernel(env.options.events, { type: "tool_result", sessionId: env.sessionId, callId: call.id, detail: call.name, code }, env.origin)
}
