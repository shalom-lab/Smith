import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { z } from "zod"
import { failure, success, type Result } from "../src/core/result.js"
import { AgentRuntime } from "../src/runtime/agent.js"
import { MemorySessions } from "../src/session/store.js"
import { MemoryStorage } from "../src/storage/storage.js"
import { ToolRegistry, type Grant } from "../src/tools/registry.js"
import { FileWriteReceipts, registerFileTools } from "../src/tools/workspace.js"
import { MAX_WORKSPACE_BYTES } from "../src/workspace/files.js"
import { StorageWorkspaceFiles } from "../src/workspace/storage.js"
import { currentTestModel } from "./fixtures/binding.js"

const signal = new AbortController().signal
const execution = { sessionId: "review", executionId: "one" }
const ask = { visibility: "resident", permission: "ask" } as const
const path = "docs/方案.md"
const openFiles = () => new StorageWorkspaceFiles(new MemoryStorage(), "project")

test("list_files pages direct children and preserves an old virtual file sharing a directory name", async () => {
  const files = openFiles(), registry = new ToolRegistry()
  for (const name of ["docs", "docs/a.txt", "docs/sub/b.txt"]) value(await files.writeText(name, "private body", null, signal))
  value(registerFileTools(registry, files))
  const scope = registry.scope(new Map([["list_files", "resident"]]))
  const list = (args: object) => scope.execute("list_files", args, [], signal)
  assert.deepEqual(value(await list({ limit: 1 })), { items: [{ path: "docs", kind: "file" }], hasMore: true, nextCursor: "docs" })
  assert.deepEqual(value(await list({ cursor: "docs" })), { items: [{ path: "docs", kind: "directory" }], hasMore: false })
  assert.deepEqual(value(await list({ directory: "docs" })), { items: [
    { path: "docs/a.txt", kind: "file" }, { path: "docs/sub", kind: "directory" }], hasMore: false })
  assert.equal((await list({ directory: "missing" })).code, 404)
  assert.equal((await list({ directory: "../outside" })).ok, false)
})

function value<T>(result: Result<T>) {
  assert.ok(result.ok, result.msg)
  return result.data
}

test("read_file reads bounded Unicode pages of the pinned revision, shared across authorized sessions", async () => {
  const registry = new ToolRegistry(), files = openFiles()
  value(registerFileTools(registry, files))
  const grants = new Map<string, Grant>([["read_file", "discoverable"]])
  const tools = registry.scope(grants)
  const read = (args: object) => tools.execute("read_file", { path, ...args }, ["read_file"], signal, undefined, undefined, execution)
  const { revision } = value(await files.writeText(path, "A🚀B", null, signal))
  assert.deepEqual(tools.visible([]), [])
  assert.equal(registry.describe("read_file")?.source.kind, "builtin")
  assert.equal(tools.has("write_file"), false)
  assert.deepEqual(value(await read({ length: 2 })), { path, revision, offset: 0, nextOffset: 1, totalLength: 4, text: "A" })
  const other = { sessionId: "other-chat", executionId: "two" }
  const next = await tools.execute("read_file", { path, revision, length: 2, offset: 1 }, ["read_file"], signal, undefined, undefined, other)
  assert.deepEqual(value(next), { path, revision, offset: 1, nextOffset: 3, totalLength: 4, text: "🚀" })
  assert.deepEqual(value(await read({ revision, offset: 3 })), { path, revision, offset: 3, nextOffset: null, totalLength: 4, text: "B" })
  for (const args of [{ offset: 2 }, { offset: 5 }, { length: 4097 }, { workspaceId: "private" }, { path: "../other" }])
    assert.equal((await read(args)).ok, false)
  value(await files.writeText(path, "newer", revision, signal))
  assert.equal((await read({ revision, offset: 1 })).code, 409)
  grants.clear()
  assert.equal((await read({})).ok, false)
})

