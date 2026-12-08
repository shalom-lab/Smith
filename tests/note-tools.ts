import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import { EventBus, type AgentEvent, type AgentStandardEvent } from "../src/kernel/events.js"
import { failure, success } from "../src/kernel/result.js"
import { AgentRuntime } from "../src/kernel/runtime/agent.js"
import { SessionNotes } from "../src/session/notes.js"
import { MemorySessions } from "../src/session/store.js"
import { MemoryStorage, type IStorage } from "../src/kernel/storage/storage.js"
import { registerNoteTools } from "../src/session/tools/notes.js"
import { STALE_APPROVAL, ToolRegistry, type Grant } from "../src/kernel/tools/registry.js"
import { currentTestModel } from "./fixtures/binding.js"

const note = { title: "架构决定", body: "  采用可插拔的会话存储。\n" }
const scope = { sessionId: "one", executionId: "task" }
const signal = new AbortController().signal

test("hosts share immutable session notes, list only summaries, and resume with an append-stable cursor", async () => {
  const storage = new MemoryStorage()
  const writer = new SessionNotes(storage), other = new SessionNotes(storage)
  const saves = await Promise.all(Array.from({ length: 12 }, (_, i) =>
    (i % 2 ? writer : other).save("s", note, { operationId: "note-" + i })))
  assert.deepEqual(saves.map(row => row.data?.sequence), Array.from({ length: 12 }, (_, i) => i + 1))
  const first = (await writer.list("s", { limit: 5 })).data!
  assert.equal(first.nextCursor, 5)
  assert.ok(first.items.every(item => !("body" in item)))
  assert.deepEqual(await other.save("s", note, { operationId: "note-0" }), saves[0])
  assert.equal((await other.save("s", { ...note, body: "new" }, { operationId: "note-0" })).ok, false)
  assert.ok((await other.save("s", note)).data?.id)
  assert.equal((await writer.list("s", { cursor: first.nextCursor!, limit: 10 })).data?.items.length, 8)
  assert.equal((await writer.read("s", "note-0")).data?.body, note.body)
  assert.deepEqual(await writer.read("elsewhere", "note-0"), success(null))
  assert.equal((await writer.save(" ", note)).ok, false)
  assert.equal((await writer.save("s", { ...note, body: "x".repeat(4097) })).ok, false)
  assert.equal((await writer.list("s", { limit: 33 })).ok, false)
})

test("an interrupted publish stays hidden and its body is reclaimed even on a driver without key enumeration", async () => {
  const backing = new MemoryStorage()
  let writes = 0, failWrite = 3, failRemove = false
  const storage: IStorage = {
    get: key => backing.get(key),
    set: (key, value) => ++writes === failWrite ? Promise.resolve(failure("unavailable")) : backing.set(key, value),
    async remove(key) {
      const present = await backing.get(key)
      if (present.data === null) return failure("already absent")
      if (failRemove && key.endsWith(",1]")) { failRemove = false; return failure("interrupted cleanup") }
      return backing.remove(key)
    }
  }
  const changes: AgentEvent[] = []
  const writer = new SessionNotes(storage, undefined, { emit(event) { changes.push(event) } })
  assert.equal((await writer.save("s", note, { operationId: "unpublished" })).ok, false)
  assert.deepEqual(await writer.read("s", "unpublished"), success(null))
  assert.deepEqual(await writer.list("s"), success({ items: [], nextCursor: null }))
  assert.equal((await writer.save("s", note, { operationId: "committed" })).data?.sequence, 1)
  assert.ok(!(await backing.keys("")).data?.some(key => key.includes("unpublished")))
  failWrite = writes + 3
  assert.equal((await writer.save("s", note, { operationId: "hidden-tail" })).ok, false)
  failRemove = true
  assert.equal((await writer.removeSession("s")).ok, false)
  assert.deepEqual(changes, [{ type: "notes_changed", sessionId: "s", detail: "saved" }])
  assert.equal((await writer.save("s", note)).ok, false)
  assert.ok((await writer.removeSession("s")).ok)
  assert.ok((await writer.removeSession("s")).ok)
  assert.deepEqual(await backing.keys(""), success([]))
  assert.deepEqual(changes, [{ type: "notes_changed", sessionId: "s", detail: "saved" },
    { type: "notes_changed", sessionId: "s", detail: "cleared" }])
})

test("a lost commit acknowledgment returns the persisted receipt", async () => {
  const backing = new MemoryStorage()
  let writes = 0, notifications = 0
  const store = new SessionNotes({
    get: key => backing.get(key), remove: key => backing.remove(key),
    async set(key, value) {
      const committed = await backing.set(key, value)
      if (++writes === 3) throw Error("ack lost")
      return committed
    }
  }, undefined, { async emit() { notifications++; throw Error("observer rejected change") } })
  const saved = await store.save("s", note, { operationId: "op" })
  assert.equal(saved.data?.sequence, 1)
  assert.deepEqual(await store.save("s", note, { operationId: "op" }), saved)
  assert.equal((await store.list("s")).data?.items.length, 1)
  assert.equal(notifications, 1)
})

