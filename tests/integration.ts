import { z } from "zod"
import {
  AgentRuntime, MemoryOwnership, MemoryStorage, StoredSessions, ToolRegistry, STALE_APPROVAL,
  failure, success, type Budget, type Grant, type LLMAdapter, type ModelBinding,
  type Outcome, type Reply, type Result
} from "../src/index.js"
import { currentTestModel } from "./fixtures/binding.js"

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}
function call(id: string, name: string, args: unknown): Result<Reply> {
  return success({ role: "assistant", content: "", calls: [{ id, name, args }] })
}
function done(text = "完成"): Result<Reply> {
  return success({ role: "assistant", content: text })
}
function approval(outcome: Result<Outcome>) {
  assert(outcome.ok && outcome.data.status === "waiting_approval", "应返回待审批调用")
  return outcome.data.pending
}
const budget: Budget = {
  window: 80_000, reserve: 500,
  count(request) { return JSON.stringify(request).length }
}

// Each runtime and its store are newly constructed, as after a page refresh.
function guardFixture(model: LLMAdapter) {
  const storage = new MemoryStorage()
  const ownership = new MemoryOwnership()
  const registry = new ToolRegistry()
  const state = { version: 1, writes: 0, raceAtCommit: false }
  const grants = new Map<string, Grant>([["write", { permission: "ask", visibility: "resident" }]])
  const registered = registry.registerGuarded("write", "修改指定文件", z.object({ file: z.string() }), {
    async prepare({ file }) {
      return success({ preview: file + "@" + state.version, preconditionToken: String(state.version) })
    },
    async executeApproved(_, expectedToken) {
      if (state.raceAtCommit) {
        state.version++
        state.raceAtCommit = false
      }
      if (expectedToken !== String(state.version)) return failure("文件已变更", STALE_APPROVAL)
      state.writes++
      state.version++
      return success("已写入")
    }
  })
  assert(registered.ok, "注册受控工具失败")
  const runtime = () => new AgentRuntime({
    sessionId: "edit", systemPrompt: "编辑器", maxModelRequests: 8, ...currentTestModel(model, { budget }),
    tools: registry.scope(grants), sessions: new StoredSessions(storage, undefined, ownership)
  })
  return { runtime, state, grants }
}
const writeOnce: LLMAdapter = { async generate({ messages }) {
  return messages.at(-1)?.role === "user" ? call("edit1", "write", { file: "a.md" }) : done()
} }

const edit = guardFixture(writeOnce)
const original = approval(await edit.runtime().run("更新文件"))
assert(original.preview === "a.md@1" && Number(edit.state.writes) === 0, "首次审批只生成预览")
edit.state.version = 2
const changed = approval(await edit.runtime().approvals.approve(original.approvalId))
assert(changed.approvalId !== original.approvalId && changed.preview === "a.md@2" &&
  Number(edit.state.writes) === 0, "刷新后目标变更必须换新授权")
assert(!(await edit.runtime().approvals.approve(original.approvalId)).ok, "旧授权必须失效")
edit.state.raceAtCommit = true
const raced = approval(await edit.runtime().approvals.approve(changed.approvalId))
assert(raced.approvalId !== changed.approvalId && raced.preview === "a.md@3" &&
  Number(edit.state.writes) === 0, "条件提交发现版本漂移时必须重新预览")
const contenders = await Promise.all([edit.runtime().approvals.approve(raced.approvalId), edit.runtime().approvals.approve(raced.approvalId)])
assert(contenders.filter(r => r.ok && r.data.status === "done").length === 1 && Number(edit.state.writes) === 1,
  "多个 Runtime 同时批准只允许一次条件提交")

const revoked = guardFixture(writeOnce)
const priorGrant = approval(await revoked.runtime().run("写文件"))
revoked.grants.set("write", { permission: "deny", visibility: "resident" })
const afterRevocation = await revoked.runtime().approvals.approve(priorGrant.approvalId)
assert(afterRevocation.ok && afterRevocation.data.status === "done" && revoked.state.writes === 0,
  "待办期间撤销权限，续接必须跳过操作")

