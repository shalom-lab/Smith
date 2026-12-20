import test from "node:test"
import assert from "node:assert/strict"
import { z } from "zod"
import { defineTool, failure, success, type AgentStandardEvent, type JsonValue, type ModelRequest, type Reply,
  type Result, type ToolGrantRules } from "../src/index.js"
import { Orchestrator, type AgentReport, type AgentRole, type Delegation } from "../src/host/orchestration/orchestrator.js"
import { Smith } from "../src/smith.js"
import { testBinding } from "./fixtures/binding.js"
import { call, gate, must, say } from "./fixtures/runtime.js"

type Generate = (request: ModelRequest, signal: AbortSignal) => Promise<Reply | Result<Reply>>
const binding = (generate: Generate) => testBinding({
  async generate(request, signal) { const reply = await generate(request, signal); return "ok" in reply ? reply : success(reply) }
})
const grants: ToolGrantRules = { tools: { read: "resident", network: "resident", remove: "resident" } }
const role = (systemPrompt: string, generate: Generate, extra: Partial<AgentRole> = {}): AgentRole =>
  ({ systemPrompt, currentModel: () => binding(generate), maxSteps: 4, grants, allowNetwork: true, allowDelete: true, ...extra })
const names = (request: ModelRequest) => request.tools.map(tool => tool.name)
const ask = { responder: "reviewer", context: "公开给评审的约束", questions: [{ kind: "text", id: "opinion", prompt: "成立吗？" }] }

function setup(roles: Map<string, AgentRole>, options: { concurrency?: number; maxQueued?: number } = {}) {
  let root: Generate = async () => say("父任务完成")
  const smith = new Smith({ currentModel: () => binding((request, signal) => root(request, signal)) })
  let reads = 0
  must(smith.registry.registerGroup({ tools: [
    defineTool({ name: "read", description: "读取", readOnly: true, inputSchema: z.object({}),
      execute: async () => { reads++; return success("仅子会话持有的读取结果") } }),
    defineTool({ name: "network", description: "联网", readOnly: true, capabilities: ["network"], inputSchema: z.object({}), execute: async () => success(1) }),
    defineTool({ name: "remove", description: "删除", idempotent: true, capabilities: ["delete"], inputSchema: z.object({}), execute: async () => success(1) })
  ] }))
  const events: AgentStandardEvent[] = []
  smith.events.subscribeStandard(event => { events.push(event) })
  const orchestrator = new Orchestrator(smith, { roles, concurrency: options.concurrency ?? 2, maxQueued: options.maxQueued })
  const access = must(smith.registry.access(grants, { allowNetwork: false, allowDelete: false }))
  const open = (sessionId: string, delegation: Delegation = orchestrator.delegation([...roles.keys()])) =>
    smith.open({ sessionId, systemPrompt: "根", traceId: "root-trace", tools: access, delegation })
  /** 根会话只有一次工具调用；返回它的结果，并确认子会话的原始数据没有进入根会话。 */
  async function toolResult(sessionId: string): Promise<Result<unknown>> {
    const read = must(await smith.sessions.read(sessionId))!
    assert.equal(read.snapshot.task, null, "父任务未结束")
    const messages = read.snapshot.conversation.messages
    const tools = messages.filter(message => message.role === "tool")
    assert.equal(tools.length, 1)
    assert.ok(!JSON.stringify(messages).includes("仅子会话持有的读取结果"), "子会话数据泄露到根会话")
    return tools[0].role === "tool" ? tools[0].result : failure("unreachable")
  }
  return { smith, events, orchestrator, access, open, toolResult, reads: () => reads,
    root(generate: Generate) { root = generate } }
}

const delegateOnce = (args: JsonValue): Generate => async ({ messages }) =>
  messages.at(-1)?.role === "tool" ? say("父任务完成") : call("spawn_agent", args)