test("host and model consumers observe only committed changes through the standard event bus", async () => {
  const events = new EventBus()
  const received: AgentStandardEvent[] = []
  let undeliverable = false
  events.subscribeStandard(event => received.push(event))
  const notes = new SessionNotes(new MemoryStorage(), undefined, { emit(event) {
    events.emit(event)
    if (undeliverable) throw Error("observer failed")
  } })
  const registry = new ToolRegistry()
  assert.ok(registerNoteTools(registry, notes).ok)
  const tools = registry.scope(new Map([["save_note", "resident"]]))
  const save = () => tools.execute("save_note", note, [], signal, undefined, "op", scope)
  assert.ok((await save()).ok)
  assert.ok((await save()).ok)
  assert.ok((await notes.save(scope.sessionId, note, { operationId: "op" })).ok)
  undeliverable = true
  assert.ok((await notes.removeSession(scope.sessionId)).ok)
  assert.ok((await notes.removeSession(scope.sessionId)).ok)
  assert.deepEqual(received.map(event => [event.phase, event.type, event.sessionId, event.content]),
    [["notes_changed", "status_change", "one", "saved"], ["notes_changed", "status_change", "one", "cleared"]])
})

test("note tools respect independent grants, bind approval to the payload and scope, and install atomically", async () => {
  const notes = new SessionNotes(new MemoryStorage()), registry = new ToolRegistry()
  assert.ok(registerNoteTools(registry, notes).ok)
  const grants = new Map<string, Grant>([["save_note", { permission: "ask", visibility: "resident" }]])
  const tools = registry.scope(grants)
  assert.equal((await tools.execute("save_note", note, [], signal, undefined, "op", scope)).ok, false)
  assert.equal((await tools.prepare("save_note", { ...note, sessionId: "two" }, [], signal, undefined, scope)).ok, false)
  assert.equal((await tools.prepare("save_note", note, [], signal)).ok, false)
  const preview = (await tools.prepare("save_note", note, [], signal, undefined, scope)).data!
  assert.ok(preview.preview.includes(note.title))
  const commit = (input = note, execution = scope) =>
    tools.executeApproved("save_note", input, preview.preconditionToken, [], signal, undefined, "op", execution)
  assert.equal((await commit({ ...note, title: "另一标题" })).code, STALE_APPROVAL)
  assert.equal((await commit(note, { ...scope, sessionId: "two" })).code, STALE_APPROVAL)
  assert.equal((await commit(note, { ...scope, executionId: "other-task" })).code, STALE_APPROVAL)
  const saved = await commit()
  assert.equal(saved.ok, true)
  assert.deepEqual(await tools.checkOutcome("save_note", note, "op", signal, scope),
    success({ status: "completed", result: saved }))
  assert.deepEqual(await tools.checkOutcome("save_note", note, "op", signal, { ...scope, sessionId: "two" }),
    success({ status: "unknown" }))
  assert.equal((await tools.execute("read_note", { id: "op" }, [], signal, undefined, "read", scope)).ok, false)
  grants.clear()
  grants.set("read_note", "resident")
  assert.equal((await tools.checkOutcome("save_note", note, "op", signal, scope)).ok, false)
  assert.equal((await tools.execute("read_note", { id: "op" }, [], signal, undefined, "read", scope)).ok, true)
  assert.equal((await tools.execute("read_note", { id: "op" }, [], signal, undefined, "read",
    { ...scope, sessionId: "two" })).code, 404)
  const conflict = new ToolRegistry()
  assert.ok(conflict.register("read_note", "Existing tool", z.object({}), async () => success(null)).ok)
  assert.equal(registerNoteTools(conflict, notes).ok, false)
  assert.equal(conflict.describe("save_note"), undefined)
  assert.equal(conflict.describe("list_notes"), undefined)
  assert.equal(registry.describe("save_note")?.source.kind, "builtin")
})

test("reopening with a new registry reissues the preview, then an interrupted write is reconciled without another append", async () => {
  const storage = new MemoryStorage(), sessions = new MemorySessions()
  const notes = new SessionNotes(storage)
  const call = { id: "save", name: "save_note", args: note }
  const grants = new Map<string, Grant>([["save_note", { visibility: "resident", permission: "ask" }]])
  const open = () => {
    const registry = new ToolRegistry()
    assert.ok(registerNoteTools(registry, new SessionNotes(storage)).ok)
    return new AgentRuntime({ sessions, sessionId: "s", systemPrompt: "", tools: registry.scope(grants),
      maxModelRequests: 4,
      ...currentTestModel({ async generate(request) {
        return request.messages.at(-1)?.role === "user" ? success({ role: "assistant", content: "", calls: [call] }) :
          success({ role: "assistant", content: "saved" })
      } }, { budget: { window: 12000, reserve: 200, count: r => JSON.stringify(r).length } }) })
  }
  const first = (await open().send("save")).data
  assert.ok(first?.status === "waiting_approval")
  const resumed = open()
  const replacement = (await resumed.approvals.approve(first.pending.approvalId)).data
  assert.ok(replacement?.status === "waiting_approval")
  assert.notEqual(replacement.pending.approvalId, first.pending.approvalId)
  assert.deepEqual(await notes.list("s"), success({ items: [], nextCursor: null }))
  assert.equal((await resumed.approvals.approve(replacement.pending.approvalId)).data?.status, "done")
  const saved = (await notes.list("s")).data!.items[0]
  await sessions.save("s", { prompt: "", active: true, taskId: "interrupted", rounds: 1,
    pending: null, remaining: [], expanded: [], inFlight: call, operationId: saved.id,
    history: [{ role: "assistant", content: "", calls: [call] }] })
  assert.deepEqual(await open().operations.check(saved.id), success({ status: "completed", result: success(saved) }))
  assert.equal((await notes.list("s")).data?.items.length, 1)
})
