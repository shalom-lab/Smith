import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import process from "node:process"
import { createInterface } from "node:readline"
import { once } from "node:events"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { failure, success } from "../src/kernel/result.js"
import { createMcpSessionTools } from "../src/adapters/mcp/server.js"

test("host selects session capabilities and owns each request signal", async () => {
  let opens = 0
  const api = createMcpSessionTools({ capabilities: ["resume"], open: signal => {
    opens++
    return {
      async run() { throw new Error("Unexpected run") },
      async resume(callId, answers) {
        if (callId === "wait") {
          await once(signal, "abort")
          return failure("cancelled")
        }
        assert.equal(answers[0].text, "yes")
        return success({ status: "waiting_approval", pending: { approvalId: "a", preview: "Write",
          preconditionToken: "private", call: { id: "internal", name: "write", args: { private: true } } } })
      }
    }
  } })
  assert.deepEqual(api.listTools().tools.map(tool => tool.name), ["smith_resume"])
  const controller = new AbortController()
  assert((await api.callTool("smith_run", { input: "text" }, controller.signal)).isError)
  assert((await api.callTool("smith_resume", { sessionId: "other", callId: "t", answers: [] }, controller.signal)).isError)
  assert.equal(opens, 0)
  const first = api.callTool("smith_resume", { callId: "wait", answers: [] }, controller.signal)
  assert((await api.callTool("smith_resume", { callId: "another", answers: [] }, controller.signal)).isError)
  controller.abort()
  assert((await first).isError)
  const result = await api.callTool("smith_resume", { callId: "ok", answers: [{ questionId: "q", text: "yes" }] },
    new AbortController().signal)
  assert.equal(result.isError, false)
  assert(!JSON.stringify(result).includes("private"))
  assert.equal(opens, 2)
})

test("MCP stdio negotiates a version and calls the real Smith session", { timeout: 15000 }, async t => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../examples/mcp-stdio.js", import.meta.url))],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
  const exited = once(child, "exit")
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const reader = lines[Symbol.asyncIterator]()
  t.after(() => { lines.close(); if (child.exitCode === null) child.kill() })
  const write = (...objects: object[]) => child.stdin.write(objects.map(object => JSON.stringify({ jsonrpc: "2.0", ...object })).join("\n") + "\n")
  const read = async (id: number) => {
    const line = await reader.next()
    assert.equal(line.done, false)
    const value = JSON.parse(line.value!)
    assert.equal(value.jsonrpc, "2.0")
    assert.equal(value.id, id)
    return value
  }
  write({ id: 1, method: "tools/list" })
  assert.equal((await read(1)).error.code, -32002)
  write({ id: 2, method: "initialize", params: { protocolVersion: "unsupported", capabilities: {},
    clientInfo: { name: "integration", version: "1" } } })
  const initialized = (await read(2)).result
  assert.equal(initialized.protocolVersion, "2025-11-25")
  assert.deepEqual(initialized.capabilities, { tools: {} })
  write({ method: "notifications/initialized" }, { id: 3, method: "tools/list" })
  const list = (await read(3)).result.tools
  assert.deepEqual(list.map((tool: { name: string }) => tool.name), ["smith_run"])
  assert.equal(list[0].inputSchema.additionalProperties, false)
  write({ id: 4, method: "tools/call", params: { name: "smith_resume", arguments: {} } })
  assert.equal((await read(4)).error.code, -32602)
  write({ id: 5, method: "tools/call", params: { name: "smith_run", arguments: { input: "x", sessionId: "other" } } })
  assert((await read(5)).result.isError)
  write({ id: 6, method: "tools/call", params: { name: "smith_run", arguments: { input: "cancel me" } } },
    { method: "notifications/cancelled", params: { requestId: 6 } }, { id: 7, method: "ping" })
  assert.deepEqual((await read(7)).result, {})
  write({ id: 8, method: "tools/call", params: { name: "smith_run", arguments: { input: "hello Smith" } } })
  const answer = (await read(8)).result
  assert.equal(answer.isError, false)
  assert.deepEqual(answer.structuredContent.data, { status: "done", text: "hello Smith" })
  assert.deepEqual(JSON.parse(answer.content[0].text), answer.structuredContent)
  child.stdin.end()
  assert.equal((await exited)[0], 0)
})

test("stdio shuts down when the client's response pipe closes with a reply outstanding", { timeout: 15000 }, async t => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../examples/mcp-stdio.js", import.meta.url))],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
  t.after(() => { if (child.exitCode === null) child.kill() })
  let stderr = ""
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk })
  const exited = once(child, "close")
  const firstReply = once(child.stdout, "data")
  const ping = (id: number) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "ping" }) + "\n")
  ping(1)
  await firstReply
  child.stdout.destroy()
  ping(2)
  assert.equal((await exited)[0], 0, stderr)
  assert.doesNotMatch(stderr, /Unhandled|EPIPE/)
})
