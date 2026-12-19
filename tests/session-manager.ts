import { PromptManager } from "../src/host/config/prompts.js"
import { failure, success, type Result } from "../src/kernel/result.js"
import { SessionManager, countConversationProgress } from "../src/session/manager.js"
import { MemoryLock } from "../src/kernel/session/lock.js"
import { StoredSessions } from "../src/session/store.js"
import { BrowserSessions } from "../src/adapters/browser/sessions.js"
import { MemoryStorage, type JsonValue, type StorageChange } from "../src/kernel/storage/storage.js"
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
  override async applyBatch(changes: readonly StorageChange[]) {
    if (this.failNext) { this.failNext = false; return failure("test write error") }
    return super.applyBatch(changes)
  }
}
const directory = new FailingStorage()
const storage = new FailingStorage()
const sessions = new StoredSessions(storage, undefined, new MemoryLock())
const prompts = new PromptManager(directory)
const manager = new SessionManager(directory, sessions, { prompts })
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
assert(data(await sessions.read(id))?.snapshot.conversation.prompt === "initial", "template edits changed old session")
data(await manager.applyPrompt(id, prompt.id))
assert(data(await sessions.read(id))?.snapshot.conversation.prompt === "new instructions", "explicit template apply missing")
assert(!(await manager.applyPrompt(id, "missing")).ok, "applied missing template")
const racing = await Promise.all(["one", "two"].map(content => manager.addMessage(id, { role: "user", content })))
assert(racing.filter(result => result.ok).length === 1 && racing.some(result => !result.ok && result.code === 409),
  "concurrent host edits must not interleave")
data(await manager.addMessage(id, { role: "user", content: "two" }))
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
const running = { taskId: "t", steps: 0, stepLimit: 4, expanded: [], pending: [], denied: [], suspension: null }
data(await sessions.commit(id, { task: running }))
assert(!(await manager.clearMessages(id)).ok && !(await manager.delete(id)).ok, "active session was changed")
data(await sessions.commit(id, { task: { ...running, steps: 4, suspension: { reason: "budget" as const } } }))
assert(!(await manager.applyPrompt(id, prompt.id)).ok, "modified a suspended session")
data(await sessions.commit(id, { task: null }))
data(await manager.rename(id, "renamed"))
assert(data(await manager.get(id))?.title === "renamed" && data(await manager.list()).length === 1, "directory metadata incorrect")
storage.failNext = true
assert(!(await manager.create()).ok && data(await manager.list()).length === 1, "failed creation left phantom entry")
data(await manager.clearMessages(id))
assert(data(await manager.getHistory(id)).length === 0 && data(await sessions.read(id))?.snapshot.conversation.prompt === "new instructions", "clear erased session settings")
directory.failNext = true
assert(!(await manager.delete(id)).ok, "did not report directory cleanup error")
assert(data(await manager.get(id)) !== null && data(await manager.list()).length === 1, "failed deletion marker must preserve the live session")
data(await manager.delete(id))
assert(!data(await manager.list()).length, "delete retry failed")

// The input queue lives in the session head: deleting the session releases it with the rest of its keys.
const records = new Map<string, string>()
const browser = new BrowserSessions({
  getItem: key => records.get(key) ?? null, setItem: (key, value) => { records.set(key, value) },
  removeItem: key => { records.delete(key) }, key: index => [...records.keys()][index] ?? null,
  get length() { return records.size }
}, undefined, new MemoryLock())
const chats = new SessionManager(new MemoryStorage(), browser)
const created = data(await chats.create())
data(await browser.commit(created.id, { enqueue: [{ id: "m1", text: "queued", taskId: null, createdAt: 1 }] }))
data(await browser.inputQueue.edit(created.id, "m1", "edited"))
assert(data(await browser.inputQueue.list(created.id))[0]?.text === "edited", "queued input was not editable")
assert(!(await browser.inputQueue.edit(created.id, "m1", " ")).ok, "blank input entered the queue")
assert((await chats.delete(created.id)).code === 409, "queued input must prevent deletion")
data(await browser.inputQueue.remove(created.id, "m1"))
data(await chats.delete(created.id))
data(await chats.delete(created.id))
assert(data(await browser.read(created.id)) === null && !records.size, "Web Storage keys should be released")
console.log("session directory, history and input queue cleanup passed")