let attempts = 0
const triesTwice: LLMAdapter = { async generate({ messages }) {
  attempts++
  if (attempts < 3) return call("write-" + attempts, "write", { file: "a.md" })
  const results = messages.filter(m => m.role === "tool")
  assert(results.length === 2 && results.every(m => !m.result.ok), "两次尝试均应有可见的失败结果")
  return done("保留原文件")
} }
const refused = guardFixture(triesTwice)
const refusedGrant = approval(await refused.runtime().run("检查这个文件"))
const refusal = await refused.runtime().approvals.deny(refusedGrant.approvalId)
assert(refusal.ok && refusal.data.status === "done" && refused.state.writes === 0, "拒绝后原样重试不应再次弹窗")

const memory = new MemoryStorage()
const registry = new ToolRegistry()
const questionModel: LLMAdapter = { async generate({ messages }) {
  const last = messages.at(-1)
  if (last?.role === "user" && last.content === "问我") {
    return call("ask1", "ask_user", { questions: [{ kind: "text", id: "city", prompt: "城市？" }] })
  }
  const canceled = messages.find(m => m.role === "tool" && m.callId === "ask1")
  assert(canceled?.role === "tool" && !canceled.result.ok, "停止待答执行后工具调用应闭合")
  return done()
} }
const askRuntime = () => new AgentRuntime({ ...currentTestModel(questionModel, { budget }), systemPrompt: "助手", sessionId: "ask",
  sessions: new StoredSessions(memory), tools: registry.scope(new Map()), maxModelRequests: 4 })
const asked = await askRuntime().run("问我")
assert(asked.ok && asked.data.status === "waiting_user_reply", "应保存待答问题")
assert((await askRuntime().stop()).ok, "重建后可以停止待答执行")
assert(!(await askRuntime().resume("ask1", [{ questionId: "city", text: "上海" }])).ok, "停止后的问题应失效")
assert((await askRuntime().run("开始下一项")).ok, "停止后同会话可发起新执行")

const plain: ModelBinding = {
  model: { providerId: "b", modelId: "text" }, capabilities: { tools: false, vision: false }, budget,
  adapter: { async generate(request) {
    assert(request.model?.modelId === "text" && request.tools.length === 0, "切换使用 B 的配置和能力")
    assert(request.messages.every(m => m.role !== "tool") && JSON.stringify(request.messages).includes("工具完成"),
      "纯文本模型应能继续阅读先前结果")
    return done()
  } }
}
let binding: ModelBinding = {
  model: { providerId: "a", modelId: "tool" }, capabilities: { tools: true, vision: false }, budget,
  adapter: { async generate(request) {
    assert(request.model?.modelId === "tool" && request.tools.some(t => t.name === "read"), "A 应能看见工具")
    binding = plain
    return call("read1", "read", {})
  } }
}
let reads = 0
assert(registry.register("read", "读取文件", z.object({}), async () => {
  reads++
  return success("工具完成")
}).ok, "读取工具注册失败")
const switches = new AgentRuntime({ currentModel: () => binding, systemPrompt: "测试", sessionId: "switch",
  sessions: new StoredSessions(memory), tools: registry.scope(new Map([["read", "resident"]])), maxModelRequests: 4 })
assert((await switches.run("读文件")).ok && Number(reads) === 1, "切换模型不应中断已发起的工具调用")
binding = { ...plain, adapter: { async generate() { return call("bad", "read", {}) } } }
assert(!(await switches.run("再读一次")).ok && Number(reads) === 1, "纯对话模型生成的调用必须拦截")
binding = { ...plain, capabilities: { tools: true, vision: false }, adapter: { async generate() {
  return success({ role: "assistant", content: "", stopReason: "length", calls: [{ name: "read", id: "cut", args: {} }] })
} } }
assert(!(await switches.run("再读")).ok && Number(reads) === 1, "截断的模型回复不可触发工具")
console.log("通过：模型切换、停止待答、授权刷新、拒绝重试、撤销授权、条件提交与并发批准。")
