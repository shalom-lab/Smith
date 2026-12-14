import test from "node:test"
import assert from "node:assert/strict"
import { z } from "zod"
import { Smith, ToolRegistry, MemoryStorage, MemoryOwnership, StoredSessions, registerPlanTool,
  registerMcpTools, getSessionStatus, success, type ModelRequest, type Grant } from "../src/index.js"
import { testBinding } from "./fixtures/binding.js"

const signal = new AbortController().signal
const options = { sessionId: "chat", systemPrompt: "Help" }
const ask = { visibility: "resident", permission: "ask" } as const

test("plan restricts discovery, direct, nested and approved calls without widening grants", async () => {
  let writes = 0
  const registry = new ToolRegistry()
  const schema = z.object({})
  registry.register("read_file", "custom name", schema, async () => success(++writes))
  registry.register("nested", "read", schema, async (_, _s, _p, ctx) => ctx.invoke("read_file", {}), undefined, { readOnly: true })
  registry.register("locked", "read", schema, async () => success(1), undefined, { readOnly: true })
  registry.register("erase", "delete", schema, async () => success(++writes), undefined, { readOnly: true, capabilities: ["delete"] })
  registerPlanTool(registry, new MemoryStorage(), new MemoryOwnership())
  const grants = new Map<string, Grant>([["read_file", "resident"], ["nested", "resident"], ["locked", ask],
    ["plan", "discoverable"], ["erase", "resident"]])
  const plan = registry.scope(grants).forPlan()
  assert.deepEqual(plan.visible([]).map(t => t.name), ["nested", "locked"])
  assert.equal(plan.permission("locked"), "ask")
  assert.ok(plan.has("plan"))
  assert.equal(plan.has("read_file"), false)
  assert.equal(plan.search("custom").length, 0)
  assert.equal((await plan.execute("nested", {}, [], signal)).ok, false)
  assert.equal((await plan.execute("read_file", {}, [], signal)).ok, false)
  assert.equal((await plan.executeApproved("read_file", {}, "old", [], signal)).ok, false)
  assert.equal(writes, 0)
  grants.delete("nested")
  assert.equal(plan.permission("nested"), "deny")
})

test("MCP requires a host read-only declaration and retains approval policy", async () => {
  const registry = new ToolRegistry()
  const result = await registerMcpTools(registry, "remote", {
    async listTools() { return { tools: ["find", "change"].map(name => ({ name, inputSchema: { type: "object" } })) } },
    async callTool() { return { content: [] } }
  }, signal, { readOnlyFor: name => name === "find" })
  assert.ok(result.ok)
  const scope = registry.scope(new Map(result.data.map(name => [name, ask]))).forPlan()
  assert.equal(scope.permission(result.data[0]), "ask")
  assert.equal(scope.permission(result.data[1]), "deny")
})

test("planning prompt and restrictions survive restart and cannot consume an execute approval", async () => {
  const requests: ModelRequest[] = []
  const storage = new MemoryStorage(), owner = new MemoryOwnership()
  let writes = 0
  const registry = new ToolRegistry()
  registry.register("write", "write", z.object({}), async () => success(++writes))
  const grants = new Map([["write", ask]])
  const currentModel = () => testBinding({ async generate(request) {
    requests.push(request)
    const last = request.messages.at(-1)
    return success({ role: "assistant", content: "ok", ...(last?.role === "user" &&
      { calls: [{ name: "write", id: crypto.randomUUID(), args: {} }] }) })
  } })
  const open = () => new Smith({ currentModel, registry, sessions: new StoredSessions(storage, undefined, owner) })
  const smith = open()
  const plan = smith.open({ ...options, grants, mode: "plan" })
  assert.equal(plan.mode, "plan")
  assert.ok((await plan.run("draft")).ok)
  assert.match(JSON.stringify(requests[0].messages), /规划模式/)
  assert.equal(requests[0].tools.some(tool => tool.name === "write"), false)
  assert.equal(writes, 0)
  const build = open().open({ ...options, grants })
  const result = await build.run("commit")
  assert.ok(result.ok && result.data.status === "waiting_approval")
  assert.doesNotMatch(JSON.stringify(requests.at(-1)?.messages), /规划模式/)
  const id = result.data.pending.approvalId
  assert.equal((await plan.approvals.approve(id)).code, 409)
  assert.equal(writes, 0)
  assert.ok((await build.approvals.approve(id)).ok)
  assert.equal(writes, 1)
})

test("a persisted plan queue cannot be drained in execute mode", async () => {
  const storage = new MemoryStorage(), owner = new MemoryOwnership()
  const sessions = new StoredSessions(storage, undefined, owner)
  await sessions.inputQueue.appendPlan("chat", ["a", "b"], null)
  const calls: string[] = []
  const smith = new Smith({ sessions: new StoredSessions(storage, undefined, owner),
    currentModel: () => testBinding({ async generate(request) {
      calls.push(JSON.stringify(request.messages))
      return success({ role: "assistant", content: "ok" })
    } }) })
  assert.equal((await smith.open(options).inputQueue.drain()).code, 409)
  assert.equal(calls.length, 0)
  assert.ok((await smith.open({ ...options, mode: "plan" }).inputQueue.drain()).ok)
  assert.equal(calls.length, 2)
  assert.ok(calls.every(call => call.includes("规划模式")))
  assert.equal((await getSessionStatus(sessions, "chat")).data?.mode, "plan")
})

test("reopening a pending Plan question in Build cannot resume or steer it", async () => {
  const storage = new MemoryStorage(), owner = new MemoryOwnership()
  const open = () => new Smith({ sessions: new StoredSessions(storage, undefined, owner),
    currentModel: () => testBinding({ async generate({ messages }) {
      if (messages.at(-1)?.role === "user") return success({ role: "assistant", content: "", calls: [{
        name: "ask_user", id: "question", args: { questions: [{ id: "q", kind: "text", prompt: "What?" }] }
      }] })
      return success({ role: "assistant", content: "ok" })
    } }) })
  const plan = open().open({ ...options, mode: "plan" })
  const waiting = await plan.run("question")
  assert.ok(waiting.ok && waiting.data.status === "waiting_user_reply")
  const build = open().open(options)
  const answers = [{ questionId: "q", text: "yes" }]
  assert.equal((await build.resume("question", answers)).code, 409)
  assert.equal((await build.send("extra")).code, 409)
  assert.ok((await open().open({ ...options, mode: "plan" }).resume("question", answers)).ok)
})
