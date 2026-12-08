import assert from "node:assert/strict"
import test from "node:test"
import type { Result } from "../src/kernel/result.js"
import { MemoryStorage } from "../src/kernel/storage/storage.js"
import { ToolRegistry, type ExecutionScope, type Grant } from "../src/kernel/tools/registry.js"
import { registerProjectFileTools } from "../src/workspace/tools.js"
import { ProjectManager } from "../src/project/manager.js"
import { StorageWorkspaceFiles } from "../src/adapters/browser/storage-workspace.js"

const signal = new AbortController().signal
const args = { path: "docs/outline.md", text: "draft" }
const grants = new Map<string, Grant>([["list_mounts", "resident"], ["list_files", "resident"],
  ["read_file", "resident"], ["write_file", { visibility: "resident", permission: "ask" }],
  ["edit_file", { visibility: "resident", permission: "ask" }]])

function value<T>(result: Result<T>) {
  assert.ok(result.ok, result.msg)
  return result.data
}

async function setup() {
  const storage = new MemoryStorage(), projects = new ProjectManager(storage)
  const project = value(await projects.create("Writing", { workspaceId: "desk", label: "Drafts" }))
  const files = (id: string) => new StorageWorkspaceFiles(storage, id)
  const open = () => {
    const registry = new ToolRegistry()
    value(registerProjectFileTools(registry, projects, project.id, files, { approvalScope: "writing-host" }))
    return registry.scope(grants)
  }
  const task = async (executionId: string): Promise<ExecutionScope> => ({ sessionId: "writing-chat", executionId,
    toolScope: value(await projects.snapshot(project.id)) })
  return { projects, project, files, open, task }
}

test("project file tools resolve paths within task-authorized roots and expose stable directory IDs", async () => {
  const { projects, project, files, open, task } = await setup()
  const first = await task("first")
  const attached = value(await projects.attach(project.id, { workspaceId: "references", label: "Refs", mode: "read-only" }))
  const otherId = attached.workspaces.find(root => root.workspaceId === "references")!.id
  const second = await task("second")
  const tools = open()
  for (const id of ["desk", "references"]) value(await files(id).writeText(args.path, id, null, signal))
  const run = (execution: ExecutionScope, name: string, input: object) =>
    tools.execute(name, input, [], signal, undefined, undefined, execution)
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
  assert.equal((await tools.prepare("write_file", { ...args, mountId: otherId }, [], signal, undefined, second)).ok, false)
  assert.equal((await tools.execute("list_mounts", {}, [], signal)).code, 403)
  assert.equal((await run({ ...second, toolScope: { id: "elsewhere", version: 1 } }, "read_file", { path: args.path })).code, 403)
})

test("saved project file approvals survive a rename and cannot cross roots, revocations or reattachment", async () => {
  const { projects, project, files, open, task } = await setup()
  const attached = value(await projects.attach(project.id, { workspaceId: "reviews", label: "Reviews", mode: "read-write" }))
  const otherId = attached.workspaces.find(root => root.workspaceId === "reviews")!.id
  const execution = await task("first")
  const input = { ...args, mountId: otherId }
  const prepare = (input: object) => open().prepare("write_file", input, [], signal, undefined, execution)
  const commit = (input: object, token: string) => open().executeApproved("write_file", input, token, [], signal,
    undefined, undefined, execution)
  const original = value(await prepare(input))
  assert.equal((await commit({ ...args, rootId: otherId }, original.preconditionToken)).ok, false)
  assert.match(original.preview, /Reviews/)
  assert.ok(original.preview.includes(otherId))
  assert.equal((await commit(args, original.preconditionToken)).code, 409)
  assert.equal((await files("desk").readText(args.path, signal)).code, 404)
  value(await projects.updateMount(project.id, otherId, { label: "Reviews 2026" }))
  value(await commit(input, original.preconditionToken))
  assert.equal(value(await files("reviews").readText(args.path, signal)).text, "draft")

  const edit = { ...input, text: "new content" }
  const pending = value(await prepare(edit))
  value(await projects.updateMount(project.id, otherId, { mode: "read-only" }))
  assert.equal((await commit(edit, pending.preconditionToken)).ok, false)
  value(await projects.updateMount(project.id, otherId, { mode: "read-write" }))
  assert.equal((await commit(edit, pending.preconditionToken)).ok, false)
  value(await projects.detach(project.id, otherId))
  const again = value(await projects.attach(project.id, { workspaceId: "reviews", label: "Reviews 2026", mode: "read-write" }))
  const newId = again.workspaces.find(root => root.workspaceId === "reviews")!.id
  assert.notEqual(newId, otherId)
  for (const mountId of [newId, otherId]) assert.equal((await commit({ ...edit, mountId }, pending.preconditionToken)).ok, false)
  assert.equal(value(await files("reviews").readText(args.path, signal)).text, "draft")
})

test("edit_file rejects another root's approval and a downgraded root after restart", async () => {
  const { projects, project, files, open, task } = await setup()
  const attached = value(await projects.attach(project.id, { workspaceId: "notes", label: "Notes", mode: "read-write" }))
  const mountId = attached.workspaces[1].id
  for (const id of ["desk", "notes"]) value(await files(id).writeText(args.path, "one two three", null, signal))
  const { revision } = value(await files("notes").readText(args.path, signal))
  const execution = await task("edit")
  const input = { path: args.path, mountId, oldText: "two", newText: "changed", expectedRevision: revision }
  const preview = value(await open().prepare("edit_file", input, [], signal, undefined, execution))
  assert.ok(preview.preview.includes(mountId))
  const commit = (change: object) => open().executeApproved("edit_file", change, preview.preconditionToken, [], signal,
    undefined, undefined, execution)
  assert.equal((await commit({ ...input, mountId: project.workspaces[0].id })).code, 409)
  value(await projects.updateMount(project.id, mountId, { mode: "read-only" }))
  assert.equal((await commit(input)).code, 403)
  assert.equal(value(await files("notes").readText(args.path, signal)).text, "one two three")
  assert.equal(value(await files("desk").readText(args.path, signal)).text, "one two three")
})
