import { z } from "zod"
import { failure, success } from "../src/kernel/result.js"
import type { AgentStandardEvent } from "../src/kernel/events.js"
import type { LLMAdapter, ModelBinding, Reply } from "../src/kernel/model/adapter.js"
import { Orchestrator, type AgentRole } from "../src/host/orchestration/orchestrator.js"
import type { AgentReport, Delegation } from "../src/interfaces/orchestration.js"
import { Smith } from "../src/smith.js"
import type { Grant } from "../src/kernel/tools/registry.js"

function check(value: unknown, reason: string): asserts value { if (!value) throw new Error(reason) }
function binding(generate: LLMAdapter["generate"]): ModelBinding {
  return { model: { modelName: "test", providerId: "fixture" }, supportsTools: true, adapter: { generate },
    budget: { window: 100_000, reserve: 100, count: data => JSON.stringify(data).length } }
}
const done = (content: string) => success<Reply>({ role: "assistant", content })
const call = (name: string, args: unknown) => success<Reply>({ role: "assistant", content: "", calls: [{ name, args, id: "root-call" }] })
const grants = new Map<string, Grant>([["read", "resident"], ["network", "resident"], ["delete", "resident"]])
const ask = { responder: "reviewer", context: "已公开给评审的类型约束", questions: [{ kind: "text", id: "opinion", prompt: "成立吗？" }] }
const rootModel = binding(async ({ messages, tools }) => {
  const last = messages.at(-1)
  if (last?.role === "tool") return done("父任务完成")
  check(last?.role === "user" && tools.some(t => t.name === "spawn_agent"), "主实例缺少委派入口")
  switch (last.content) {
    case "单项": return call("spawn_agent", { role: "reviewer", task: "检查", tools: ["read", "network", "delete"], temperature: 0.2 })
    case "问角色": return call("ask_user", ask)
    case "批量": return call("spawn_agent", { tasks: ["A", "B", "C", "D"].map(task => ({ role: "reviewer", task })) })
    case "取消": return call("spawn_agent", { tasks: ["1", "2", "3"].map(task => ({ role: "slow", task })) })
    default: throw new Error("意外的父任务")
  }
})
const smith = new Smith({ currentModel: () => rootModel })
let reads = 0
let forbiddenWrites = 0
smith.registry.register("read", "读取", z.object({}), async () => { reads++; return success("仅子会话持有的读取结果") })
for (const capability of ["network", "delete"] as const) {
  smith.registry.register(capability, capability, z.object({}), async () => { forbiddenWrites++; return success(1) }, undefined, [capability])
}
const events: AgentStandardEvent[] = []
smith.events.subscribeStandard(event => events.push(event))
let active = 0, peak = 0
let release!: () => void
const batchGate = new Promise<void>(r => { release = r })
const childModel = binding(async ({ messages, tools, model }) => {
  check(!tools.some(t => ["spawn_agent", "ask_user", "network", "delete"].includes(t.name)), "叶实例工具超出授权")
  const user = messages.find(m => m.role === "user")
  const task = user?.role === "user" ? user.content : undefined
  check(messages[0].role === "system" && messages[0].content === "评审" && task, "子实例上下文错误")
  const last = messages.at(-1)
  if (task === "检查") {
    if (last?.role === "user") {
      check(model?.temperature === 0.2, "本次调用的模型参数未传递")
      return success({ role: "assistant", content: "", calls: ["read", "network", "delete", "ask_user", "spawn_agent"].map(name =>
        ({ id: "leaf-" + name, name, args: name === "ask_user" ? ask : name === "spawn_agent" ? { task: "递归", role: "reviewer" } : {} })) })
    }
    const results = messages.filter(m => m.role === "tool")
    check(results.length === 5 && results[0].result.ok && results.slice(1).every(m => !m.result.ok), "伪造调用突破叶实例限制")
    return done("评审完成")
  }
  if (task.includes("questionId")) {
    check(task.includes(ask.context) && !task.includes("问角色"), "角色缺少显式摘要或读到了父会话输入")
    return done(JSON.stringify([{ questionId: "opinion", text: "成立" }]))
  }
  active++
  peak = Math.max(peak, active)
  if (active === 2) setTimeout(release, 5)
  try { await batchGate; return done("完成" + task) } finally { active-- }
})
let started!: () => void
const slowStarted = new Promise<void>(r => { started = r })
let slowCalls = 0
const slowModel = binding(async (_, signal) => {
  slowCalls++
  started()
  if (!signal.aborted) await new Promise<void>(r => signal.addEventListener("abort", () => r(), { once: true }))
  return failure("角色调用已取消")
})
const profile = (systemPrompt: string, model: ModelBinding): AgentRole => ({
  systemPrompt, currentModel: () => model, maxModelRequests: 4, grants, allowNetwork: true, allowDelete: true
})
const speakers: string[] = []
const speaker = (id: string) => binding(async ({ messages }) => {
  const user = messages.find(m => m.role === "user")
  check(user?.role === "user" && user.content.startsWith("主题"), "发言缺少主题")
  const prompt = user.content
  check(id === "甲" ? !prompt.includes("首位意见") : prompt.includes("首位意见"), "可见讨论历史与发言顺序不符")
  speakers.push(id)
  return done(id === "甲" ? "首位意见" : "复核意见")
})
const roles = new Map([["reviewer", profile("评审", childModel)], ["slow", profile("阻塞", slowModel)],
  ["甲", profile("甲", speaker("甲"))], ["乙", profile("乙", speaker("乙"))]])
