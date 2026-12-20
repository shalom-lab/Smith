import assert from "node:assert/strict"
import test from "node:test"
import {
  MemorySessions, MemoryStorage, Smith, StorageWorkspaceFiles, buildContext, failure, fileReceipt, fileTools, success,
  type JsonValue, type Message, type ToolGrantRules, type ModelBinding, type ModelRequest, type Reply, type Result
} from "../src/index.js"

const path = "作品/看清处境.md"
const subject = "以第一人称写篇易经推文，开头是大家好，我是知候"
const draft = "大家好，我是知候。\n" + "这是篇幅预算测试使用的示例段落。\n".repeat(320)
const article = draft + "这是工作区里修订后的结尾。"
const windowBytes = 32768, reserve = 4096
const count = (request: ModelRequest) => new TextEncoder().encode(JSON.stringify(request)).length
function call(id: string, name: string, args: JsonValue): Result<Reply> {
  return success({ role: "assistant", content: "", calls: [{ id, name, args }] })
}
function value<T>(result: Result<T>): T {
  assert.ok(result.ok, result.msg)
  return result.data
}

test("a follow-up in a reopened chat can locate the article from the previous large write and read its saved text", async () => {
  const sessions = new MemorySessions(), files = new StorageWorkspaceFiles(new MemoryStorage(), "editor")
  const grants: ToolGrantRules = { tools: { write_file: { visibility: "discoverable", permission: "ask" }, read_file: "discoverable" } }
  let step = 0
  function host() {
    const smith = new Smith({ sessions, currentModel: () => ({
      model: { providerId: "fixture", modelId: "editor" }, capabilities: { tools: true, vision: false },
      budget: { window: windowBytes, reserve, count, monotonic: true },
      adapter: { async generate(request) {
        assert.ok(count(request) <= windowBytes - reserve)
        switch (++step) {
          case 1: return call("expand-write", "expand_tool", { name: "write_file" })
          case 2: return call("first-write", "write_file", { path, text: draft })
          case 3: return call("second-write", "write_file", { path, text: article })
          case 4: return success({ role: "assistant", content: "文章已经写好。" })
          case 5: {
            const inContext = JSON.stringify(request.messages)
            assert.ok(inContext.includes(subject), "the assistant lost what the user had asked for")
            assert.ok(inContext.includes(path), "the only copy of the filename was in the previous tool exchange")
            assert.ok(inContext.includes("文章已经写好。"))
            assert.ok(!inContext.includes("篇幅预算测试"), "bulky writes were replayed instead of compact receipts")
            return call("expand-read", "expand_tool", { name: "read_file" })
          }
          case 6: return call("reread", "read_file", { path, offset: draft.length, length: 100 })
          case 7: {
            const last = request.messages.at(-1)
            assert.ok(last?.role === "tool" && last.result.ok && JSON.stringify(last.result.data).includes("工作区里修订后的结尾"))
            return success({ role: "assistant", content: "已读到修订后的正文。" })
          }
          default: throw Error("unexpected model request")
        }
      } }
    }) })
    value(smith.registry.registerGroup({ tools: fileTools(files, "editor") }))
    return smith.open({ sessionId: "article", systemPrompt: "Smith", tools: value(smith.registry.access(grants)) })
  }
  const writer = host()
  let outcome = value(await writer.send(subject))
  for (let i = 0; i < 2; i++) {
    assert.ok(outcome.status === "suspended" && outcome.suspension.reason === "approval")
    outcome = value(await writer.command({ kind: "approve", callId: outcome.suspension.callId }))
  }
  assert.equal(outcome.status, "done")
  assert.deepEqual(value(await host().send("就是你刚刚生成的那篇文章")), { status: "done", text: "已读到修订后的正文。" })
  assert.equal(value(await files.readText(path, new AbortController().signal)).text, article)
  const original = value(await sessions.read("article"))!.snapshot.conversation.messages
  assert.ok(JSON.stringify(original).includes("篇幅预算测试"))
})

test("compact history keeps confirmed paths and failure status while leaving private replay and failed arguments out", () => {
  const rows: Message[] = [
    { role: "user", content: subject },
    { role: "assistant", content: "", calls: [
      { id: "yes", name: "write_file", args: { path, text: article } },
      { id: "prior", name: "read_file", args: {} },
      { id: "wrong-root", name: "write_file", args: {} },
      { id: "no", name: "write_file", args: { path: "not-written.md", text: article } }
    ], continuation: { scope: "connection", data: "private-continuation" } },
    { role: "tool", callId: "no", result: failure("private failure details", 409) },
    { role: "tool", callId: "yes", result: success({ path, revision: "v2", mountId: "reference-mount" }) },
    { role: "tool", callId: "prior", result: success({ path, rootId: "legacy-mount" }) },
    { role: "tool", callId: "wrong-root", result: success({ path: "ambiguous.md", rootId: "x".repeat(8000) }) },
    { role: "assistant", content: "写完了。" }, { role: "user", content: "刚才写的是什么？" }
  ]
  for (const supportsTools of [true, false]) {
    const selection: ModelBinding = {
      model: { providerId: "fixture", modelId: "test" }, capabilities: { tools: supportsTools, vision: false },
      adapter: { continuationScope: () => "connection", async generate() { return failure("unused") } },
      budget: { window: 4096, reserve: 500, count }
    }
    const receipts = (_name: string, _args: unknown, result: Result<unknown>) => fileReceipt(result)
    const payload = JSON.stringify(value(buildContext("Test", rows, [], selection, { receipts })).messages)
    for (const retained of [path, "reference-mount", "legacy-mount", "v2", subject, "写完了。", "409"]) assert.ok(payload.includes(retained))
    for (const omitted of ["not-written.md", "ambiguous.md", "篇幅预算测试", "private failure details", "private-continuation"])
      assert.ok(!payload.includes(omitted))
    // An incomplete exchange cannot attest that a file was written.
    const missing = rows.filter(row => row.role !== "tool" || row.callId !== "no")
    assert.ok(!JSON.stringify(value(buildContext("Test", missing, [], selection, { receipts }))).includes(path))
    const plain = JSON.stringify(value(buildContext("Test", rows, [], selection)).messages)
    assert.ok(plain.includes("409") && !plain.includes(path), "没有回执函数时不从结果里猜路径")
    const noisy = (_name: string, _args: unknown, result: Result<unknown>) => {
      if (!result.ok) throw new Error(result.msg)
      return "x".repeat(600)
    }
    const guarded = JSON.stringify(value(buildContext("Test", rows, [], selection, { receipts: noisy })).messages)
    assert.ok(guarded.includes("409") && !guarded.includes("x".repeat(80)) && !guarded.includes("private failure"))
  }
})
