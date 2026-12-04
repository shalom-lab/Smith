import assert from "node:assert/strict"
import test from "node:test"
import { SessionManager, MemorySessions, MemoryStorage, ProjectManager, Smith, StorageWorkspaceFiles,
  registerSessionFileTools, ToolRegistry, StoredSessionDirectory, StoredWorkspaces, WorkspaceManager, success, type Grant, type LLMAdapter, type Result } from "../src/index.js"

const signal = new AbortController().signal
function value<T>(result: Result<T>): T {
  assert.ok(result.ok, result.msg)
  return result.data
}

test("project inheritance is live, direct links are per-session, and removing a chat preserves shared files", async () => {
  const store = new MemoryStorage(), sessions = new MemorySessions()
  const projects = new ProjectManager(store, sessions.ownership)
  const catalog = new WorkspaceManager(new StoredWorkspaces(store))
  const chats = new SessionManager(store, sessions, undefined, [], undefined, projects)
  const extra = { workspaceId: "notes", label: "笔记", mode: "read-write" as const }
  value(await catalog.add({ id: "notes", name: "笔记", binding: { path: "notes" } }))
  const files = new StorageWorkspaceFiles(store, "notes")
  value(await files.writeText("记录.md", "共享正文", null, signal))
  const project = value(await projects.create("写作", { workspaceId: "book", label: "书稿" }))
  value(await projects.attach(project.id, { ...extra, workspaceId: "refs", mode: "read-only" }))
  const a = value(await chats.create({ projectId: project.id, workspaces: [extra] }))
  const b = value(await chats.create({ projectId: project.id }))
  const c = value(await chats.create())
  assert.deepEqual(value(await chats.workspaces.list(c.id)), [])
  const scope = value(await chats.workspaces.snapshot(a.id))
  assert.deepEqual(value(await chats.workspaces.listMounts(scope)).map(m => [m.workspaceId, m.source]),
    [["book", "project"], ["refs", "project"], ["notes", "session"]])
  assert.deepEqual(value(await chats.workspaces.list(b.id)).map(m => m.workspaceId), ["book", "refs"])
  assert.equal((await chats.workspaces.attach(a.id, { ...extra, workspaceId: "refs" })).code, 409)
  assert.equal((await chats.create({ projectId: project.id, workspaces: [{ ...extra, workspaceId: "refs" }] })).code, 409)
  assert.equal((await chats.create({ projectId: "unknown" })).code, 404)
  value(await chats.workspaces.attach(c.id, extra))
  const old = value(await chats.workspaces.snapshot(c.id))
  const access = value(await chats.workspaces.listMounts(old))
  value(await chats.workspaces.attach(c.id, { ...extra, workspaceId: "another" }))
  assert.deepEqual(value(await chats.workspaces.listMounts(old)), access)
  value(await chats.workspaces.detach(c.id, access[0].id))
  value(await chats.workspaces.attach(c.id, extra))
  assert.equal((await chats.workspaces.withMount(old, undefined, "read", async () => success(true))).code, 403)

  value(await projects.attach(project.id, { ...extra, mode: "read-only" }))
  assert.equal((await chats.workspaces.withMount(scope, a.workspaces[0].id, "write", async () => success(true))).code, 403)
  assert.deepEqual(value(await chats.workspaces.listMounts(scope)).map(m => m.workspaceId), ["book", "refs"])
  const now = value(await chats.workspaces.list(a.id))
  assert.deepEqual(now.map(m => [m.source, m.mode]), [["project", "read-write"], ["project", "read-only"], ["project", "read-only"]])
  value(await projects.archive(project.id))
  assert.equal((await chats.workspaces.listMounts(scope)).code, 403)
  assert.equal((await chats.create({ projectId: project.id })).code, 403)
  value(await chats.delete(a.id))
  assert.equal((await chats.workspaces.list(a.id)).code, 404)
  assert.ok(value(await catalog.get("notes")))
  const reopened = new SessionManager(store, sessions, undefined, [], undefined, projects)
  const linked = value(await reopened.workspaces.list(c.id)).find(m => m.workspaceId === "notes")!
  const content = value(await reopened.workspaces.withMount(value(await reopened.workspaces.snapshot(c.id)), linked.id, "read",
    mount => new StorageWorkspaceFiles(store, mount.workspaceId).readText("记录.md", signal)))
  assert.equal(content.text, "共享正文")
})

