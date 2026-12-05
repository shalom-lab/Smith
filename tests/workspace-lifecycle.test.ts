import assert from "node:assert/strict"
import test from "node:test"
import { MemoryStorage, MemorySessions, SessionManager, StoredSessionDirectory, ProjectManager, success, failure, type Result } from "../src/index.js"

function value<T>(result: Result<T>): T { assert.ok(result.ok, result.msg); return result.data }

test("failed final session cleanup stays visible and resumes without retaining a phantom reference", async () => {
  const storage = new MemoryStorage(), sessions = new MemorySessions()
  const directory = new StoredSessionDirectory(storage, sessions.ownership)
  const chats = new SessionManager(directory, sessions)
  const chat = value(await chats.create({ workspaces: [{ workspaceId: "notes", label: "Notes", mode: "read-write" }] }))
  const set = storage.set.bind(storage)
  let fail = true
  storage.set = (key, data) => key === "smith:session-directory" && Array.isArray(data) && data.length === 0 && fail
    ? Promise.resolve(failure("directory unavailable")) : set(key, data)
  assert.equal((await chats.delete(chat.id)).ok, false)
  assert.equal(value(await sessions.load(chat.id)), null)
  assert.equal(value(await chats.list())[0].deleting, true)
  fail = false
  assert.deepEqual(value(await chats.list()), [])
  assert.deepEqual(value(await directory.read()), [])
})

test("projects can be empty, read-only, restored and deleted after their sessions are moved", async () => {
  const storage = new MemoryStorage(), sessions = new MemorySessions()
  const directory = new StoredSessionDirectory(storage, sessions.ownership)
  const projects = new ProjectManager(storage, sessions.ownership, undefined, directory)
  const chats = new SessionManager(directory, sessions, undefined, [], undefined, projects)
  const project = value(await projects.create("Chat only"))
  assert.deepEqual(project.workspaces, [])
  assert.equal(project.defaultMountId, null)
  const chat = value(await chats.create({ projectId: project.id }))
  const emptyScope = value(await chats.workspaces.snapshot(chat.id))
  assert.equal((await chats.workspaces.withMount(emptyScope, undefined, "read", async () => success(true))).code, 403)
  const attached = value(await projects.attach(project.id, { workspaceId: "docs", label: "Docs", mode: "read-only" })).workspaces[0]
  value(await projects.setDefaultMount(project.id, attached.id))
  const scope = value(await chats.workspaces.snapshot(chat.id))
  assert.equal(value(await chats.workspaces.withMount(scope, undefined, "read", async m => success(m.workspaceId))), "docs")
  assert.equal((await chats.workspaces.withMount(scope, undefined, "write", async () => success(true))).code, 403)
  value(await projects.archive(project.id))
  value(await projects.restore(project.id))
  assert.equal((await chats.workspaces.withMount(scope, undefined, "read", async () => success(true))).code, 403)
  value(await projects.archive(project.id))
  value(await projects.detach(project.id, attached.id))
  assert.deepEqual(value(await projects.get(project.id)).workspaces, [])
  assert.equal((await projects.delete(project.id)).code, 409)
  value(await chats.setProject(chat.id, null))
  value(await projects.delete(project.id))
  assert.equal((await projects.get(project.id)).code, 404)
  assert.ok(value(await chats.get(chat.id)))
})

test("changing defaults cannot redirect running tasks and removing a default leaves no implicit replacement", async () => {
  const projects = new ProjectManager(new MemoryStorage())
  const project = value(await projects.create("Book", { workspaceId: "a", label: "A" }))
  const scope = value(await projects.snapshot(project.id))
  const b = value(await projects.attach(project.id, { workspaceId: "b", label: "B", mode: "read-write" })).workspaces[1]
  value(await projects.setDefaultMount(project.id, b.id))
  assert.equal(value(await projects.withMount(scope, undefined, "write", async m => success(m.workspaceId))), "a")
  value(await projects.detach(project.id, project.workspaces[0].id))
  assert.equal((await projects.withMount(scope, undefined, "write", async () => success(true))).code, 403)
  value(await projects.updateMount(project.id, b.id, { mode: "read-only" }))
  value(await projects.detach(project.id, b.id))
  assert.equal(value(await projects.snapshot(project.id)).defaultMountId, null)
})

test("direct permission edits revoke old tasks, including upgrades, and archived sessions can release direct links", async () => {
  const storage = new MemoryStorage(), sessions = new MemorySessions(), projects = new ProjectManager(storage, sessions.ownership)
  const chats = new SessionManager(storage, sessions, undefined, [], undefined, projects)
  const project = value(await projects.create("Group"))
  const chat = value(await chats.create({ projectId: project.id, workspaces: [{ workspaceId: "notes", label: "Notes", mode: "read-only" }] }))
  const mount = chat.workspaces[0], old = value(await chats.workspaces.snapshot(chat.id))
  const updated = value(await chats.workspaces.update(chat.id, mount.id, { mode: "read-write" }))
  assert.notEqual(updated.id, mount.id)
  assert.equal((await chats.workspaces.withMount(old, updated.id, "write", async () => success(true))).code, 403)
  assert.equal(value(await chats.workspaces.withMount(value(await chats.workspaces.snapshot(chat.id)), updated.id, "write", async () => success(true))), true)
  const beforeArchive = value(await chats.workspaces.snapshot(chat.id))
  value(await projects.archive(project.id))
  value(await projects.restore(project.id))
  assert.equal((await chats.workspaces.withMount(beforeArchive, updated.id, "write", async () => success(true))).code, 403)
  value(await projects.archive(project.id))
  value(await chats.workspaces.detach(chat.id, updated.id))
  assert.deepEqual(value(await chats.get(chat.id))!.workspaces, [])
})
