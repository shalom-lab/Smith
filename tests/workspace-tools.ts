import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import { defineTool, failure, success, type Result } from "../src/index.js"
import { ToolRegistry } from "../src/kernel/tools/registry.js"
import { FileWriteReceipts, fileTools } from "../src/workspace/tools.js"
import { MAX_WORKSPACE_BYTES } from "../src/workspace/files.js"
import { MemoryStorage } from "../src/kernel/storage/storage.js"
import { StorageWorkspaceFiles } from "../src/adapters/browser/storage-workspace.js"
import { call, harness, say, toolbox } from "./fixtures/runtime.js"

const signal = new AbortController().signal
const task = { sessionId: "review", taskId: "one" }
const ask = { visibility: "resident", permission: "ask" } as const
const path = "docs/方案.md"
const openFiles = () => new StorageWorkspaceFiles(new MemoryStorage(), "project")

function value<T>(result: Result<T>) {
  assert.ok(result.ok, result.msg)
  return result.data
}

test("list_files pages direct children and preserves an old virtual file sharing a directory name", async () => {
  const files = openFiles()
  for (const name of ["docs", "docs/a.txt", "docs/sub/b.txt"]) value(await files.writeText(name, "private body", null, signal))
  const tools = toolbox(fileTools(files), { tools: { list_files: "resident" } })
  const list = (args: object) => tools.call("list_files", args)
  assert.deepEqual(value(await list({ limit: 1 })), { items: [{ path: "docs", kind: "file" }], hasMore: true, nextCursor: "docs" })
  assert.deepEqual(value(await list({ cursor: "docs" })), { items: [{ path: "docs", kind: "directory" }], hasMore: false })
  assert.deepEqual(value(await list({ directory: "docs" })), { items: [
    { path: "docs/a.txt", kind: "file" }, { path: "docs/sub", kind: "directory" }], hasMore: false })
  assert.equal((await list({ directory: "missing" })).code, 404)
  assert.equal((await list({ directory: "../outside" })).ok, false)
})

test("read_file reads bounded Unicode pages of the pinned revision, shared across sessions", async () => {
  const files = openFiles()
  const tools = toolbox(fileTools(files), { tools: { read_file: "resident" } })
  const read = (args: object, scope = task) => tools.call("read_file", { path, ...args }, { task: scope })
  const { revision } = value(await files.writeText(path, "A🚀B", null, signal))
  assert.equal(tools.registry.describe("read_file")?.category, "file")
  assert.deepEqual(tools.dispatcher.describe([]).map(tool => tool.spec.name), ["read_file"])
  assert.deepEqual(value(await read({ length: 2 })), { path, revision, offset: 0, nextOffset: 1, totalLength: 4, text: "A" })
  const next = await read({ revision, length: 2, offset: 1 }, { sessionId: "other-chat", taskId: "two" })
  assert.deepEqual(value(next), { path, revision, offset: 1, nextOffset: 3, totalLength: 4, text: "🚀" })
  assert.deepEqual(value(await read({ revision, offset: 3 })), { path, revision, offset: 3, nextOffset: null, totalLength: 4, text: "B" })
  for (const args of [{ offset: 2 }, { offset: 5 }, { length: 4097 }, { workspaceId: "private" }, { path: "../other" }])
    assert.equal((await read(args)).ok, false)
  value(await files.writeText(path, "newer", revision, signal))
  assert.equal((await read({ revision, offset: 1 })).code, 409)
  assert.equal((await tools.call("write_file", { path, text: "x" })).code, 403)
})

