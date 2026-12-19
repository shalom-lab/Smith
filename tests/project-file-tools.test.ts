import assert from "node:assert/strict"
import test from "node:test"
import type { Result } from "../src/kernel/result.js"
import { MemoryStorage } from "../src/kernel/storage/storage.js"
import { projectFileTools } from "../src/project/tools.js"
import { ProjectManager } from "../src/project/manager.js"
import { StorageWorkspaceFiles } from "../src/adapters/browser/storage-workspace.js"
import type { DispatchResult, TaskScope, ToolGrantRules } from "../src/index.js"
import { toolbox } from "./fixtures/runtime.js"

const signal = new AbortController().signal
const args = { path: "docs/outline.md", text: "draft" }
const ask = { visibility: "resident", permission: "ask" } as const
const grants: ToolGrantRules = { tools: { list_mounts: "resident", list_files: "resident", read_file: "resident",
  write_file: ask, edit_file: ask } }

function value<T>(result: Result<T>) {
  assert.ok(result.ok, result.msg)
  return result.data
}
/** 分发结果的简写：成功为 0，失败为错误码，需要（重新）审批为 "approval"。 */
const status = (result: DispatchResult) => result.kind === "done" ? result.result.code : result.kind

async function setup() {
  const storage = new MemoryStorage(), projects = new ProjectManager(storage)
  const project = value(await projects.create("Writing", { workspaceId: "desk", label: "Drafts" }))
  const files = (id: string) => new StorageWorkspaceFiles(storage, id)
  /** 每次创建新的注册表，相当于宿主重启后重新注册。 */
  const open = () => toolbox(projectFileTools(projects, project.id, files), grants)
  const task = async (taskId: string): Promise<TaskScope> => ({ sessionId: "writing-chat", taskId,
    toolScope: value(await projects.snapshot(project.id)) })
  async function prepare(name: string, input: object, scope: TaskScope) {
    const result = await open().dispatch(name, input, { task: scope })
    assert.ok(result.kind === "approval", "应先给出预览")
    return result.preview
  }
  const commit = (name: string, input: object, token: string, scope: TaskScope) =>
    open().dispatch(name, input, { task: scope, approvedToken: token })
  return { projects, project, files, open, task, prepare, commit }
}

test("project file tools resolve paths within task-authorized roots and expose stable directory IDs", async () => {
  const { projects, project, files, open, task } = await setup()
  const first = await task("first")
  const attached = value(await projects.attach(project.id, { workspaceId: "references", label: "Refs", mode: "read-only" }))
  const otherId = attached.workspaces.find(root => root.workspaceId === "references")!.id
  const second = await task("second")
  const tools = open()
  for (const id of ["desk", "references"]) value(await files(id).writeText(args.path, id, null, signal))
  const run = (scope: TaskScope, name: string, input: object) => tools.call(name, input, { task: scope })
  const firstMounts = value(await run(first, "list_mounts", {})) as { items: { mountId: string }[] }
  assert.deepEqual(firstMounts.items.map(root => root.mountId), [project.workspaces[0].id])
  assert.equal((await run(first, "read_file", { mountId: otherId, path: args.path })).ok, false)
  const page = value(await run(second, "list_mounts", { limit: 1 })) as { primaryMountId: string; nextCursor: string }
  assert.equal(page.primaryMountId, project.workspaces[0].id)
  assert.ok(page.nextCursor)
  const next = value(await run(second, "list_mounts", { cursor: page.nextCursor })) as { items: unknown[] }
  assert.equal(next.items.length, 1)
  const read = (input: object) => run(second, "read_file", { path: args.path, ...input })
  assert.equal((value(await read({})) as { text: string }).text, "desk")
  assert.equal((value(await read({ mountId: otherId })) as { text: string }).text, "references")
  assert.equal((await read({ rootId: otherId })).ok, false, "an obsolete selector must never fall back to the default workspace")
  assert.deepEqual(value(await run(second, "list_files", { directory: "docs", mountId: otherId })), {
    mountId: otherId, items: [{ path: args.path, kind: "file" }], hasMore: false })
  assert.equal(status(await tools.dispatch("write_file", { ...args, mountId: otherId }, { task: second })), 403)
  assert.equal((await tools.call("list_mounts", {})).code, 403)
  assert.equal((await run({ ...second, toolScope: { id: "elsewhere", version: 1 } }, "read_file", { path: args.path })).code, 403)
})

