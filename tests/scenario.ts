import { z } from "zod"
import { AgentRuntime, BrowserSessions, EventBus, MemoryOwnership, MemoryStorage, StoredSessions, ToolRegistry, success,
  type AgentEvent, type AgentStandardEvent, type LLMAdapter, type RuntimeOptions } from "../src/index.js"
import { currentTestModel } from "./fixtures/binding.js"

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}
const db = new Map<string, string>()
const owner = new MemoryOwnership()
const storage = { getItem: (k: string) => db.get(k) ?? null, setItem: (k: string, v: string) => { db.set(k, v) } }
const bus = new EventBus()
const standard: AgentStandardEvent[] = []
bus.subscribeStandard(event => standard.push(event))
const observed: AgentEvent[] = []
const unsubscribe = bus.subscribe(event => observed.push(event))
const registry = new ToolRegistry(bus)
check(registry.register("tariff", "电价", z.object({ city: z.string() }),
  async ({ city }, _signal, progress) => {
    progress("查询中")
    return success(city + " 0.5")
  }).ok, "注册失败")
const tools = registry.scope(new Map([["tariff", "discoverable"]]))
let step = 0
const model: LLMAdapter = {
  async generate({ messages, tools: visible }, _signal, onTextDelta) {
    const reply = (name: string, args: unknown) =>
      success({ role: "assistant" as const, content: "", calls: [{ id: String(step), name, args }] })
    switch (++step) {
      case 1:
        check(!visible.some(t => t.name === "tariff"), "长尾工具提前暴露")
        return reply("search_tools", { query: "电价" })
      case 2:
        check(JSON.stringify(messages.at(-1)).includes("tariff"), "缺少检索结果")
        return reply("expand_tool", { name: "tariff" })
      case 3:
        return reply("ask_user", { questions: [{ id: "city", kind: "text", prompt: "城市？" }] })
      case 4:
        check(visible.some(t => t.name === "tariff") && JSON.stringify(messages.at(-1)).includes("上海"), "恢复丢失上下文")
        return reply("tariff", { city: "上海" })
      case 5:
        check(JSON.stringify(messages.at(-1)).includes("0.5"), "缺少工具结果")
    }
    onTextDelta?.("完成")
    return success({ role: "assistant", content: "完成" })
  }
}
const options: RuntimeOptions = {
  ...currentTestModel(model, { budget: { window: 50000, reserve: 100, count: r => JSON.stringify(r).length } }),
  tools, sessions: new BrowserSessions(storage, bus, owner), events: bus, sessionId: "one",
  systemPrompt: "电价助手", maxModelRequests: 8
}
const first = await new AgentRuntime(options).run("查电价")
check(first.ok && first.data.status === "waiting_user_reply", "应等待回答")
const restored = new AgentRuntime({ ...options, sessions: new BrowserSessions(storage, bus, owner) })
const wrong = await restored.resume("wrong", [])
check(!wrong.ok, "错误 ID 不应恢复")
const done = await restored.resume(first.data.pending.callId, [{ questionId: "city", text: "上海" }])
check(done.ok && done.data.status === "done", "恢复失败")
check((await restored.run("再说一次")).ok, "追问失败")
check(observed[0]?.type === "tool_registered", "未收到注册表事件")
for (const type of ["model_start", "model_delta", "model_end", "session_saved", "waiting_user_reply",
  "tool_progress", "tool_result", "done"]) {
  check(observed.some(e => e.type === type && "sessionId" in e && e.sessionId === "one"), "缺少会话事件 " + type)
}
const waiting = observed.findIndex(e => e.type === "waiting_user_reply")
check(observed[waiting - 1]?.type === "session_saved", "问题必须在持久化后发布")
unsubscribe()
const before = observed.length
const paused = standard.find(event => event.phase === "waiting_user_reply")
const finished = standard.filter(event => event.phase === "done")
check(paused && finished.length === 2 && paused.traceId === finished[0].traceId, "恢复时需要沿用原链路")
check(finished[1].traceId !== paused.traceId && finished[0].type === "message", "新输入应独立追踪")
check(standard.every(event => event.timestamp > 0 && event.agentId && event.traceId), "缺少标准事件标识")

let executed = false
const guarded = new ToolRegistry()
guarded.register("checked", "受业务规则约束", z.object({}), async () => {
  executed = true
  return success(null)
}, async () => success(false))
const rejected = await guarded.scope(new Map([["checked", "resident"]]))
  .execute("checked", {}, [], new AbortController().signal)
check(!rejected.ok && !executed, "PreHook 拒绝后不能执行 handler")

let entered!: () => void
const generating = new Promise<void>(resolve => { entered = resolve })
let canceled = false
const cancelable: LLMAdapter = { async generate(_, signal) {
  if (!canceled) {
    entered()
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
    canceled = true
  }
  return success({ role: "assistant", content: "完成" })
} }
const runtime = new AgentRuntime({ ...options, sessions: new StoredSessions(new MemoryStorage(), bus),
  sessionId: "two", ...currentTestModel(cancelable, {
    budget: { window: 50000, reserve: 100, count: r => JSON.stringify(r).length }
  }) })
const running = runtime.run("长任务")
await generating
runtime.stop()
check(!(await running).ok && (await runtime.run("新请求")).ok, "停止污染下一次执行")
check(before === observed.length, "取消订阅后仍收到事件")
console.log("通过：工具发现、展开、问答恢复、历史追问、停止后继续。")