test("a file approval covers the full payload, relative path, task and previewed version", async () => {
  const files = openFiles()
  const tools = toolbox(fileTools(files), { tools: { write_file: ask } })
  const args = { path, text: "x".repeat(2500) + "a" + "y".repeat(2500), expectedRevision: null }
  const asked = await tools.dispatch("write_file", args, { task })
  assert.ok(asked.kind === "approval")
  assert.match(asked.preview.preview, /新建.*方案\.md/)
  assert.match(asked.preview.preview, /省略/)
  assert.ok(asked.preview.preview.length < 800)
  assert.equal((await files.readText(path, signal)).code, 404)
  const save = (input: object, scope = task) => tools.dispatch("write_file", input, { task: scope, approvedToken: asked.preview.token })
  // A changed payload, path or task makes the dispatcher preview again instead of committing.
  for (const changed of [save({ ...args, text: args.text.replace("a", "b") }), save({ ...args, path: "different.txt" }),
    save(args, { ...task, taskId: "next" })]) assert.equal((await changed).kind, "approval")
  assert.equal((await files.readText(path, signal)).code, 404)
  const original = await save(args)
  assert.ok(original.kind === "done")
  const current = value(await files.readText(path, signal))
  assert.deepEqual(value(original.result), { path, revision: current.revision })
  assert.equal(current.text, args.text)
  const again = await save(args)
  assert.ok(again.kind === "done" && again.result.code === 409, "创建后再次提交应因版本变化失败")
  const edit = { path, text: args.text.replace("a", "b"), expectedRevision: current.revision }
  const change = await tools.dispatch("write_file", edit, { task })
  assert.ok(change.kind === "approval")
  assert.match(change.preview.preview, /2500[^]*原文 "a"[^]*新文 "b"/)
  value(await files.writeText(path, "another writer", current.revision, signal))
  const stale = await tools.dispatch("write_file", edit, { task, approvedToken: change.preview.token })
  assert.ok(stale.kind === "done" && stale.result.code === 409)
  assert.equal(value(await files.readText(path, signal)).text, "another writer")
})

test("an approval survives reopening only for the same host-attested workspace", async () => {
  const files = openFiles()
  const reopen = (approvalScope?: string) => toolbox(fileTools(files, approvalScope), { tools: { write_file: ask } })
  const input = { path, text: "approved" }
  const asked = await reopen("workspace-A").dispatch("write_file", input, { task })
  assert.ok(asked.kind === "approval")
  const approve = (approvalScope?: string) => reopen(approvalScope).dispatch("write_file", input, { task, approvedToken: asked.preview.token })
  assert.equal((await approve("workspace-B")).kind, "approval")
  assert.equal((await approve()).kind, "approval")
  const saved = await approve("workspace-A")
  assert.ok(saved.kind === "done" && saved.result.ok)
  assert.equal(value(await files.readText(path, signal)).text, "approved")
})

test("edit_file replaces one exact match at a pinned revision", async () => {
  const files = openFiles()
  const tools = toolbox(fileTools(files, "edit-fixture"), { tools: { edit_file: ask } })
  const { revision } = value(await files.writeText(path, "开头\r\n🚀  draft\r\n结尾", null, signal))
  const input = { path, expectedRevision: revision, oldText: "🚀  draft", newText: "$&\n新文" }
  const preview = await tools.dispatch("edit_file", input, { task })
  assert.ok(preview.kind === "approval")
  assert.match(preview.preview.preview, /原文 "🚀  draft"/)
  const commit = (args: object) => tools.dispatch("edit_file", args, { task, approvedToken: preview.preview.token })
  assert.equal((await commit({ ...input, newText: "different" })).kind, "approval")
  const written = await commit(input)
  assert.ok(written.kind === "done")
  const result = value(written.result) as { path: string; revision: string }
  assert.equal(result.path, path)
  assert.equal(value(await files.readText(path, signal)).text, "开头\r\n$&\n新文\r\n结尾")
  const remove = { ...input, expectedRevision: result.revision, oldText: "$&\n新文", newText: "" }
  const pending = await tools.dispatch("edit_file", remove, { task })
  assert.ok(pending.kind === "approval")
  value(await files.writeText(path, "他人保存的内容", result.revision, signal))
  const stale = await tools.dispatch("edit_file", remove, { task, approvedToken: pending.preview.token })
  assert.ok(stale.kind === "done" && stale.result.code === 409)
  assert.equal(value(await files.readText(path, signal)).text, "他人保存的内容")
})

test("edit_file validates a unique literal including overlaps, combined byte limit and empty replacements", async () => {
  const files = openFiles()
  const tools = toolbox(fileTools(files), { tools: { edit_file: "resident" } })
  const { revision } = value(await files.writeText(path, "aaa!", null, signal))
  const edit = (args: object) => tools.call("edit_file", { path, expectedRevision: revision, ...args })
  for (const oldText of ["aa", "absent"]) assert.equal((await edit({ oldText, newText: "new" })).code, 422)
  assert.equal((await edit({ oldText: "aaa", newText: "aaa" })).ok, false)
  assert.equal((await edit({ oldText: "", newText: "insert" })).ok, false)
  assert.equal((await edit({ oldText: "!", newText: "y", expectedRevision: null })).ok, false)
  assert.equal((await edit({ path: "missing.md", oldText: "!", newText: "y" })).code, 404)
  assert.equal((await edit({ oldText: "!", newText: "y".repeat(MAX_WORKSPACE_BYTES) })).code, 413)
  assert.equal(value(await files.readText(path, signal)).text, "aaa!")
  value(await edit({ oldText: "!", newText: "" }))
  assert.equal(value(await files.readText(path, signal)).text, "aaa")
})

