import { z } from "zod"
import type { EventBus } from "../core/events.js"
import { describe, failure } from "../core/result.js"
import { createResultParser } from "../core/result-schema.js"
import type { AgentRuntime } from "../runtime/agent.js"
import type { WorkerPort } from "../interfaces/host.js"
import type { AgentEvent, AgentStandardEvent } from "../interfaces/events.js"
import type { Result } from "../interfaces/result.js"
import type { Outcome } from "../interfaces/runtime.js"
import { agentInputSchema, type AgentInput } from "../interfaces/model.js"
import { answerSchema, type Answer } from "../interfaces/tools.js"
import { pendingQuestionSchema } from "../interfaces/session.js"
import { pendingApprovalSchema } from "../session/codec.js"

export type { WorkerPort } from "../interfaces/host.js"

const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("run"), input: agentInputSchema }),
  z.strictObject({ action: z.literal("resumeTask"), taskId: z.string().min(1) }),
  z.strictObject({ action: z.literal("resume"), callId: z.string(), answers: z.array(answerSchema.strict()) }),
  z.strictObject({ action: z.literal("approve"), approvalId: z.string() }),
  z.strictObject({ action: z.literal("deny"), approvalId: z.string() }),
  z.strictObject({ action: z.literal("stop") })
])
type Command = z.infer<typeof command>
const parseOutcome = createResultParser(z.discriminatedUnion("status", [
  z.object({ status: z.literal("done"), text: z.string(), structured: z.record(z.string(), z.json()).optional() }),
  z.object({ status: z.literal("truncated"), text: z.string() }),
  z.object({ status: z.literal("waiting_user_reply"), pending: pendingQuestionSchema }),
  z.object({ status: z.literal("waiting_approval"), pending: pendingApprovalSchema })
]) satisfies z.ZodType<Outcome>)
const parseStopped = createResultParser(z.void())
type Response = { type: "smith/reply"; id: string; result: Result<Outcome | void> }
  | { type: "smith/event"; event: AgentEvent; standard: AgentStandardEvent }
  | { type: "smith/disconnected" }

function listen(port: WorkerPort, onMessage: (event: Event) => void, onClose: () => void) {
  const errors = ["close", "error", "messageerror"]
  port.addEventListener("message", onMessage)
  for (const type of errors) port.addEventListener(type, onClose)
  port.start?.()
  return () => {
    port.removeEventListener("message", onMessage)
    for (const type of errors) port.removeEventListener(type, onClose)
  }
}

/** Bind a dedicated worker endpoint to one locally configured runtime and its event stream. */
export function bindWorkerAgent(port: WorkerPort, runtime: AgentRuntime, events?: EventBus) {
  let closed = false
  function send(message: Response) {
    if (closed) return
    try { port.postMessage(message) } catch { void close() }
  }
  const unsubscribe = events?.subscribe((event, standard) => {
    if ("sessionId" in event && event.sessionId === runtime.sessionId) {
      send({ type: "smith/event", event, standard })
    }
  })
  function execute(input: Command) {
    switch (input.action) {
      case "run": return runtime.run(input.input)
      case "resumeTask": return runtime.resumeTask(input.taskId)
      case "resume": return runtime.resume(input.callId, input.answers)
      case "approve": return runtime.approvals.approve(input.approvalId)
      case "deny": return runtime.approvals.deny(input.approvalId)
      case "stop": return runtime.stop()
    }
  }
  const detach = listen(port, async event => {
    const message = (event as MessageEvent).data
    if (message?.type === "smith/close") { await close(); return }
    if (message?.type !== "smith/command" || typeof message.id !== "string") return
    try {
      const parsed = command.safeParse(message.command)
      const result = parsed.success ? await execute(parsed.data) : failure("Worker 命令格式错误")
      send({ type: "smith/reply", id: message.id, result })
    } catch (error) { send({ type: "smith/reply", id: message.id, result: failure(describe(error)) }) }
  }, () => { void close() })
  async function close() {
    if (closed) return
    closed = true
    detach()
    unsubscribe?.()
    try { port.postMessage({ type: "smith/disconnected" }) } catch { /* The host has already left. */ }
    await runtime.dispose()
  }
  return close
}

export class WorkerAgentClient {
  private closed = false
  private readonly pending = new Map<string, (raw: unknown) => void>()
  private readonly detach: () => void

  constructor(
    private readonly port: WorkerPort,
    onEvent?: (event: AgentEvent, standard: AgentStandardEvent) => unknown
  ) {
    this.detach = listen(port, event => {
      const message: Response = (event as MessageEvent).data
      if (message?.type === "smith/disconnected") {
        this.close()
      } else if (message?.type === "smith/event") {
        try {
          if (onEvent) void Promise.resolve(onEvent(message.event, message.standard)).catch(() => {})
        } catch { /* An observer cannot interrupt command delivery. */ }
      } else if (message?.type === "smith/reply") {
        const settle = this.pending.get(message.id)
        this.pending.delete(message.id)
        settle?.(message.result)
      }
    }, () => this.close())
  }

  run(input: AgentInput) {
    const parsed = agentInputSchema.safeParse(input)
    if (!parsed.success) return Promise.resolve(failure("无效的用户输入"))
    return this.request({ action: "run", input: parsed.data })
  }
  resumeTask(taskId: string) { return this.request({ action: "resumeTask", taskId }) }
  resume(callId: string, answers: Answer[]) { return this.request({ action: "resume", callId, answers }) }
  approve(approvalId: string) { return this.request({ action: "approve", approvalId }) }
  deny(approvalId: string) { return this.request({ action: "deny", approvalId }) }
  stop() { return this.request({ action: "stop" }) }

  private request(command: { action: "stop" }): Promise<Result<void>>
  private request(command: Exclude<Command, { action: "stop" }>): Promise<Result<Outcome>>
  private request(command: Command): Promise<Result<Outcome | void>> {
    if (this.closed) return Promise.resolve(failure("Worker 连接已关闭"))
    const requestId = crypto.randomUUID()
    const parse = command.action === "stop" ? parseStopped : parseOutcome
    return new Promise(resolve => {
      this.pending.set(requestId, raw => resolve(parse(raw, "Worker." + command.action)))
      try { this.port.postMessage({ type: "smith/command", id: requestId, command }) }
      catch (error) { this.pending.delete(requestId); resolve(failure(describe(error))) }
    })
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.detach()
    try { this.port.postMessage({ type: "smith/close" }) } catch { /* The worker has already closed. */ }
    for (const settle of this.pending.values()) settle(failure("Worker 连接已关闭"))
    this.pending.clear()
  }
}