test("单项委派：子任务的工具不超过父任务与角色的交集，模型参数传到本次调用，链路可追溯", async () => {
  const reviewer = role("评审", async (request) => {
    assert.ok(!names(request).some(name => ["spawn_agent", "ask_user", "network", "remove"].includes(name)), "叶实例工具超出授权")
    assert.equal(request.messages[0].role === "system" && request.messages[0].content, "评审")
    assert.equal(request.model?.temperature, 0.2)
    const last = request.messages.at(-1)
    if (last?.role === "user") return { role: "assistant", content: "",
      calls: ["read", "network", "remove"].map(name => ({ id: "leaf-" + name, name, args: {} })) }
    const results = request.messages.filter(message => message.role === "tool")
    assert.ok(results[0].role === "tool" && results[0].result.ok && results.slice(1).every(m => m.role === "tool" && !m.result.ok),
      "伪造的调用突破了叶实例限制")
    return say("评审完成")
  })
  const env = setup(new Map([["reviewer", reviewer]]))
  env.root(delegateOnce({ role: "reviewer", task: "检查", tools: ["read", "network", "remove"], temperature: 0.2 }))
  const outcome = must(await env.open("root").send("单项"))
  assert.equal(outcome.status, "done")
  assert.equal(env.reads(), 1)
  const report = must(await env.toolResult("root")) as AgentReport
  assert.equal(report.text, "评审完成")
  assert.ok(report.sessionId.startsWith("agent-"))
  assert.ok(env.events.some(event => event.phase === "done" && event.sessionId === report.sessionId &&
    event.agentId === "reviewer" && event.traceId === "root-trace" && event.subTraceId === report.subTraceId), "子事件没有链路关联")
})

test("批量委派按并发上限执行，结果保持请求顺序，各用独立子会话", async () => {
  let active = 0, peak = 0
  const release = gate()
  const worker = role("工人", async ({ messages }) => {
    active++
    peak = Math.max(peak, active)
    if (active === 2) setTimeout(release.open, 5)
    try { await release.opened; return say("完成" + (messages.find(m => m.role === "user")?.content ?? "")) } finally { active-- }
  })
  const env = setup(new Map([["worker", worker]]))
  env.root(delegateOnce({ tasks: ["A", "B", "C", "D"].map(task => ({ role: "worker", task })) }))
  must(await env.open("root").send("批量"))
  const batch = must(await env.toolResult("root")) as Result<AgentReport>[]
  assert.equal(peak, 2)
  assert.deepEqual(batch.map(item => item.ok && item.data.text), ["完成A", "完成B", "完成C", "完成D"])
  assert.equal(new Set(batch.map(item => item.ok && item.data.sessionId)).size, 4)
})

test("ask_user 可以转给角色回答；角色只看到显式给出的上下文", async () => {
  const reviewer = role("评审", async ({ messages }) => {
    const task = messages.find(m => m.role === "user")?.content ?? ""
    assert.ok(task.includes(ask.context) && !task.includes("问角色"), "角色读到了父会话的输入")
    return say(JSON.stringify([{ questionId: "opinion", text: "成立" }]))
  })
  const env = setup(new Map([["reviewer", reviewer]]))
  env.root(async ({ messages }) => messages.at(-1)?.role === "tool" ? say("父任务完成") : call("ask_user", ask as unknown as JsonValue))
  assert.equal(must(await env.open("root").send("问角色")).status, "done")
  assert.ok(JSON.stringify(must(await env.toolResult("root"))).includes("成立"))
})

test("讨论按顺序发言，每位只看到此前公开的回复；已取消的讨论不发起调用", async () => {
  const spoken: string[] = []
  const speaker = (id: string) => role(id, async ({ messages }) => {
    const prompt = messages.find(m => m.role === "user")?.content ?? ""
    assert.equal(prompt.includes("首位意见"), id === "乙")
    spoken.push(id)
    return say(id === "甲" ? "首位意见" : "复核意见")
  })
  const env = setup(new Map([["甲", speaker("甲")], ["乙", speaker("乙")]]))
  const transcript = must(await env.orchestrator.discuss("主题", ["甲", "乙"], env.access, new AbortController().signal))
  assert.deepEqual(transcript.map(report => report.text), ["首位意见", "复核意见"])
  assert.equal((await env.orchestrator.discuss("主题", ["甲"], env.access, AbortSignal.abort())).ok, false)
  assert.deepEqual(spoken, ["甲", "乙"])
})