test("registration conflicts roll back and non-missing read failures never become create previews", async () => {
  const registry = new ToolRegistry()
  value(registry.register(defineTool({ name: "write_file", description: "host tool", readOnly: true, inputSchema: z.object({}), execute: async () => success(null) })))
  assert.equal(registry.registerGroup({ tools: fileTools(openFiles()) }).ok, false)
  assert.equal(registry.get("read_file"), undefined)
  value(registry.unregister("write_file"))
  const tools = toolbox(fileTools({
    readText: async () => failure("文件不可访问", 403),
    writeText: async () => { throw new Error("unexpected write") }
  }), { tools: { write_file: ask } }, registry)
  const result = await tools.dispatch("write_file", { path, text: "" }, { task })
  assert.ok(result.kind === "done" && result.result.code === 403)
})

test("the runtime previews again after an outside edit and returns stale pinned edits to the model", async () => {
  const files = openFiles()
  const start = value(await files.writeText(path, "seed", null, signal))
  const reply = (args: object) => [() => call("write_file", args as never, "save"),
    (request: { messages: readonly { role: string }[] }) => {
      const last = request.messages.at(-1) as { role: string; result?: { code: number } }
      return say(last.role === "tool" ? String(last.result?.code) : "unexpected")
    }]
  const first = harness({ tools: fileTools(files), grants: { tools: { write_file: ask } }, steps: reply({ path, text: "approved" }) })
  const runtime = first.open()
  const waiting = value(await runtime.send("write"))
  assert.ok(waiting.status === "suspended" && waiting.suspension.reason === "approval")
  value(await files.writeText(path, "external", start.revision, signal))
  const refreshed = value(await runtime.command({ kind: "approve", callId: "save" }))
  assert.ok(refreshed.status === "suspended" && refreshed.suspension.reason === "approval")
  assert.match(refreshed.suspension.preview, /external/)
  assert.equal(value(await files.readText(path, signal)).text, "external")
  assert.deepEqual(value(await runtime.command({ kind: "approve", callId: "save" })), { status: "done", text: "0" })
  const { revision } = value(await files.readText(path, signal))
  const second = harness({ tools: fileTools(files), grants: { tools: { write_file: ask } },
    steps: reply({ path, text: "my edit", expectedRevision: revision }) })
  const pinned = second.open()
  const edit = value(await pinned.send("edit"))
  assert.ok(edit.status === "suspended" && edit.suspension.reason === "approval")
  value(await files.writeText(path, "another change", revision, signal))
  assert.deepEqual(value(await pinned.command({ kind: "approve", callId: "save" })), { status: "done", text: "409" })
  assert.equal(value(await files.readText(path, signal)).text, "another change")
})

test("file receipts survive reopening and confirm only the exact committed operation", async () => {
  const storage = new MemoryStorage()
  const files = new StorageWorkspaceFiles(storage, "files")
  const open = () => toolbox(fileTools(files, "files", new FileWriteReceipts(storage)))
  const task = { sessionId: "session", taskId: "task" }
  const write = { path: "note.md", text: "one" }
  const first = await open().call("write_file", write, { task, operationId: "A" })
  assert.ok(first.ok)
  const check = (args: typeof write, operationId = "A") => open().dispatcher.checkOutcome(
    { name: "write_file", id: "c", args }, { signal, operationId, task, expanded: [], approvalRules: [], progress() {}, expand() {} })
  assert.deepEqual((await check(write)).data, { status: "completed", result: first })
  assert.equal((await check(write, "other")).data?.status, "unknown")
  assert.equal((await check({ ...write, text: "two" })).data?.status, "unknown")
  await new FileWriteReceipts(storage).removeSession(task.sessionId)
  assert.equal((await check(write)).data?.status, "unknown")
})