test("existing chats join, switch and leave projects without losing their history or direct links", async () => {
  const store = new MemoryStorage(), sessions = new MemorySessions()
  const projects = new ProjectManager(store, sessions.ownership)
  const changes: string[] = []
  const chats = new SessionManager(store, sessions, undefined, [], { emit(event) {
    if (event.type === "session_project_changed") changes.push(event.sessionId)
  } }, projects)
  const a = value(await projects.create("甲", { workspaceId: "a", label: "甲目录" }))
  const b = value(await projects.create("乙", { workspaceId: "b", label: "乙目录" }))
  const link = { workspaceId: "notes", label: "笔记", mode: "read-write" as const }
  value(await projects.attach(a.id, { ...link, mode: "read-only" }))
  const chat = value(await chats.create({ workspaces: [link] }))
  value(await chats.addMessage(chat.id, { role: "user", content: "原消息" }))
  const history = value(await chats.getHistory(chat.id))
  const initial = value(await chats.workspaces.snapshot(chat.id))
  value(await chats.setProject(chat.id, a.id))
  assert.equal((await chats.workspaces.listMounts(initial)).code, 403)
  const aScope = value(await chats.workspaces.snapshot(chat.id))
  assert.deepEqual(value(await chats.workspaces.listMounts(aScope)).map(m => [m.workspaceId, m.mode]),
    [["a", "read-write"], ["notes", "read-only"]])
  assert.equal((await chats.setProject(chat.id, "missing")).code, 404)
  assert.equal((await chats.setProject(chat.id, " ")).code, 400)
  assert.equal((await chats.setProject("missing", b.id)).code, 404)
  value(await chats.setProject(chat.id, a.id))
  assert.deepEqual(value(await chats.workspaces.snapshot(chat.id)), aScope)
  value(await chats.setProject(chat.id, b.id))
  const reopened = new SessionManager(store, sessions, undefined, [], undefined, projects)
  assert.equal(value(await reopened.get(chat.id))?.projectId, b.id)
  assert.deepEqual(value(await reopened.workspaces.list(chat.id)).map(m => m.workspaceId), ["b", "notes"])
  value(await chats.setProject(chat.id, a.id))
  assert.equal((await chats.workspaces.listMounts(aScope)).code, 403, "returning to the same project cannot revive old grants")
  value(await projects.archive(a.id))
  value(await chats.setProject(chat.id, null))
  assert.equal((await chats.setProject(chat.id, a.id)).code, 403)
  assert.equal(value(await reopened.get(chat.id))?.projectId, undefined)
  assert.deepEqual(value(await reopened.workspaces.list(chat.id)), [{ ...chat.workspaces[0], source: "session" }])
  assert.deepEqual(value(await reopened.getHistory(chat.id)), history)
  assert.deepEqual(changes, Array(4).fill(chat.id))
})

test("a pending write cannot follow a chat to a project at the same version or revive on return", async () => {
  const store = new MemoryStorage(), sessions = new MemorySessions()
  const projects = new ProjectManager(store, sessions.ownership)
  const chats = new SessionManager(store, sessions, undefined, [], undefined, projects)
  const a = value(await projects.create("A", { workspaceId: "a", label: "A" }))
  const b = value(await projects.create("B", { workspaceId: "b", label: "B" }))
  const chat = value(await chats.create({ projectId: a.id }))
  const registry = new ToolRegistry()
  value(registerSessionFileTools(registry, chats.workspaces, chat.id, id => new StorageWorkspaceFiles(store, id)))
  const tools = registry.scope(new Map<string, Grant>([["write_file", { visibility: "resident", permission: "ask" }]]))
  const execution = { sessionId: chat.id, executionId: "task", toolScope: value(await chats.workspaces.snapshot(chat.id)) }
  const args = { path: "草稿.md", text: "旧任务" }
  const approval = value(await tools.prepare("write_file", args, [], signal, undefined, execution))
  for (const target of [b.id, a.id]) {
    value(await chats.setProject(chat.id, target))
    assert.equal((await tools.executeApproved("write_file", args, approval.preconditionToken, [], signal,
      undefined, undefined, execution)).code, 403)
  }
  for (const ws of ["a", "b"]) assert.equal((await new StorageWorkspaceFiles(store, ws).readText(args.path, signal)).code, 404)
})

test("session file approvals cannot follow a detached and reattached link", async () => {
  const store = new MemoryStorage(), sessions = new MemorySessions()
  const chats = new SessionManager(store, sessions)
  const link = { workspaceId: "notes", mode: "read-write" as const, label: "Notes" }
  const chat = value(await chats.create({ workspaces: [link] }))
  const registry = new ToolRegistry()
  const files = new StorageWorkspaceFiles(store, "notes")
  value(registerSessionFileTools(registry, chats.workspaces, chat.id, () => files))
  const tools = registry.scope(new Map<string, Grant>([["list_mounts", "resident"], ["write_file", { visibility: "resident", permission: "ask" }]]))
  const execution = { sessionId: chat.id, executionId: "task", toolScope: value(await chats.workspaces.snapshot(chat.id)) }
  const list = () => tools.execute("list_mounts", {}, [], signal, undefined, undefined, execution)
  assert.deepEqual(value(await list()), { primaryMountId: chat.workspaces[0].id, hasMore: false,
    items: [{ mountId: chat.workspaces[0].id, label: "Notes", mode: "read-write", source: "session" }] })
  const input = { path: "note.md", text: "pending" }
  const approval = value(await tools.prepare("write_file", input, [], signal, undefined, execution))
  value(await chats.workspaces.detach(chat.id, chat.workspaces[0].id))
  value(await chats.workspaces.attach(chat.id, link))
  assert.deepEqual(value(await list()), { items: [], hasMore: false })
  assert.equal((await tools.executeApproved("write_file", input, approval.preconditionToken, [], signal,
    undefined, undefined, execution)).code, 403)
  assert.equal((await files.readText(input.path, signal)).code, 404)
})

