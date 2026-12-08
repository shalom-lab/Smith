import assert from "node:assert/strict"
import test from "node:test"
import { MemorySessions, MemoryStorage, ProjectManager, SessionManager, StoredProjects,
  StoredSessionDirectory, StoredWorkspaces, WorkspaceManager, type Result } from "../src/kernel/index.js"

function value<T>(result: Result<T>): T { assert.ok(result.ok, result.msg); return result.data }

test("workspace records survive restart; lists omit bindings and changes preserve workspace identity", async () => {
  const storage = new MemoryStorage()
  const record = { id: "notes", name: "笔记", binding: { folder: "notes" } }
  const reopen = () => new WorkspaceManager(new StoredWorkspaces(storage))
  const writes = await Promise.all([reopen().add(record), reopen().add(record)])
  assert.deepEqual(writes.map(r => r.code).sort(), [0, 409])
  assert.equal((await reopen().add({ ...record, binding: "other" })).code, 409)
  assert.deepEqual(value(await reopen().get(record.id)), record)
  assert.deepEqual(value(await reopen().list()), [{ id: "notes", name: "笔记" }])
  assert.equal(value(await reopen().get("missing")), null)
  assert.equal((await reopen().update(record.id, { name: "  " })).code, 400)
  value(await reopen().update(record.id, { name: "  我的笔记  " }))
  assert.deepEqual(value(await reopen().get(record.id)), { ...record, name: "我的笔记" })
  assert.deepEqual(value(await reopen().list()), [{ id: "notes", name: "我的笔记" }])
  const [removed, rename] = await Promise.all([reopen().delete(record.id), reopen().update(record.id, { name: "其他名称" })])
  value(removed)
  assert.ok(rename.ok || rename.code === 404)
  assert.deepEqual(value(await reopen().list()), [])
  assert.equal(value(await reopen().get(record.id)), null)
  assert.equal((await reopen().update(record.id, { name: "不存在" })).code, 404)
  assert.equal((await reopen().delete(record.id)).code, 404)
})

test("session and project managers use injected stores; archiving a project preserves sessions and workspace registrations", async () => {
  const storage = new MemoryStorage(), sessions = new MemorySessions()
  const workspaces = new StoredWorkspaces(storage)
  value(await workspaces.add({ id: "drafts", name: "草稿", binding: "drafts" }))
  const projects = new ProjectManager(new StoredProjects(storage))
  const project = value(await projects.create("书", { workspaceId: "drafts", label: "书稿" }))
  const directory = new StoredSessionDirectory(storage, sessions.ownership)
  const chats = new SessionManager(directory, sessions, undefined, [], undefined, projects)
  const chat = value(await chats.create({ projectId: project.id }))
  value(await projects.archive(project.id))
  assert.equal((await chats.create({ projectId: project.id })).code, 403)
  assert.equal(value(await chats.get(chat.id))?.projectId, project.id)
  assert.equal(value(await workspaces.get("drafts"))?.name, "草稿")
})
