import assert from "node:assert/strict"
import test from "node:test"
import { EventBus } from "../src/core/events.js"
import { success, type Result } from "../src/core/result.js"
import { MemoryStorage } from "../src/storage/storage.js"
import { ProjectManager } from "../src/workspace/projects.js"

function value<T>(result: Result<T>): T {
  assert.ok(result.ok, result.msg)
  return result.data
}

test("project roots have stable identities, survive reopening and never retarget old tasks", async () => {
  const storage = new MemoryStorage(), projects = new ProjectManager(storage)
  const project = value(await projects.create("写作", { workspaceId: "primary-handle", label: "资料" }))
  const firstTask = value(await projects.snapshot(project.id))
  const added = value(await projects.attach(project.id, { workspaceId: "other-handle", label: "资料", mode: "read-only" }))
  const attachedId = added.workspaces[1].id
  assert.notEqual(attachedId, project.workspaces[0].id)
  assert.deepEqual(value(await projects.listMounts(firstTask)), project.workspaces)
  assert.equal((await projects.attach(project.id, { workspaceId: "other-handle", label: "别名", mode: "read-write" })).code, 409)
  assert.equal((await projects.detach(project.id, project.workspaces[0].id)).code, 400)
  assert.equal((await projects.updateMount(project.id, project.workspaces[0].id, { mode: "read-only" })).code, 400)
  const secondTask = value(await projects.snapshot(project.id))
  value(await projects.updateMount(project.id, attachedId, { label: "参考资料" }))
  assert.equal(value(await projects.listMounts(secondTask))[1].label, "参考资料")
  const reopened = new ProjectManager(storage)
  value(await reopened.updateMount(project.id, attachedId, { mode: "read-write" }))
  const identify = async (root: { workspaceId: string }) => success(root.workspaceId)
  assert.equal(value(await reopened.withMount(secondTask, void 0, "write", identify)), "primary-handle")
  assert.equal(value(await reopened.withMount(secondTask, attachedId, "read", identify)), "other-handle")
  assert.equal((await reopened.withMount(secondTask, attachedId, "write", identify)).code, 403)
  const writeTask = value(await reopened.snapshot(project.id))
  assert.equal(value(await projects.withMount(writeTask, attachedId, "write", identify)), "other-handle")
  value(await reopened.updateMount(project.id, attachedId, { mode: "read-only" }))
  value(await reopened.updateMount(project.id, attachedId, { mode: "read-write" }))
  assert.equal((await projects.withMount(writeTask, attachedId, "write", identify)).code, 403)
  value(await projects.detach(project.id, attachedId))
  const readded = value(await reopened.attach(project.id, { workspaceId: "other-handle", label: "参考资料", mode: "read-write" }))
  assert.notEqual(readded.workspaces[1].id, attachedId)
  assert.deepEqual(value(await reopened.listMounts(writeTask)), project.workspaces)
  assert.equal((await reopened.withMount(writeTask, readded.workspaces[1].id, "read", identify)).code, 403)
  assert.equal((await reopened.withMount(value(await reopened.snapshot(project.id)), attachedId, "read", identify)).code, 403)
  assert.equal((await reopened.listMounts({ id: project.id, version: Number.MAX_SAFE_INTEGER })).code, 403)
})

test("previously saved project bindings reopen in order and the next edit persists workspaces", async () => {
  const storage = new MemoryStorage(), projects = new ProjectManager(storage)
  const roots = [
    { id: "drafts", workspaceId: "opfs-001", label: "书稿", mode: "read-write", attachedAt: 1, writeGrantedAt: 1 },
    { id: "refs", workspaceId: "directory-002", label: "资料", mode: "read-only", attachedAt: 2, writeGrantedAt: null }
  ]
  const record = { id: "book", name: "书", version: 2, archived: false, primaryRootId: "drafts", roots }
  value(await storage.set("smith:projects", [record]))
  const project = value(await projects.get("book"))
  assert.deepEqual(project.workspaces.map(w => w.id), ["drafts", "refs"])
  const originalTask = { id: "book", version: 1 }
  const identify = async (w: { workspaceId: string }) => success(w.workspaceId)
  assert.equal(value(await projects.withMount(originalTask, undefined, "write", identify)), "opfs-001")
  assert.equal((await projects.withMount(originalTask, "refs", "read", identify)).code, 403)
  value(await projects.rename("book", "新书"))
  assert.deepEqual(value(await storage.get("smith:projects")), [
    { id: "book", name: "新书", version: 2, archived: false, workspaces: roots }
  ])
  value(await storage.set("smith:projects", [{ ...record, primaryRootId: "refs" }]))
  assert.equal((await projects.get("book")).ok, false)
})

test("project changes serialize with authorized IO per project; archive preserves records and file data", async () => {
  const storage = new MemoryStorage(), events = new EventBus(), projects = new ProjectManager(storage, undefined, events)
  let changes = 0
  events.subscribe(event => { if (event.type === "projects_changed") changes++ })
  const create = (name: string) => projects.create(name, { workspaceId: name, label: name })
  const first = value(await create("写作")), second = value(await create("作画"))
  const scope = value(await projects.snapshot(first.id))
  const peer = new ProjectManager(storage)
  let started!: () => void, finish!: () => void
  const entered = new Promise<void>(resolve => { started = resolve })
  const delay = new Promise<void>(resolve => { finish = resolve })
  const writing = projects.withMount(scope, undefined, "write", async root => {
    started()
    await delay
    return storage.set(root.workspaceId, "本地文件")
  })
  await entered
  const archive = peer.archive(first.id)
  let archived = false
  void archive.then(() => { archived = true })
  value(await projects.rename(second.id, "另一个项目"))
  assert.equal(archived, false)
  finish()
  value(await writing)
  assert.equal(value(await archive).archived, true)
  assert.deepEqual(value(await projects.list()).map(p => p.id), [second.id])
  assert.equal(value(await projects.list(true)).length, 2)
  assert.equal(value(await projects.get(first.id)).workspaces[0].id, first.workspaces[0].id)
  assert.equal(value(await storage.get(first.workspaces[0].workspaceId)), "本地文件")
  assert.equal((await projects.snapshot(first.id)).code, 403)
  assert.equal((await projects.withMount(scope, undefined, "read", async () => success("unexpected"))).code, 403)
  assert.equal((await projects.rename(first.id, "旧项目")).code, 403)
  assert.equal((await projects.get("missing")).code, 404)
  assert.equal(changes, 3)
})

test("overlapping calls retain the project and version selected at invocation", async () => {
  const projects = new ProjectManager(new MemoryStorage())
  const first = value(await projects.create("First", { label: "Primary", workspaceId: "first" }))
  const second = value(await projects.create("Second", { label: "Primary", workspaceId: "second" }))
  const selection = { ...value(await projects.snapshot(first.id)) }
  value(await projects.attach(first.id, { label: "Reference", workspaceId: "ref", mode: "read-only" }))
  const listed = projects.listMounts(selection)
  selection.version++
  assert.deepEqual(value(await listed), first.workspaces)
  const next = value(await projects.snapshot(second.id))
  const read = () => projects.withMount(selection, undefined, "read", async root => success(root.workspaceId))
  const firstRead = read()
  Object.assign(selection, next)
  const secondRead = read()
  assert.equal(value(await firstRead), "first")
  assert.equal(value(await secondRead), "second")
})