const orchestrator = new Orchestrator(smith, { roles, concurrency: 2 })
function open(id: string) {
  return smith.open({ sessionId: id, systemPrompt: "根", traceId: "root-trace", allowNetwork: false, allowDelete: false,
    grants, delegation: orchestrator.delegation(grants, ["reviewer", "slow"]) })
}
async function toolData(id: string) {
  const state = await smith.sessions.load(id)
  check(state.ok && state.data && !state.data.active, "父任务未正确结束")
  const calls = state.data.history.filter(m => m.role === "tool")
  check(calls.length === 1 && calls[0].result.ok, "根会话未获得单个工具结果")
  check(!JSON.stringify(state.data.history).includes("仅子会话持有的读取结果"), "原始子会话数据泄露到根会话")
  return calls[0].result.data
}
check((await open("root-one").send("单项")).ok && reads === 1 && forbiddenWrites === 0, "单项委派失败")
const first = await toolData("root-one") as AgentReport
check(first.text === "评审完成" && first.sessionId !== "root-one", "根工具结果缺少子任务信息")
const childHistory = await smith.sessions.load(first.sessionId)
check(childHistory.ok && childHistory.data?.origin?.traceId === "root-trace" && childHistory.data.origin.subTraceId === first.subTraceId,
  "子会话未继承主 trace 或未独立生成 subTraceId")
check(events.some(e => e.phase === "done" && e.sessionId === first.sessionId && e.agentId === "reviewer" &&
  e.subTraceId === first.subTraceId && e.traceId === "root-trace"), "子事件没有链路关联")
check((await open("root-batch").send("批量")).ok, "批量委派失败")
const batch = await toolData("root-batch") as { ok: boolean; data: AgentReport }[]
check(peak === 2 && batch.every(r => r.ok) && batch.map(r => r.data.text).join() === "完成A,完成B,完成C,完成D" &&
  new Set(batch.map(r => r.data.sessionId)).size === 4 && new Set(batch.map(r => r.data.subTraceId)).size === 4,
  "批量结果错序、会话混用或并发上限失效")
const answered = await open("root-ask").send("问角色")
check(answered.ok && answered.data.status === "done" && JSON.stringify(await toolData("root-ask")).includes("成立"), "角色回答未回填")
const transcript = await orchestrator.discuss("主题", ["甲", "乙"], grants, new AbortController().signal, "discussion-trace")
check(transcript.ok && speakers.join() === "甲,乙" && transcript.data.map(r => r.text).join() === "首位意见,复核意见",
  "讨论发言未依次记录")

const cancelRoot = open("root-cancel")
const pending = cancelRoot.send("取消")
await slowStarted
await cancelRoot.stop()
check(!(await pending).ok && slowCalls < 3, "取消时仍运行全部排队任务")
const activeChildren = events.filter(e => e.phase === "model_start" && e.agentId === "slow")
check(slowCalls > 0 && activeChildren.length === slowCalls, "缺少运行中子角色的可观察事件")
for (const child of activeChildren) {
  const stopped = await smith.sessions.load(child.sessionId!)
  check(stopped.ok && stopped.data?.active === false, "取消的子会话仍被标记为活动")
}
const canceledDiscussion = await orchestrator.discuss("主题", ["甲"], grants, AbortSignal.abort())
check(!canceledDiscussion.ok && speakers.length === 2, "取消的讨论仍发起角色调用")

let waiting!: () => void
const hostEntered = new Promise<void>(r => { waiting = r })
const waitModel = binding(async () => call("ask_user", { questions: [{ id: "q", kind: "text", prompt: "继续？" }] }))
const waitRoles = new Map([["wait", { ...profile("等待", waitModel), allowAskUser: true }]])
const orphan = new Orchestrator(smith, { concurrency: 1, roles: waitRoles,
  async handleWaiting() { waiting(); return new Promise(() => {}) } })
