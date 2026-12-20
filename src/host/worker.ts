import { agentInputSchema, type AgentInput } from "../interfaces/model.js"
import { z } from "zod"
import type { EventBus } from "../kernel/events.js"
import { describe, failure } from "../kernel/result.js"
import { createResultParser, resultSchema } from "../kernel/result-schema.js"
import type { AgentRuntime } from "../kernel/runtime/agent.js"
import type { WorkerPort } from "../interfaces/host.js"
import type { AgentEvent, AgentStandardEvent } from "../interfaces/events.js"
import type { Result } from "../interfaces/result.js"
import { modelRouteSchema, taskCommandSchema, taskOutcomeSchema, taskStateSchema, type ModelRoute, type TaskCommand } from "../interfaces/task.js"

export type { WorkerPort } from "../interfaces/host.js"

const request = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("send"), text: agentInputSchema, route: modelRouteSchema.optional() }),
  z.strictObject({ action: z.literal("command"), command: taskCommandSchema }),
  z.strictObject({ action: z.literal("state") }),
  z.strictObject({ action: z.literal("checkOperation"), operationId: z.string().min(1) })
])
type Request = z.infer<typeof request>
const operationOutcomeSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("completed"), result: resultSchema(z.unknown()) }),
  z.strictObject({ status: z.literal("not_completed") }),
  z.strictObject({ status: z.literal("unknown") })
])
const parsers = {
  send: createResultParser(taskOutcomeSchema), command: createResultParser(taskOutcomeSchema),
  state: createResultParser(taskStateSchema), checkOperation: createResultParser(operationOutcomeSchema)
}
type Response = { type: "smith/reply"; id: string; result: Result<unknown> }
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
  function execute(input: Request): Promise<Result<unknown>> {
    switch (input.action) {
      case "send": return runtime.send(input.text, input.route)
      case "command": return runtime.command(input.command)
      case "state": return runtime.state()
      case "checkOperation": return runtime.checkOperation(input.operationId)
    }
  }
  const detach = listen(port, async event => {
    const message = (event as MessageEvent).data
    if (message?.type === "smith/close") { await close(); return }
    if (message?.type !== "smith/command" || typeof message.id !== "string") return
    try {
      const parsed = request.safeParse(message.command)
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
    runtime.dispose()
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

  send(text: AgentInput, route?: ModelRoute) {
    const input = agentInputSchema.safeParse(text)
    return input.success ? this.request("send", { action: "send", text: input.data, ...(route && { route }) })
      : Promise.resolve(failure("消息不能为空", 400))
  }
  command(command: TaskCommand) { return this.request("command", { action: "command", command }) }
  state() { return this.request("state", { action: "state" }) }
  checkOperation(operationId: string) { return this.request("checkOperation", { action: "checkOperation", operationId }) }

  private request<K extends Request["action"]>(action: K, command: Extract<Request, { action: K }>): Promise<ReturnType<typeof parsers[K]>> {
    if (this.closed) return Promise.resolve(failure("Worker 连接已关闭") as ReturnType<typeof parsers[K]>)
    const id = crypto.randomUUID()
    return new Promise(resolve => {
      this.pending.set(id, raw => resolve(parsers[action](raw, "Worker." + action) as ReturnType<typeof parsers[K]>))
      try { this.port.postMessage({ type: "smith/command", id, command }) }
      catch (error) { this.pending.delete(id); resolve(failure(describe(error)) as ReturnType<typeof parsers[K]>) }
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