test("saved project file approvals survive a rename and cannot cross roots, revocations or reattachment", async () => {
  const { projects, project, files, task, prepare: preview, commit: approve } = await setup()
  const attached = value(await projects.attach(project.id, { workspaceId: "reviews", label: "Reviews", mode: "read-write" }))
  const otherId = attached.workspaces.find(root => root.workspaceId === "reviews")!.id
  const execution = await task("first")
  const input = { ...args, mountId: otherId }
  const prepare = (input: object) => preview("write_file", input, execution)
  const commit = async (input: object, token: string) => status(await approve("write_file", input, token, execution))
  const original = await prepare(input)
  assert.equal(await commit({ ...args, rootId: otherId }, original.token), 400)
  assert.match(original.preview, /Reviews/)
  assert.ok(original.preview.includes(otherId))
  assert.equal(await commit(args, original.token), "approval", "目标不同时应重新预览，而不是写入")
  assert.equal((await files("desk").readText(args.path, signal)).code, 404)
  value(await projects.updateMount(project.id, otherId, { label: "Reviews 2026" }))
  assert.equal(await commit(input, original.token), 0)
  assert.equal(value(await files("reviews").readText(args.path, signal)).text, "draft")

  const edit = { ...input, text: "new content" }
  const pending = await prepare(edit)
  value(await projects.updateMount(project.id, otherId, { mode: "read-only" }))
  assert.equal(await commit(edit, pending.token), 403)
  value(await projects.updateMount(project.id, otherId, { mode: "read-write" }))
  assert.equal(await commit(edit, pending.token), 403, "授权范围变化后旧任务不能恢复写权限")
  value(await projects.detach(project.id, otherId))
  const again = value(await projects.attach(project.id, { workspaceId: "reviews", label: "Reviews 2026", mode: "read-write" }))
  const newId = again.workspaces.find(root => root.workspaceId === "reviews")!.id
  assert.notEqual(newId, otherId)
  for (const mountId of [newId, otherId]) assert.equal(await commit({ ...edit, mountId }, pending.token), 403)
  assert.equal(value(await files("reviews").readText(args.path, signal)).text, "draft")
})

test("edit_file rejects another root's approval and a downgraded root after restart", async () => {
  const { projects, project, files, task, prepare, commit: approve } = await setup()
  const attached = value(await projects.attach(project.id, { workspaceId: "notes", label: "Notes", mode: "read-write" }))
  const mountId = attached.workspaces[1].id
  for (const id of ["desk", "notes"]) value(await files(id).writeText(args.path, "one two three", null, signal))
  const { revision } = value(await files("notes").readText(args.path, signal))
  const execution = await task("edit")
  const input = { path: args.path, mountId, oldText: "two", newText: "changed", expectedRevision: revision }
  const preview = await prepare("edit_file", input, execution)
  assert.ok(preview.preview.includes(mountId))
  const commit = async (change: object) => status(await approve("edit_file", change, preview.token, execution))
  assert.equal(await commit({ ...input, mountId: project.workspaces[0].id }), 409, "重新预览时另一目录的版本不符")
  value(await projects.updateMount(project.id, mountId, { mode: "read-only" }))
  assert.equal(await commit(input), 403)
  assert.equal(value(await files("notes").readText(args.path, signal)).text, "one two three")
  assert.equal(value(await files("desk").readText(args.path, signal)).text, "one two three")
})