const stopWaiting = new AbortController()
const inDialog = orphan.discuss("等待宿主", ["wait"], grants, stopWaiting.signal)
await hostEntered
stopWaiting.abort()
check(!(await inDialog).ok, "宿主未答时未取消等待")
const bounded = new Orchestrator(smith, { roles, concurrency: 1, maxQueued: 0 })
const limitSignal = new AbortController()
const pendingLimit = bounded.discuss("占用", ["slow"], grants, limitSignal.signal)
const excess = await bounded.discuss("超额", ["slow"], grants, limitSignal.signal)
check(!excess.ok && excess.code === 429, "过多委派须按共享队列上限拒绝")
limitSignal.abort()
await pendingLimit
const suspendedChild = events.find(e => e.agentId === "wait" && e.phase === "waiting_user_reply")
check(suspendedChild?.sessionId, "没有待答子会话")
const closed = await smith.sessions.load(suspendedChild.sessionId)
check(closed.ok && closed.data?.active === false && closed.data.pending === null, "宿主离开后子会话仍在待答")

// Simulate a JavaScript host supplying callbacks which bypass TS checks.
const custom: Delegation = {
  roles: ["reviewer"],
  async spawn({ task }) {
    if (task === "A") return { ok: true, data: first } as never
    if (task === "B") return failure("业务拒绝", 42)
    if (task === "C") throw new Error("子任务执行失败")
    if (task === "D") return success(first)
    return success({ sessionId: "incomplete" }) as never
  },
  async answer() { return success([{ questionId: "opinion", text: 7 }]) as never }
}
async function customToolReply(prompt: string, delegation: Delegation = custom) {
  const sessionId = crypto.randomUUID()
  const result = await smith.open({ sessionId, systemPrompt: "根", delegation }).send(prompt)
  check(result.ok && result.data.status === "done", "宿主返回格式错误导致模型循环中断")
  const state = await smith.sessions.load(sessionId)
  const message = state.data?.history.find(row => row.role === "tool")
  check(message?.role === "tool", "未保存宿主回调的工具结果")
  return message.result
}
const invalidReport = await customToolReply("单项")
check(!invalidReport.ok && invalidReport.code !== 0, "残缺的子报告进入历史")
const invalidAnswer = await customToolReply("问角色")
check(!invalidAnswer.ok && invalidAnswer.code !== 0, "无效答案应作为工具失败回填")
const validAnswer = await customToolReply("问角色", { ...custom,
  async answer() { return success([{ questionId: "opinion", text: "接受", optionIds: undefined }]) } })
check(validAnswer.ok, "可选字段为 undefined 时应以省略字段的形式保存答案")
const partial = await customToolReply("批量")
check(partial.ok && Array.isArray(partial.data) && partial.data.length === 4 && !partial.data[0].ok &&
  partial.data[1].code === 42 && !partial.data[2].ok && partial.data[3].ok, "批量委派应分别保存每项工具结果")

let routed = 0
const otherRole: Delegation = { roles: ["other"],
  async spawn() { routed++; return success(first) },
  async answer() { routed++; return success([{ questionId: "opinion", text: "answer" }]) } }
check(!(await customToolReply("单项", otherRole)).ok && !(await customToolReply("问角色", otherRole)).ok && routed === 0,
  "第三方委派器只能收到当前实例允许的角色")
check(!smith.open({ sessionId: "no-roles", systemPrompt: "", delegation: { ...otherRole, roles: [] } }).listTools()
  .some(tool => tool.name === "spawn_agent"), "没有获准的角色时应隐藏委派工具")

let startBlock!: () => void, endBlock!: () => void
const startedBlock = new Promise<void>(resolve => { startBlock = resolve })
const unblock = new Promise<void>(resolve => { endBlock = resolve })
const queueRoles = new Map([["busy", profile("占用", binding(async () => {
  startBlock(); await unblock; return done("结束")
}))], ["removed", profile("旧配置", binding(async () => done("旧角色")))],
  ["updated", profile("旧配置", binding(async () => done("旧配置")))]])
queueRoles.set("revoked", queueRoles.get("updated")!)
const allowed = [...queueRoles.keys()]
const pool = new Orchestrator(smith, { roles: queueRoles, concurrency: 1 })
const delegated = pool.delegation(grants, allowed)
const send = (role: string) => delegated.spawn!({ role, task: "测试" }, { agentId: "parent", traceId: "queue" }, new AbortController().signal)
const occupied = send("busy")
await startedBlock
const removed = send("removed")
const updated = send("updated")
const revoked = send("revoked")
queueRoles.delete("removed")
allowed.splice(allowed.indexOf("revoked"), 1)
queueRoles.set("updated", profile("新配置", binding(async () => done("新配置"))))
queueRoles.set("another", queueRoles.get("updated")!)
allowed.push("another")
const extraRole = send("another")
endBlock()
check((await occupied).ok && !(await removed).ok && (await updated).data?.text === "新配置" &&
  !(await revoked).ok && !(await extraRole).ok && !delegated.roles.includes("revoked"),
  "排队期间撤下、更新或另行注册的角色应按本次授权和启动时的目录处理")
console.log("通过：单项与并发委派、权限掩码、会话与链路隔离、角色回答、顺序讨论及取消。")