test("a file approval covers the full payload, relative path, execution and previewed version", async () => {
  const files = openFiles(), registry = new ToolRegistry()
  value(registerFileTools(registry, files))
  const grants = new Map<string, Grant>([["write_file", ask]])
  const tools = registry.scope(grants)
  const args = { path, text: "x".repeat(2500) + "a" + "y".repeat(2500), expectedRevision: null }
  const token = value(await tools.prepare("write_file", args, [], signal, undefined, execution))
  assert.match(token.preview, /新建.*方案\.md/)
  assert.match(token.preview, /省略/)
  assert.ok(token.preview.length < 800)
  assert.equal((await files.readText(path, signal)).code, 404)
  assert.equal((await tools.execute("write_file", args, [], signal, undefined, undefined, execution)).ok, false)
  const save = (input: object, scope = execution) => tools.executeApproved("write_file", input,
    token.preconditionToken, [], signal, undefined, undefined, scope)
  assert.equal((await save({ ...args, text: args.text.replace("a", "b") })).code, 409)
  assert.equal((await save({ ...args, path: "different.txt" })).code, 409)
  assert.equal((await save(args, { ...execution, executionId: "next" })).code, 409)
  assert.equal((await files.readText(path, signal)).code, 404)
  const original = value(await save(args))
  const current = value(await files.readText(path, signal))
  assert.deepEqual(original, { path, revision: current.revision })
  assert.equal(current.text, args.text)
  assert.equal((await save(args)).code, 409)
  assert.equal((await tools.prepare("write_file", args, [], signal, undefined, execution)).code, 409)
  const edit = { path, text: args.text.replace("a", "b"), expectedRevision: current.revision }
  const change = value(await tools.prepare("write_file", edit, [], signal, undefined, execution))
  assert.match(change.preview, /2500[^]*原文 "a"[^]*新文 "b"/)
  value(await files.writeText(path, "another writer", current.revision, signal))
  assert.equal((await tools.executeApproved("write_file", edit, change.preconditionToken, [], signal,
    undefined, undefined, execution)).code, 409)
  assert.equal(value(await files.readText(path, signal)).text, "another writer")
})

test("reopening can approve the original preview only for the same host-attested workspace", async () => {
  const files = openFiles()
  const grants = new Map<string, Grant>([["write_file", ask]])
  function reopen(approvalScope?: string) {
    const registry = new ToolRegistry()
    value(registerFileTools(registry, files, approvalScope === undefined ? undefined : { approvalScope }))
    return registry.scope(grants)
  }
  const input = { path, text: "approved" }
  const { preconditionToken } = value(await reopen("workspace-A").prepare("write_file", input, [], signal, undefined, execution))
  const v1Digest = createHash("sha256").update(JSON.stringify({ path, text: "approved", revision: null })).digest("hex")
  assert.deepEqual(JSON.parse(JSON.parse(preconditionToken).target), [null, v1Digest])
  const approve = (scope?: string) => reopen(scope).executeApproved("write_file", input, preconditionToken, [], signal,
    undefined, undefined, execution)
  assert.equal((await approve("workspace-B")).code, 409)
  assert.equal((await approve()).code, 409)
  value(await approve("workspace-A"))
  assert.equal((await approve("workspace-A")).code, 409)
})

test("edit_file replaces one exact match at a pinned revision and reopens the same approval", async () => {
  const files = openFiles()
  const open = () => {
    const registry = new ToolRegistry()
    value(registerFileTools(registry, files, { approvalScope: "edit-fixture" }))
    return registry.scope(new Map([["edit_file", ask]]))
  }
  const { revision } = value(await files.writeText(path, "开头\r\n🚀  draft\r\n结尾", null, signal))
  const input = { path, expectedRevision: revision, oldText: "🚀  draft", newText: "$&\n新文" }
  const preview = value(await open().prepare("edit_file", input, [], signal, undefined, execution))
  assert.match(preview.preview, /原文 "🚀  draft"/)
  assert.equal((await open().execute("edit_file", input, [], signal, undefined, undefined, execution)).ok, false)
  const commit = (args: object) => open().executeApproved("edit_file", args, preview.preconditionToken, [], signal,
    undefined, undefined, execution)
  assert.equal((await commit({ ...input, newText: "different" })).code, 409)
  const written = value(await commit(input)) as { path: string; revision: string }
  assert.equal(written.path, path)
  assert.equal(value(await files.readText(path, signal)).text, "开头\r\n$&\n新文\r\n结尾")
  assert.equal((await commit(input)).code, 409)
  const remove = { ...input, expectedRevision: written.revision, oldText: "$&\n新文", newText: "" }
  const pending = value(await open().prepare("edit_file", remove, [], signal, undefined, execution))
  value(await files.writeText(path, "他人保存的内容", written.revision, signal))
  assert.equal((await open().executeApproved("edit_file", remove, pending.preconditionToken, [], signal,
    undefined, undefined, execution)).code, 409)
  assert.equal(value(await files.readText(path, signal)).text, "他人保存的内容")
})

