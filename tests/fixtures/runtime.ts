import {
  AgentRuntime, EventBus, MemorySessions, ToolRegistry, failure, success, type DispatchResult, type TaskScope,
  type AgentEvent, type JsonValue, type LLMAdapter, type ModelRequest, type Reply, type Result, type RuntimeOptions,
  type SessionStore, type ToolDefinition, type ToolGrantRules
} from "../../src/index.js"
import { testBinding } from "./binding.js"

export type Step = (request: ModelRequest, signal: AbortSignal, onText?: (text: string) => void) =>
  Reply | Result<Reply> | Promise<Reply | Result<Reply>>

export const say = (content: string): Reply => ({ role: "assistant", content })
export const call = (name: string, args: JsonValue = {}, id = name + "-" + crypto.randomUUID().slice(0, 8)): Reply =>
  ({ role: "assistant", content: "", calls: [{ id, name, args }] })
export const calls = (...items: [string, JsonValue][]): Reply =>
  ({ role: "assistant", content: "", calls: items.map(([name, args], index) => ({ id: name + "-" + index, name, args })) })

/** 按顺序回放的模型。每次请求取下一步；用完后报错，测试据此发现多余的请求。 */
export class ScriptedModel implements LLMAdapter {
  readonly requests: ModelRequest[] = []
  constructor(private readonly steps: Step[] = []) {}
  push(...steps: Step[]) { this.steps.push(...steps) }
  async generate(request: ModelRequest, signal: AbortSignal, onText?: (text: string) => void): Promise<Result<Reply>> {
    this.requests.push(structuredClone(request))
    const step = this.steps.shift()
    if (!step) throw new Error("模型脚本已用完")
    const reply = await step(request, signal, onText)
    return "ok" in reply ? reply : success(reply)
  }
}

export interface Harness {
  registry: ToolRegistry
  sessions: SessionStore
  events: EventBus
  seen: AgentEvent[]
  model: ScriptedModel
  open(overrides?: Partial<RuntimeOptions>): AgentRuntime
}

/** 一套可共享会话存储的运行时装配。open 每次创建新的运行时，相当于另一个进程打开同一会话。 */
export function harness(options: {
  tools?: ToolDefinition[]
  grants?: ToolGrantRules
  steps?: Step[]
  sessions?: SessionStore
  maxSteps?: number
} = {}): Harness {
  const events = new EventBus()
  const seen: AgentEvent[] = []
  events.subscribe(event => { seen.push(event) })
  const registry = new ToolRegistry(events)
  if (options.tools?.length) {
    const added = registry.registerGroup({ tools: options.tools })
    if (!added.ok) throw new Error(added.msg)
  }
  const sessions = options.sessions ?? new MemorySessions(events)
  const model = new ScriptedModel(options.steps)
  const binding = testBinding(model)
  return {
    registry, sessions, events, seen, model,
    open(overrides = {}) {
      const access = registry.access(options.grants ?? { tools: Object.fromEntries((options.tools ?? []).map(tool => [tool.name, "resident"])) })
      if (!access.ok) throw new Error(access.msg)
      return new AgentRuntime({
        sessionId: "s1", systemPrompt: "测试助手", sessions, events, catalog: registry, tools: access.data,
        maxSteps: options.maxSteps ?? 8, currentModel: () => binding, ...overrides
      } as RuntimeOptions)
    }
  }
}

export function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error("期望成功，实际失败：" + result.code + " " + result.msg)
  return result.data
}

/** 可以从外部放行的门，用来把工具或模型停在某个时刻。 */
export function gate() {
  let open!: () => void
  const opened = new Promise<void>(resolve => { open = resolve })
  return { open, opened }
}

export const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms))

/** dispatch 模拟同一次调用的预览和恢复。call 每次生成新的操作 ID，遇到审批时自动确认。 */
export function toolbox(defs: readonly ToolDefinition[], rules?: ToolGrantRules, registry = new ToolRegistry()) {
  if (defs.length) must(registry.registerGroup({ tools: defs }))
  const access = must(registry.access(rules ?? { tools: Object.fromEntries(defs.map(def => [def.name, "resident"])) }))
  const dispatcher = must(registry.dispatcher(access))
  const dispatch = (name: string, args: unknown, options: { task?: Partial<TaskScope>; operationId?: string; signal?: AbortSignal; approvedToken?: string } = {}) =>
    dispatcher.dispatch({ id: "call", name, args: args as JsonValue }, {
      signal: options.signal ?? new AbortController().signal, operationId: options.operationId ?? "fixture-operation",
      task: { sessionId: "s1", taskId: "t1", ...options.task }, expanded: [], approvalRules: [], progress() {}, expand() {},
      ...(options.approvedToken !== undefined && { approvedToken: options.approvedToken })
    })
  async function call(name: string, args: unknown, options: Parameters<typeof dispatch>[2] = {}): Promise<Result<unknown>> {
    options = { operationId: crypto.randomUUID(), ...options }
    let result: DispatchResult = await dispatch(name, args, options)
    if (result.kind === "approval") result = await dispatch(name, args, { ...options, approvedToken: result.preview.token })
    return result.kind === "done" ? result.result : failure("工具挂起：" + result.kind)
  }
  return { registry, dispatcher, access, dispatch, call }
}
