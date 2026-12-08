import { PromptManager } from "../src/host/config/prompts.js"
import { failure, success, type Result } from "../src/kernel/result.js"
import { SessionManager, countConversationProgress } from "../src/session/manager.js"
import { MemoryOwnership } from "../src/kernel/session/ownership.js"
import { StoredSessions } from "../src/session/store.js"
import { BrowserSessions } from "../src/adapters/browser/sessions.js"
import { MemoryStorage, type JsonValue } from "../src/kernel/storage/storage.js"
import { Smith } from "../src/smith.js"
import { Catalog } from "../src/kernel/storage/catalog.js"
import { z } from "zod"

function assert(value: unknown, message: string): asserts value { if (!value) throw new Error(message) }
function data<T>(result: Result<T>) { if (!result.ok) throw new Error(result.msg); return result.data }
const progress = countConversationProgress([
  { role: "user", content: "start" }, { role: "user", content: "also check this", steer: true },
  { role: "assistant", content: "", calls: ["a", "b"].map(id => ({ id, name: "read", args: {} })) },
  { role: "tool", callId: "a", result: success("A") }, { role: "tool", callId: "b", result: success("B") },
  { role: "assistant", content: "done" }, { role: "user", content: "next" }
])
assert(progress.turns === 2 && progress.steps === 2, "补充输入和并行工具返回不能重复计数")

class FailingStorage extends MemoryStorage {
  failNext = false
  override async set(key: string, value: JsonValue) {
    if (this.failNext) { this.failNext = false; return failure("test write error") }
    return super.set(key, value)
  }
}
const directory = new FailingStorage()
const storage = new FailingStorage()
const sessions = new StoredSessions(storage, undefined, new MemoryOwnership())
const prompts = new PromptManager(directory)
const manager = new SessionManager(directory, sessions, prompts)
const prompt = data(await prompts.create({ name: "P", content: "initial", isDefault: true }))
const meta = data(await manager.create({ title: "session", providerId: "test", modelName: "m", workspaces: [{ workspaceId: "project-A", label: "A", mode: "read-write" }] }))
const id = meta.id
assert(data(await new SessionManager(directory, sessions).get(id))?.workspaces[0]?.workspaceId === "project-A", "lost the workspace after reopening")
// A JavaScript host can supply valid JSON that violates the directory contract.
const originalDirectory = JSON.stringify(data(await directory.get("smith:session-directory")))
assert(!(await manager.create({ providerId: 3 as unknown as string })).ok, "malformed metadata entered the directory")
assert(!(await manager.create({ workspaces: [{ workspaceId: "   ", label: "A", mode: "read-only" }] })).ok, "invalid workspace entered the directory")
assert(!(await manager.create({ title: 3 as unknown as string })).ok && !(await manager.rename(id, null as unknown as string)).ok,
  "malformed host input must return a failed Result")
assert(JSON.stringify(data(await directory.get("smith:session-directory"))) === originalDirectory &&
  data(await manager.list()).length === 1, "rejected reservation damaged existing sessions")

const entries = new MemoryStorage()
data(await entries.set("catalog", [{ label: "legacy" }]))
let callbacks = 0
const catalog = new Catalog(entries, "catalog", z.array(z.object({ label: z.string(), enabled: z.boolean().default(true) })),
  () => [], undefined, () => { callbacks++ })
const invalidEdit = await catalog.edit(items => {
  items[0].enabled = 0 as unknown as boolean
  return success(undefined)
})
assert(!invalidEdit.ok && callbacks === 0 && JSON.stringify(data(await entries.get("catalog"))) === '[{"label":"legacy"}]',
  "a rejected edit wrote or announced a commit")
data(await catalog.edit(items => { items[0].label = "edited"; return success(undefined) }))
assert(data(await catalog.read())[0].enabled && Number(callbacks) === 1, "valid edits of legacy records must commit normally")
data(await prompts.update(prompt.id, { content: "new instructions" }))
assert(data(await sessions.load(id))?.prompt === "initial", "template edits changed old session")
data(await manager.applyPrompt(id, prompt.id))
assert(data(await sessions.load(id))?.prompt === "new instructions", "explicit template apply missing")
assert(!(await manager.applyPrompt(id, "missing")).ok, "applied missing template")
await Promise.all(["one", "two"].map(content => manager.addMessage(id, { role: "user", content }).then(data)))
const calls = [{ name: "read", id: "x", args: {} }, { name: "read", id: "y", args: {} }]
assert(!(await manager.addMessage(id, { role: "assistant", content: "", calls })).ok, "accepted incomplete tool exchange")
data(await manager.addMessages(id, [{ role: "assistant", content: "", calls },
  ...calls.map(call => ({ role: "tool" as const, callId: call.id, result: success(null) }))]))
