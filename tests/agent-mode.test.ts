import test from "node:test"
import assert from "node:assert/strict"
import { z } from "zod"
import { Smith, ToolRegistry, MemoryStorage, MemoryLock, StoredSessions, defineTool,
  registerMcpTools, success, type ModelRequest } from "../src/index.js"
import { must } from "./fixtures/runtime.js"
import { testBinding } from "./fixtures/binding.js"

const signal = new AbortController().signal
const options = { sessionId: "chat", systemPrompt: "Help" }
const ask = { visibility: "resident", permission: "ask" } as const

test("plan restricts discovery and direct calls even with a forged approval", async () => {
  let writes = 0
  const registry = new ToolRegistry()
  for (const name of ["read_file", "safe", "erase"]) must(registry.register(defineTool({
    name, description: name, inputSchema: z.object({}), readOnly: name !== "read_file", idempotent: true,
    capabilities: name === "erase" ? ["delete"] : [], execute: async () => success(++writes)
  })))
  const access = must(registry.access({ tools: { read_file: "resident", safe: "resident", erase: "resident" } }))
  const plan = must(registry.dispatcher({ ...access, planOnly: true }))
  assert.deepEqual(plan.describe([]).map(t => t.spec.name), ["safe"])
  const out = await plan.dispatch({ id: "1", name: "read_file", args: {} }, {
    signal, approvedToken: "old", task: { sessionId: "s", taskId: "t" }, operationId: "op",
    expanded: [], approvalRules: [], progress() {}, expand() {} })
  assert.ok(out.kind === "done" && !out.result.ok)
  assert.equal(writes, 0)
})

test("MCP requires a host read-only declaration and retains approval policy", async () => {
  const registry = new ToolRegistry()
  const result = await registerMcpTools(registry, "remote", {
    async listTools() { return { tools: ["find", "change"].map(name => ({ name, inputSchema: { type: "object" } })) } },
    async callTool() { return { content: [] } }
  }, signal, { readOnlyFor: name => name === "find" })
  assert.ok(result.ok)
  const access = must(registry.access({ tools: Object.fromEntries(result.data.map(name => [name, ask])) }))
  const scope = must(registry.dispatcher({ ...access, planOnly: true }))
  assert.deepEqual(scope.describe([]).map(t => t.spec.name), [result.data[0]])
  assert.equal(access.tools[result.data[0]].permission, "ask")
})

test("planning prompt and restrictions survive restart and cannot consume an execute approval", async () => {
  const requests: ModelRequest[] = []
  const storage = new MemoryStorage(), owner = new MemoryLock()
  let writes = 0
  const registry = new ToolRegistry()
  must(registry.register(defineTool({ name: "write", description: "write", idempotent: true, inputSchema: z.object({}),
    prepare: async () => success({ preview: "write", preconditionToken: "t" }), executeApproved: async () => success(++writes) })))
  const tools = must(registry.access({ tools: { write: ask } }))
  const currentModel = () => testBinding({ async generate(request) {
    requests.push(request)
    const last = request.messages.at(-1)
    return success({ role: "assistant", content: "ok", ...(last?.role === "user" &&
      { calls: [{ name: "write", id: crypto.randomUUID(), args: {} }] }) })
  } })
  const open = () => new Smith({ currentModel, registry, sessions: new StoredSessions(storage, undefined, owner) })
  const smith = open()
  const plan = smith.open({ ...options, tools, mode: "plan" })
  assert.equal(plan.mode, "plan")
  assert.ok((await plan.send("draft")).ok)
  assert.match(JSON.stringify(requests[0].messages), /规划模式/)
  assert.equal(requests[0].tools.some(tool => tool.name === "write"), false)
  assert.equal(writes, 0)
  const build = open().open({ ...options, tools })
  const result = await build.send("commit")
  assert.ok(result.ok && result.data.status === "suspended" && result.data.suspension.reason === "approval")
  assert.doesNotMatch(JSON.stringify(requests.at(-1)?.messages), /规划模式/)
  const id = result.data.suspension.callId
  assert.equal((await plan.command({ kind: "approve", callId: id })).code, 409)
  assert.equal(writes, 0)
  assert.ok((await build.command({ kind: "approve", callId: id })).ok)
  assert.equal(writes, 1)
})

test("a persisted plan queue cannot be drained in execute mode", async () => {
  const storage = new MemoryStorage(), owner = new MemoryLock()
  const calls: string[] = []
  const smith = new Smith({ sessions: new StoredSessions(storage, undefined, owner),
    currentModel: () => testBinding({ async generate(request) {
      calls.push(JSON.stringify(request.messages))
      return success({ role: "assistant", content: "ok" })
    } }) })
  must(await smith.open({ ...options, mode: "plan" }).enqueue(["a", "b"]))
  assert.equal((await smith.open(options).drain()).code, 409)
  assert.equal(calls.length, 0)
  assert.ok((await smith.open({ ...options, mode: "plan" }).drain()).ok)
  assert.equal(calls.length, 2)
  assert.ok(calls.every(call => call.includes("规划模式")))
  assert.equal(must(await smith.sessions.inputQueue.list("chat")).length, 0)
})

test("reopening a pending Plan question in Build cannot resume or steer it", async () => {
  const storage = new MemoryStorage(), owner = new MemoryLock()
  const open = () => new Smith({ sessions: new StoredSessions(storage, undefined, owner),
    currentModel: () => testBinding({ async generate({ messages }) {
      if (messages.at(-1)?.role === "user") return success({ role: "assistant", content: "", calls: [{
        name: "ask_user", id: "question", args: { questions: [{ id: "q", kind: "text", prompt: "What?" }] }
      }] })
      return success({ role: "assistant", content: "ok" })
    } }) })
  const plan = open().open({ ...options, mode: "plan" })
  const waiting = await plan.send("question")
  assert.ok(waiting.ok && waiting.data.status === "suspended")
  const build = open().open(options)
  const answers = [{ questionId: "q", text: "yes" }]
  assert.equal((await build.command({ kind: "answer", callId: "question", answers })).code, 409)
  assert.equal((await build.send("extra")).code, 409)
  assert.ok((await open().open({ ...options, mode: "plan" }).command({ kind: "answer", callId: "question", answers })).ok)
})
