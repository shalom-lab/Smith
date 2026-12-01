import assert from "node:assert/strict"
import test from "node:test"
import { EventBus, MemoryStorage, StorageWorkspaceFiles, withWorkspaceEvents, type AgentEvent } from "../src/index.js"

test("workspace change notifications identify only the committed workspace and preserve driver semantics", async () => {
  const driver = new StorageWorkspaceFiles(new MemoryStorage(), "drafts")
  const bus = new EventBus(), seen: AgentEvent[] = []
  bus.subscribe(event => seen.push(event))
  const files = withWorkspaceEvents(driver, "drafts", bus)
  const signal = new AbortController().signal
  const written = await files.writeText("work.md", "private article", null, signal)
  assert.ok(written.ok)
  assert.equal((await files.writeText("work.md", "stale", null, signal)).code, 409)
  assert.equal((await files.readText("work.md", signal)).data?.text, "private article")
  assert.equal((await files.listDirectory!("", signal)).data?.[0]?.path, "work.md")
  assert.deepEqual(seen, [{ type: "workspace_files_changed", workspaceId: "drafts", detail: "工作区文件已更新" }])
  const unlisted = withWorkspaceEvents({ readText: files.readText, writeText: files.writeText }, "elsewhere",
    { emit() { throw new Error("offline listener") } })
  assert.equal(unlisted.listDirectory, undefined)
  assert.ok((await unlisted.writeText("work.md", "next", written.data.revision, signal)).ok)
})