test("edit_file validates a unique literal including overlaps, combined byte limit and empty replacements", async () => {
  const files = openFiles(), registry = new ToolRegistry()
  value(registerFileTools(registry, files))
  const tools = registry.scope(new Map([["edit_file", "resident"]]))
  const { revision } = value(await files.writeText(path, "aaa!", null, signal))
  const edit = (args: object) => tools.execute("edit_file", { path, expectedRevision: revision, ...args }, [], signal)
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
  value(registry.register("write_file", "host tool", z.object({}), async () => success(null)))
  const files = openFiles()
  assert.equal(registerFileTools(registry, files).ok, false)
  assert.equal(registry.describe("read_file"), undefined)
  value(registry.unregister("write_file"))
  value(registerFileTools(registry, {
    readText: async () => failure("文件不可访问", 403),
    writeText: async () => { throw new Error("unexpected write") }
  }))
  const scope = registry.scope(new Map([["write_file", ask]]))
  assert.equal((await scope.prepare("write_file", { path, text: "" }, [], signal)).code, 403)
})

test("runtime renews an unpinned preview after an edit and returns stale pinned edits to the model", async () => {
  const files = openFiles(), registry = new ToolRegistry()
  value(registerFileTools(registry, files))
  const start = value(await files.writeText(path, "seed", null, signal))
  const scope = registry.scope(new Map([["write_file", ask]]))
  const run = (sessionId: string, args: object) => new AgentRuntime({ sessionId, sessions: new MemorySessions(),
    tools: scope, systemPrompt: "", maxModelRequests: 3,
    ...currentTestModel({ async generate({ messages }) {
      const last = messages.at(-1)!
      return last.role === "user" ? success({ role: "assistant", content: "", calls: [{ id: "save", name: "write_file", args }] })
        : success({ role: "assistant", content: last.role === "tool" ? String(last.result.code) : "unexpected" })
    } }, { budget: { window: 16000, reserve: 100, count: () => 100 } })
  })
  const first = run("first", { path, text: "approved" })
  const waiting = value(await first.run("write"))
  assert.ok(waiting.status === "waiting_approval")
  value(await files.writeText(path, "external", start.revision, signal))
  const refreshed = value(await first.approvals.approve(waiting.pending.approvalId))
  assert.ok(refreshed.status === "waiting_approval")
  assert.notEqual(refreshed.pending.approvalId, waiting.pending.approvalId)
  assert.match(refreshed.pending.preview, /external/)
  assert.equal(value(await files.readText(path, signal)).text, "external")
  assert.deepEqual(value(await first.approvals.approve(refreshed.pending.approvalId)), { status: "done", text: "0" })
  const { revision } = value(await files.readText(path, signal))
  const pinned = run("second", { path, text: "my edit", expectedRevision: revision })
  const edit = value(await pinned.run("edit"))
  assert.ok(edit.status === "waiting_approval")
  value(await files.writeText(path, "another change", revision, signal))
  assert.deepEqual(value(await pinned.approvals.approve(edit.pending.approvalId)), { status: "done", text: "409" })
  assert.equal(value(await files.readText(path, signal)).text, "another change")
})

test("file receipts survive reopening and only confirm the exact committed operation", async () => {
  const storage = new MemoryStorage()
  const files = new StorageWorkspaceFiles(storage, "files")
  function open() {
    const registry = new ToolRegistry()
    value(registerFileTools(registry, files, { approvalScope: "files", receipts: new FileWriteReceipts(storage) }))
    return registry.scope(new Map([["write_file", "resident"], ["edit_file", "resident"]]))
  }
  const write = { path, text: "one" }
  const first = value(await open().execute("write_file", write, [], signal, undefined, "A", execution)) as { revision: string }
  const check = (args: object, id = "A") => open().checkOutcome("write_file", args, id, signal, execution)
  assert.deepEqual(value(await check(write)), { status: "completed", result: success(first) })
  assert.equal(value(await check(write, "other")).status, "unknown")
  assert.equal(value(await check({ path, text: "two" })).status, "unknown")
  const edit = { path, expectedRevision: first.revision, oldText: "one", newText: "two" }
  const second = value(await open().execute("edit_file", edit, [], signal, undefined, "B", execution))
  assert.equal(value(await check(write)).status, "unknown")
  assert.deepEqual(value(await open().checkOutcome("edit_file", edit, "B", signal, execution)),
    { status: "completed", result: success(second) })
  value(await new FileWriteReceipts(storage).removeSession(execution.sessionId))
  assert.equal(value(await open().checkOutcome("edit_file", edit, "B", signal, execution)).status, "unknown")
})
