import { PromptManager } from "../src/config/prompts.js"
import { failure, success, type Result } from "../src/core/result.js"
import { ChatSessionManager } from "../src/session/manager.js"
import { MemoryOwnership } from "../src/session/ownership.js"
import { StoredSessions } from "../src/session/store.js"
import { MemoryStorage, type JsonValue } from "../src/storage/storage.js"

function assert(value: unknown, message: string): asserts value { if (!value) throw new Error(message) }
function data<T>(result: Result<T>) { if (!result.ok) throw new Error(result.msg); return result.data }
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
const manager = new ChatSessionManager(directory, sessions, prompts)
const prompt = data(await prompts.create({ name: "P", content: "initial", isDefault: true }))
const meta = data(await manager.create({ title: "session", providerId: "test", modelName: "m" }))
const id = meta.id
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
const restarted = new ChatSessionManager(directory, sessions)
assert(data(await restarted.getHistory(id))[4].id === before[4].id, "message identifiers not stable")
data(await manager.deleteMessage(id, before[4].id))
const after = data(await manager.getHistory(id))
assert(after.length === 3 && after[2].id === before[5].id, "tool exchange deletion split history")
const old = data(await sessions.load(id))!
data(await sessions.save(id, { ...old, active: true }))
assert(!(await manager.clearMessages(id)).ok && !(await manager.delete(id)).ok, "active session was changed")
data(await sessions.save(id, { ...old, pending: { callId: "ask", questions: [{ id: "q", kind: "text", prompt: "?" }] } }))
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
assert(data(await manager.get(id)) === null && !data(await manager.list()).length, "partial delete exposed absent state")
data(await manager.delete(id))
assert(!data(await manager.list()).length, "delete retry failed")
data(await storage.set("smith:session:legacy-history", {
  prompt: "", history: [{ role: "user", content: "old" }], expanded: [], pending: null, remaining: [], rounds: 0, active: false
}))
const legacy = data(await manager.getHistory("legacy-history"))[0].id
assert(legacy && data(await restarted.getHistory("legacy-history"))[0].id === legacy, "old history ids were not migrated")
console.log("session directory and formal history passed")