test("停止父任务会中止运行中的子任务，排队的子任务不再启动，子会话不留未结束的任务", async () => {
  let calls = 0
  const started = gate()
  const slow = role("阻塞", async (_, signal) => {
    calls++
    started.open()
    await new Promise<void>(resolve => signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true }))
    return failure("已取消", 499)
  })
  const env = setup(new Map([["slow", slow]]), { concurrency: 2 })
  env.root(delegateOnce({ tasks: ["1", "2", "3"].map(task => ({ role: "slow", task })) }))
  const root = env.open("root")
  const pending = root.send("取消")
  await started.opened
  must(await root.command({ kind: "stop" }))
  assert.equal(must(await pending).status, "stopped")
  assert.ok(calls > 0 && calls < 3, "取消后仍运行了全部排队任务")
  const children = [...new Set(env.events.filter(event => event.phase === "model_start" && event.agentId === "slow").map(e => e.sessionId!))]
  assert.equal(children.length, calls)
  for (const id of children) assert.equal(must(await env.smith.sessions.read(id))?.snapshot.task, null, "子会话仍有未结束的任务")
})

test("子任务挂起而宿主未处理时，子任务被停止，委派以失败返回", async () => {
  const waiter = role("等待", async () => call("ask_user", { questions: [{ id: "q", kind: "text", prompt: "继续？" }] }), { allowAskUser: true })
  const env = setup(new Map([["wait", waiter]]))
  const reply = await env.orchestrator.discuss("等待宿主", ["wait"], env.access, new AbortController().signal)
  assert.ok(!reply.ok && reply.msg.includes("question"))
  const child = env.events.find(event => event.agentId === "wait" && event.phase === "suspended")!
  assert.equal(must(await env.smith.sessions.read(child.sessionId!))?.snapshot.task, null)
})

test("等待队列已满时拒绝新的委派", async () => {
  const hold = gate()
  const busy = role("占用", async () => { await hold.opened; return say("结束") })
  const env = setup(new Map([["busy", busy]]), { concurrency: 1, maxQueued: 0 })
  const signal = new AbortController().signal
  const first = env.orchestrator.discuss("占用", ["busy"], env.access, signal)
  const excess = await env.orchestrator.discuss("超额", ["busy"], env.access, signal)
  assert.equal(!excess.ok && excess.code, 429)
  hold.open()
  assert.equal(must(await first)[0].text, "结束")
})

test("宿主的委派器：失败与异常作为工具失败回填，范围外的角色不会送达，没有角色时不提供 spawn_agent", async () => {
  const env = setup(new Map())
  let routed = 0
  const report: AgentReport = { agentId: "reviewer", sessionId: "x", subTraceId: "x", text: "ok" }
  const custom: Delegation = { roles: ["reviewer"], async spawn({ task }) {
    routed++
    if (task === "B") return failure("业务拒绝", 42)
    if (task === "C") throw new Error("子任务执行失败")
    return success(report)
  } }
  env.root(delegateOnce({ tasks: ["A", "B", "C"].map(task => ({ role: "reviewer", task })) }))
  must(await env.open("batch", custom).send("批量"))
  const batch = must(await env.toolResult("batch")) as Result<AgentReport>[]
  assert.deepEqual(batch.map(item => item.ok ? item.data.text : item.code), ["ok", 42, 1])

  routed = 0
  env.root(delegateOnce({ role: "other", task: "越权" }))
  must(await env.open("outside", custom).send("越权"))
  assert.equal((await env.toolResult("outside")).code, 403)
  assert.equal(routed, 0)

  let offered: string[] = []
  env.root(async request => { offered = names(request); return say("无委派") })
  must(await env.open("none", { ...custom, roles: [] }).send("看看工具"))
  assert.ok(!offered.includes("spawn_agent"))
})

test("父调用中断后按子会话核实：子任务已有最终回复时直接取回，不再重复执行", async () => {
  let runs = 0
  const reviewer = role("评审", async () => { runs++; return say("评审完成") })
  const env = setup(new Map([["reviewer", reviewer]]))
  const delegation = env.orchestrator.delegation(["reviewer"])
  const request = { role: "reviewer", task: "检查" }
  const context = { origin: { agentId: "main", traceId: "t" }, signal: new AbortController().signal, access: env.access,
    childSessionId: "agent-op-1" }
  assert.deepEqual(must(await delegation.outcome!(request, "agent-op-1", context.signal)), { status: "not_completed" })
  assert.equal(must(await delegation.spawn!(request, context)).text, "评审完成")
  const checked = must(await delegation.outcome!(request, "agent-op-1", context.signal))
  assert.ok(checked.status === "completed" && checked.result.ok)
  assert.equal(must(await delegation.spawn!(request, context)).text, "评审完成")
  assert.equal(runs, 1, "重试同一调用不应再次执行子任务")
})