data(await manager.addMessage(id, { role: "assistant", content: "Final" }))
const before = data(await manager.getHistory(id))
const restarted = new SessionManager(directory, sessions)
assert(data(await restarted.getHistory(id))[4].id === before[4].id, "message identifiers not stable")
data(await manager.deleteMessage(id, before[4].id))
const after = data(await manager.getHistory(id))
assert(after.length === 3 && after[2].id === before[5].id, "tool exchange deletion split history")
const old = data(await sessions.load(id))!
data(await sessions.save(id, { ...old, active: true }))
assert(!(await manager.clearMessages(id)).ok && !(await manager.delete(id)).ok, "active session was changed")
data(await sessions.save(id, { ...old, active: true, approval: null, inFlight: null,
  pending: { callId: "ask", questions: [{ id: "q", kind: "text", prompt: "?" }] } }))
assert(!(await manager.applyPrompt(id, prompt.id)).ok, "modified a suspended session")
data(await sessions.save(id, old))
data(await manager.rename(id, "renamed"))
assert(data(await manager.get(id))?.title === "renamed" && data(await manager.list()).length === 1, "directory metadata incorrect")
storage.failNext = true
assert(!(await manager.create()).ok && data(await manager.list()).length === 1, "failed creation left phantom entry")
data(await manager.clearMessages(id))
assert(data(await manager.getHistory(id)).length === 0 && data(await sessions.load(id))?.prompt === "new instructions", "clear erased session settings")
directory.failNext = true
assert(!(await manager.delete(id)).ok, "did not report directory cleanup error")
assert(data(await manager.get(id)) !== null && data(await manager.list()).length === 1, "failed deletion marker must preserve the live session")
data(await manager.delete(id))
assert(!data(await manager.list()).length, "delete retry failed")
data(await storage.set("smith:session:legacy-history", {
  prompt: "", history: [{ role: "user", content: "old" }], expanded: [], pending: null, remaining: [], rounds: 0, active: false
}))
const legacy = data(await manager.getHistory("legacy-history"))[0].id
assert(legacy && data(await restarted.getHistory("legacy-history"))[0].id === legacy, "old history ids were not migrated")

// Input can be durable before its first session checkpoint. A deletion must still
// observe that input queue, even after the original process and directory manager are gone.
class InterruptedStorage extends MemoryStorage {
  failCheckpoint = true
  failCleanup = true
  override async set(key: string, value: JsonValue) {
    if (this.failCheckpoint && key.startsWith("smith:session:")) {
      this.failCheckpoint = false
      return failure("lost first checkpoint")
    }
    return super.set(key, value)
  }
  override async remove(key: string) {
    if (this.failCleanup && key.startsWith("smith:inbox:")) {
      this.failCleanup = false
      return failure("cannot remove input queue yet")
    }
    return super.remove(key)
  }
}
const interrupted = new InterruptedStorage()
const owner = new MemoryOwnership()
const reopen = () => new StoredSessions(interrupted, undefined, owner)
const queueId = "awaiting-first-checkpoint"
let generated = 0
const start = () => new Smith({ sessions: reopen(), currentModel: () => ({
  model: { providerId: "test", modelName: "test" }, supportsTools: true,
  budget: { window: 10000, reserve: 100, count: () => 100 },
  adapter: { async generate() { generated++; return success({ role: "assistant", content: "done" }) } }
}) }).open({ sessionId: queueId, systemPrompt: "" })
const accepting = start()
assert((await accepting.inputQueue.add("durable job")).ok, "queue should acknowledge acceptance")
assert(!(await accepting.inputQueue.drain()).ok && data(await reopen().load(queueId)) === null, "must exercise an absent snapshot")
const clean = () => new SessionManager(directory, reopen()).delete(queueId)
assert(!(await clean()).ok && data(await reopen().inputQueue.read(queueId)).length === 1, "deleted a queue awaiting its first checkpoint")
data(await start().inputQueue.drain())
assert(generated === 1, "durable input lost or duplicated")
assert(!(await clean()).ok && data(await reopen().load(queueId)) !== null, "input queue error must preserve the snapshot for retry")
data(await clean())
data(await clean())
assert(data(await interrupted.keys("smith:inbox:")).length === 0 && data(await reopen().load(queueId)) === null,
  "input queue key or snapshot remained after retry")

for (const removable of [true, false]) {
  const records = new Map<string, string>()
  const browser = new BrowserSessions({
    getItem: key => records.get(key) ?? null, setItem: (key, value) => records.set(key, value),
    ...(removable && { removeItem: (key: string) => { records.delete(key) } })
  }, undefined, owner)
  const chats = new SessionManager(directory, browser)
  const created = data(await chats.create())
  data(await browser.inputQueue.append(created.id, "consumed", null))
  const item = data(await browser.inputQueue.read(created.id))[0]
  data(await browser.inputQueue.acknowledge(created.id, [item.id]))
  data(await chats.delete(created.id))
  data(await chats.delete(created.id))
  assert(data(await browser.load(created.id)) === null && !data(await browser.inputQueue.read(created.id)).length,
    "legacy browser sessions must still support deletion")
  if (removable) assert(!records.size, "real Web Storage keys should be released")
}
console.log("session directory, history and input queue cleanup passed")
