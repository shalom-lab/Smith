import assert from "node:assert/strict"
import test from "node:test"
import { ChatSessionManager, MemorySessions, MemoryStorage, ProjectManager, Smith, StorageWorkspaceFiles,
  registerProjectFileTools, success, type Grant, type LLMAdapter, type Result } from "../src/index.js"

const signal = new AbortController().signal
function value<T>(result: Result<T>): T {
  assert.ok(result.ok, result.msg)
  return result.data
}

test("chat directory keeps project membership durable and atomically claims private workspaces", async () => {
  const store = new MemoryStorage(), sessions = new MemorySessions()
  const projects = new ProjectManager(store, sessions.ownership)
  const chats = new ChatSessionManager(store, sessions, undefined, [], undefined, projects)
  const p = value(await projects.create("新项目", { workspaceId: "virtual-one", label: "主目录" }))
  const projectChat = value(await chats.create({ projectId: p.id }))
  const old = value(await chats.create({ workspaceId: "legacy" }))
  assert.equal(value(await chats.create({ workspaceId: "legacy" })).workspaceId, old.workspaceId)
  const competing = await Promise.all(Array.from({ length: 2 }, () => chats.create({ workspaceId: "scratch", privateWorkspace: true })))
  assert.deepEqual(competing.map(r => r.code).sort(), [0, 409])
  assert.equal((await chats.create({ workspaceId: "scratch" })).code, 409)
  assert.equal((await chats.create({ workspaceId: "legacy", privateWorkspace: true })).code, 409)
  assert.equal((await chats.create({ projectId: p.id, workspaceId: "scratch" })).code, 400)
  assert.equal((await chats.create({ projectId: "unknown" })).code, 404)
  value(await projects.archive(p.id))
  assert.equal((await chats.create({ projectId: p.id })).code, 403)
  const reloaded = new ChatSessionManager(store, sessions, undefined, [], undefined, projects)
  assert.equal(value(await reloaded.get(projectChat.id))?.projectId, p.id)
  assert.equal(value(await reloaded.get(old.id))?.projectId, undefined)
  assert.ok(value(await reloaded.isWorkspaceAssigned("scratch")))
})

test("a task snapshots roots before generation and cannot regain write permission by refreshing an approval", async () => {
  const store = new MemoryStorage(), sessions = new MemorySessions(), projects = new ProjectManager(store)
  const p = value(await projects.create("项目", { workspaceId: "main", label: "主目录" }))
  const writable = value(await projects.attach(p.id, { workspaceId: "extra", label: "附加目录", mode: "read-write" })).roots[1]
  const main = new StorageWorkspaceFiles(store, "main"), extra = new StorageWorkspaceFiles(store, "extra")
  const files = (id: string) => id === "main" ? main : extra
  const grants = new Map<string, Grant>([["list_roots", "resident"], ["write_file", { visibility: "resident", permission: "ask" }]])
  let snapshots = 0
  function open(generate: LLMAdapter["generate"]) {
    const smith = new Smith({ sessions, currentModel: () => ({ adapter: { generate }, supportsTools: true,
      model: { modelName: "test", providerId: "local" }, budget: { window: 9000, reserve: 100, count: () => 10 } }) })
    value(registerProjectFileTools(smith.registry, projects, p.id, files, { approvalScope: "db:" + p.id }))
    return smith.open({ sessionId: "chat", systemPrompt: "", grants, captureToolScope: () => {
      snapshots++
      return projects.snapshot(p.id)
    } })
  }
  let turn = 0
  const first = open(async request => {
    if (turn++ === 0) {
      value(await projects.attach(p.id, { workspaceId: "late", label: "稍后添加", mode: "read-only" }))
      return success({ role: "assistant", content: "", calls: [{ id: "roots", name: "list_roots", args: {} }] })
    }
    const receipt = request.messages.at(-1)
    assert.ok(receipt?.role === "tool")
    assert.doesNotMatch(JSON.stringify(receipt.result), /稍后添加/)
    return success({ role: "assistant", content: "", calls: [{ id: "write", name: "write_file",
      args: { path: "same.md", rootId: writable.id, text: "pending" } }] })
  })
  const pending = value(await first.run("预览写入"))
  assert.ok(pending.status === "waiting_approval")
  value(await projects.updateRoot(p.id, writable.id, { mode: "read-only" }))
  value(await projects.updateRoot(p.id, writable.id, { mode: "read-write" }))
  const reopened = open(async () => success({ role: "assistant", content: "完成" }))
  value(await reopened.approvals.approve(pending.pending.approvalId))
  assert.equal(snapshots, 1)
  assert.equal((await extra.readText("same.md", signal)).code, 404)
  const receipt = value(await sessions.load("chat"))!.history.find(m => m.role === "tool" && m.callId === "write")
  assert.ok(receipt?.role === "tool" && receipt.result.code === 403)
  value(await reopened.run("下一任务"))
  assert.equal(snapshots, 2)
})
