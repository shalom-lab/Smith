import test from "node:test"
import assert from "node:assert/strict"
import { type Result } from "../src/kernel/result.js"
import { registerMcpTools, type McpToolClient } from "../src/adapters/mcp/client.js"
import { ToolRegistry } from "../src/kernel/tools/registry.js"
import { TOOL_ERRORS, type DispatchContext, type JsonValue } from "../src/index.js"
import { must } from "./fixtures/runtime.js"

const schema = { type: "object", properties: { id: { type: "integer", minimum: 1 } }, required: ["id"], additionalProperties: false }
const tool = { name: "read", description: "读目录项", inputSchema: schema }

function remote(replies: ("ok" | "error")[] = []) {
  const seen: { name: string; args: unknown; operationId: string }[] = []
  const client: McpToolClient = {
    async listTools({ cursor }) {
      return cursor ? { tools: [{ ...tool, name: "read.more" }] } : { tools: [tool], nextCursor: "second" }
    },
    async callTool({ name, arguments: args }, options) {
      seen.push({ name, args, operationId: options.operationId })
      return replies.shift() === "error" ? { isError: true, content: [{ type: "text", text: "目录已离线" }] }
        : { content: [{ type: "text", text: "ok" }], structuredContent: { id: 7 } }
    }
  }
  return { client, seen }
}

function context(overrides: Partial<DispatchContext> = {}): DispatchContext {
  return { signal: new AbortController().signal, operationId: "op", task: { sessionId: "s", taskId: "t" },
    expanded: [], approvalRules: [], progress() {}, expand() {}, ...overrides }
}
const call = (name: string, args: JsonValue) => ({ id: "c", name, args })
const code = async (result: Promise<{ kind: string; result?: Result<unknown> }>) => {
  const done = await result
  return done.kind === "done" ? done.result!.code : done.kind
}

test("分页读取目录，远端工具名转为模型可用的名字，整批注册", async () => {
  const registry = new ToolRegistry()
  const names = must(await registerMcpTools(registry, "files", remote().client, new AbortController().signal))
  assert.equal(names.length, 2)
  assert.ok(names.every(name => /^[A-Za-z0-9_-]{1,64}$/.test(name)))
  assert.deepEqual(registry.describe(names[0])?.source, { kind: "mcp", namespace: "files" })

  const looping = await registerMcpTools(registry, "cycle", { ...remote().client, async listTools() {
    return { tools: [tool], nextCursor: "repeat" } } }, new AbortController().signal)
  assert.equal(looping.ok, false)
  assert.equal(registry.describe("mcp__cycle__read"), undefined, "异常目录不能部分注册")
  const unsupported = await registerMcpTools(registry, "unsupported", { ...remote().client, async listTools() {
    return { tools: [{ ...tool, inputSchema: { ...schema, minProperties: 1 } }] } } }, new AbortController().signal)
  assert.equal(unsupported.ok, false, "导入器无法校验的约束必须报错")
})

test("可发现的远端工具展开后才可见并保留原始 schema；参数先在本地校验；远端业务错误映射为失败", async () => {
  const registry = new ToolRegistry()
  const { client, seen } = remote(["ok", "error"])
  const [name] = must(await registerMcpTools(registry, "files", client, new AbortController().signal))
  const dispatcher = must(registry.dispatcher(must(registry.access({ tools: { [name]: "discoverable" } }))))
  const visible = (expanded: string[]) => dispatcher.describe(expanded).find(tool => tool.spec.name === name)
  assert.equal(visible([]), undefined)
  assert.deepEqual(visible([name])?.spec.inputSchema, schema)
  assert.equal(await code(dispatcher.dispatch(call(name, { id: 7 }), context())), TOOL_ERRORS.notGranted)
  assert.equal(await code(dispatcher.dispatch(call(name, { id: 0 }), context({ expanded: [name] }))), TOOL_ERRORS.invalidArgs)
  assert.equal(seen.length, 0)
  const ok = await dispatcher.dispatch(call(name, { id: 7 }), context({ expanded: [name] }))
  assert.ok(ok.kind === "done" && ok.result.ok)
  assert.deepEqual(seen[0], { name: "read", args: { id: 7 }, operationId: "op" })
  const failed = await dispatcher.dispatch(call(name, { id: 7 }), context({ expanded: [name] }))
  assert.ok(failed.kind === "done" && !failed.result.ok && failed.result.msg === "目录已离线")
})

test("远端工具默认需要联网能力；未声明只读或幂等时停止后无法核实", async () => {
  const registry = new ToolRegistry()
  const [name] = must(await registerMcpTools(registry, "files", remote().client, new AbortController().signal))
  const offline = must(registry.access({ tools: { [name]: "resident" } }, { allowNetwork: false }))
  assert.equal(offline.tools[name], undefined)
  const dispatcher = must(registry.dispatcher(must(registry.access({ tools: { [name]: "resident" } }, { allowNetwork: true }))))
  assert.deepEqual(must(await dispatcher.checkOutcome(call(name, { id: 7 }), context())), { status: "unknown" })
})

test("校验器返回格式错误时不发起远端调用；连接结束后整批撤下", async () => {
  const registry = new ToolRegistry()
  const { client, seen } = remote()
  const connection = new AbortController()
  const [name] = must(await registerMcpTools(registry, "bad", client, new AbortController().signal,
    { compileSchema: () => () => ({ ok: true }) as Result<void>, connectionSignal: connection.signal }))
  const dispatcher = must(registry.dispatcher(must(registry.access({ tools: { [name]: "resident" } }, { allowNetwork: true }))))
  const reply = await dispatcher.dispatch(call(name, { id: 7 }), context())
  assert.ok(reply.kind === "done" && !reply.result.ok && reply.result.msg.includes("Result"))
  assert.equal(seen.length, 0)
  connection.abort()
  assert.equal(registry.describe(name), undefined)
  assert.equal(await code(dispatcher.dispatch(call(name, { id: 7 }), context())), TOOL_ERRORS.revoked)
})

test("远端声明只读的工具按只读处理", async () => {
  const registry = new ToolRegistry()
  const client: McpToolClient = { ...remote().client, async listTools() {
    return { tools: [{ ...tool, annotations: { readOnlyHint: true } }] } } }
  const [name] = must(await registerMcpTools(registry, "ro", client, new AbortController().signal))
  assert.equal(registry.describe(name)?.readOnly, true)
})
