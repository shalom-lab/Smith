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
  const attachedId = added.roots[1].id
  assert.notEqual(attachedId, project.primaryRootId)
  assert.deepEqual(value(await projects.listRoots(firstTask)), project.roots)
  assert.equal((await projects.attach(project.id, { workspaceId: "other-handle", label: "别名", mode: "read-write" })).code, 409)
  assert.equal((await projects.detach(project.id, project.primaryRootId)).code, 400)
  assert.equal((await projects.updateRoot(project.id, project.primaryRootId, { mode: "read-only" })).code, 400)
  const secondTask = value(await projects.snapshot(project.id))
  value(await projects.updateRoot(project.id, attachedId, { label: "参考资料" }))
  assert.equal(value(await projects.listRoots(secondTask))[1].label, "参考资料")
  const reopened = new ProjectManager(storage)
  value(await reopened.updateRoot(project.id, attachedId, { mode: "read-write" }))
  const identify = async (root: { workspaceId: string }) => success(root.workspaceId)
  assert.equal(value(await reopened.withRoot(secondTask, void 0, "write", identify)), "primary-handle")
  assert.equal(value(await reopened.withRoot(secondTask, attachedId, "read", identify)), "other-handle")
  assert.equal((await reopened.withRoot(secondTask, attachedId, "write", identify)).code, 403)
  const writeTask = value(await reopened.snapshot(project.id))
  assert.equal(value(await projects.withRoot(writeTask, attachedId, "write", identify)), "other-handle")
  value(await reopened.updateRoot(project.id, attachedId, { mode: "read-only" }))
  value(await reopened.updateRoot(project.id, attachedId, { mode: "read-write" }))
  assert.equal((await projects.withRoot(writeTask, attachedId, "write", identify)).code, 403)
  value(await projects.detach(project.id, attachedId))
  const readded = value(await reopened.attach(project.id, { workspaceId: "other-handle", label: "参考资料", mode: "read-write" }))
  assert.notEqual(readded.roots[1].id, attachedId)
  assert.deepEqual(value(await reopened.listRoots(writeTask)), project.roots)
  assert.equal((await reopened.withRoot(writeTask, readded.roots[1].id, "read", identify)).code, 403)
  assert.equal((await reopened.withRoot(value(await reopened.snapshot(project.id)), attachedId, "read", identify)).code, 403)
  assert.equal((await reopened.listRoots({ id: project.id, version: Number.MAX_SAFE_INTEGER })).code, 403)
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
  const writing = projects.withRoot(scope, undefined, "write", async root => {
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
  assert.equal(value(await projects.get(first.id)).primaryRootId, first.primaryRootId)
  assert.equal(value(await storage.get(first.roots[0].workspaceId)), "本地文件")
  assert.equal((await projects.snapshot(first.id)).code, 403)
  assert.equal((await projects.withRoot(scope, undefined, "read", async () => success("unexpected"))).code, 403)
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
  const listed = projects.listRoots(selection)
  selection.version++
  assert.deepEqual(value(await listed), first.roots)
  const next = value(await projects.snapshot(second.id))
  const read = () => projects.withRoot(selection, undefined, "read", async root => success(root.workspaceId))
  const firstRead = read()
  Object.assign(selection, next)
  const secondRead = read()
  assert.equal(value(await firstRead), "first")
  assert.equal(value(await secondRead), "second")
})