test("concurrent hosts serialize attachment and wait for an authorized file operation before detaching", async () => {
  const storage = new MemoryStorage(), sessions = new MemorySessions()
  const a = new SessionManager(storage, sessions), b = new SessionManager(storage, sessions)
  const { id } = value(await a.create())
  const input = { workspaceId: "book", label: "Book", mode: "read-write" as const }
  const attempts = await Promise.all([a.workspaces.attach(id, input), b.workspaces.attach(id, input)])
  assert.deepEqual(attempts.map(result => result.code).sort(), [0, 409])
  const [mount] = value(await a.workspaces.list(id))
  const scope = value(await a.workspaces.snapshot(id))
  let start!: () => void, release!: () => void
  const started = new Promise<void>(resolve => { start = resolve })
  const released = new Promise<void>(resolve => { release = resolve })
  const writing = a.workspaces.withMount(scope, mount.id, "write", async () => {
    start()
    await released
    return success(undefined)
  })
  await started
  const detach = b.workspaces.detach(id, mount.id)
  const nextWrite = b.workspaces.withMount(scope, mount.id, "write", async () => success(true))
  release()
  value(await writing)
  value(await detach)
  assert.equal((await nextWrite).code, 403)
})

test("old directory entries preserve a stable direct workspace link across reads and edits", async () => {
  const store = new MemoryStorage()
  value(await store.set("smith:session-directory", [{ id: "old", createdAt: 1, updatedAt: 1, title: "旧会话",
    workspaceId: "opfs-old", privateWorkspace: true }]))
  const directory = new StoredSessionDirectory(store)
  const original = value(await directory.read())[0]
  assert.equal(original.workspaces[0].workspaceId, "opfs-old")
  value(await directory.edit(rows => { rows[0].title = "新名称"; return success(undefined) }))
  const saved = value(await directory.read())[0]
  assert.deepEqual(saved.workspaces, original.workspaces)
  assert.equal("privateWorkspace" in saved || "workspaceId" in saved, false)
})

test("a task snapshots roots before generation and cannot regain write permission by refreshing an approval", async () => {
  const store = new MemoryStorage(), sessions = new MemorySessions(), projects = new ProjectManager(store)
  const p = value(await projects.create("项目", { workspaceId: "main", label: "主目录" }))
  const writable = value(await projects.attach(p.id, { workspaceId: "extra", label: "附加目录", mode: "read-write" })).workspaces[1]
  const chats = new SessionManager(store, sessions, undefined, [], undefined, projects)
  const chat = value(await chats.create({ projectId: p.id }))
  const main = new StorageWorkspaceFiles(store, "main"), extra = new StorageWorkspaceFiles(store, "extra")
  const files = (id: string) => id === "main" ? main : extra
  const grants = new Map<string, Grant>([["list_mounts", "resident"], ["write_file", { visibility: "resident", permission: "ask" }]])
  let snapshots = 0
  function open(generate: LLMAdapter["generate"]) {
    const smith = new Smith({ sessions, currentModel: () => ({ adapter: { generate }, supportsTools: true,
      model: { modelName: "test", providerId: "local" }, budget: { window: 9000, reserve: 100, count: () => 10 } }) })
    value(registerSessionFileTools(smith.registry, chats.workspaces, chat.id, files, { approvalScope: "db:" + p.id }))
    return smith.open({ sessionId: chat.id, systemPrompt: "", grants, captureToolScope: () => {
      snapshots++
      return chats.workspaces.snapshot(chat.id)
    } })
  }
  let turn = 0
  const first = open(async request => {
    if (turn++ === 0) {
      value(await projects.attach(p.id, { workspaceId: "late", label: "稍后添加", mode: "read-only" }))
      return success({ role: "assistant", content: "", calls: [{ id: "roots", name: "list_mounts", args: {} }] })
    }
    const receipt = request.messages.at(-1)
    assert.ok(receipt?.role === "tool")
    assert.doesNotMatch(JSON.stringify(receipt.result), /稍后添加/)
    return success({ role: "assistant", content: "", calls: [{ id: "write", name: "write_file",
      args: { path: "same.md", mountId: writable.id, text: "pending" } }] })
  })
  const pending = value(await first.run("预览写入"))
  assert.ok(pending.status === "waiting_approval")
  value(await projects.updateMount(p.id, writable.id, { mode: "read-only" }))
  value(await projects.updateMount(p.id, writable.id, { mode: "read-write" }))
  const reopened = open(async () => success({ role: "assistant", content: "完成" }))
  value(await reopened.approvals.approve(pending.pending.approvalId))
  assert.equal(snapshots, 1)
  assert.equal((await extra.readText("same.md", signal)).code, 404)
  const receipt = value(await sessions.load(chat.id))!.history.find(m => m.role === "tool" && m.callId === "write")
  assert.ok(receipt?.role === "tool" && receipt.result.code === 403)
  value(await reopened.run("下一任务"))
  assert.equal(snapshots, 2)
})
