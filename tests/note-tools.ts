import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import { EventBus, type AgentEvent, type AgentStandardEvent } from "../src/kernel/events.js"
import { failure, success } from "../src/kernel/result.js"
import { defineTool } from "../src/kernel/tools/definition.js"
import { SessionNotes } from "../src/session/notes.js"
import { MemorySessions } from "../src/session/store.js"
import { MemoryStorage, type IStorage } from "../src/kernel/storage/storage.js"
import { noteTools } from "../src/session/tools/notes.js"
import { ToolRegistry } from "../src/kernel/tools/registry.js"
import { UNKNOWN_OUTCOME } from "../src/interfaces/task.js"
import { harness, call as reply, say, toolbox } from "./fixtures/runtime.js"

const note = { title: "架构决定", body: "  采用可插拔的会话存储。\n" }
const scope = { sessionId: "one", taskId: "task" }
const ask = { visibility: "resident", permission: "ask" } as const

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
    },
    applyBatch: changes => backing.applyBatch(changes)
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
    get: key => backing.get(key), remove: key => backing.remove(key), applyBatch: changes => backing.applyBatch(changes),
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
  const tools = toolbox(noteTools(notes), { tools: { save_note: "resident" } })
  const save = () => tools.call("save_note", note, { operationId: "op", task: scope })
  assert.ok((await save()).ok)
  assert.ok((await save()).ok)
  assert.ok((await notes.save(scope.sessionId, note, { operationId: "op" })).ok)
  undeliverable = true
  assert.ok((await notes.removeSession(scope.sessionId)).ok)
  assert.ok((await notes.removeSession(scope.sessionId)).ok)
  assert.deepEqual(received.map(event => [event.phase, event.type, event.sessionId, event.content]),
    [["notes_changed", "status_change", "one", "saved"], ["notes_changed", "status_change", "one", "cleared"]])
})

test("note tools respect independent grants, bind approval to the payload and task, and install atomically", async () => {
  const notes = new SessionNotes(new MemoryStorage())
  const tools = toolbox(noteTools(notes), { tools: { save_note: ask } })
  const asked = await tools.dispatch("save_note", note, { operationId: "op", task: scope })
  assert.ok(asked.kind === "approval")
  assert.ok(asked.preview.preview.includes(note.title))
  assert.equal((await tools.call("save_note", { ...note, sessionId: "two" }, { task: scope })).code, 400)
  const commit = (input = note, task = scope) =>
    tools.dispatch("save_note", input, { operationId: "op", task, approvedToken: asked.preview.token })
  for (const changed of [commit({ ...note, title: "另一标题" }), commit(note, { ...scope, sessionId: "two" }),
    commit(note, { ...scope, taskId: "other-task" })]) assert.equal((await changed).kind, "approval")
  assert.deepEqual(await notes.list(scope.sessionId), success({ items: [], nextCursor: null }))
  const saved = await commit()
  assert.ok(saved.kind === "done" && saved.result.ok)
  const check = (task = scope) => tools.dispatcher.checkOutcome({ id: "c", name: "save_note", args: note },
    { signal: new AbortController().signal, operationId: "op", task, expanded: [], approvalRules: [], progress() {}, expand() {} })
  assert.deepEqual(await check(), success({ status: "completed", result: saved.result }))
  assert.deepEqual(await check({ ...scope, sessionId: "two" }), success({ status: "unknown" }))
  assert.equal((await tools.call("read_note", { id: "op" }, { task: scope })).code, 403)
  const readable = toolbox(noteTools(notes), { tools: { read_note: "resident" } })
  assert.equal((await readable.call("read_note", { id: "op" }, { task: scope })).ok, true)
  assert.equal((await readable.call("read_note", { id: "op" }, { task: { ...scope, sessionId: "two" } })).code, 404)
  const conflict = new ToolRegistry()
  assert.ok(conflict.register(defineTool({ name: "read_note", description: "Existing tool", readOnly: true, input: z.object({}), run: async () => success(null) })).ok)
  assert.equal(conflict.registerAll(noteTools(notes)).ok, false)
  assert.equal(conflict.get("save_note"), undefined)
  assert.equal(conflict.get("list_notes"), undefined)
  assert.equal(readable.registry.info("save_note")?.category, "note")
})

test("a note approval survives reopening, and an interrupted save is verified without another append", async () => {
  const storage = new MemoryStorage(), sessions = new MemorySessions()
  const notes = new SessionNotes(storage)
  const open = (steps = [() => say("saved")]) => harness({ sessions, tools: noteTools(new SessionNotes(storage)),
    grants: { tools: { save_note: ask } }, steps }).open({ sessionId: "s" })
  const first = (await open([() => reply("save_note", note, "save")]).send("save")).data
  assert.ok(first?.status === "suspended" && first.suspension.reason === "approval")
  assert.deepEqual(await notes.list("s"), success({ items: [], nextCursor: null }))
  const resumed = open()
  assert.equal((await resumed.command({ kind: "approve", callId: "save" })).data?.status, "done")
  const saved = (await notes.list("s")).data!.items[0]
  const record = (await sessions.read("s")).data!
  const index = record.snapshot.conversation.offset + record.snapshot.conversation.messages.length
  await sessions.commit("s", {
    append: [{ id: "lost", role: "tool", callId: "save", result: failure("结果未知", UNKNOWN_OUTCOME) }],
    unverified: [{ operationId: saved.id, taskId: "interrupted", call: { id: "save", name: "save_note", args: note }, historyIndex: index }]
  })
  assert.deepEqual(await open().checkOperation(saved.id), success({ status: "completed", result: success(saved) }))
  assert.equal((await notes.list("s")).data?.items.length, 1)
  assert.equal((await sessions.read("s")).data?.snapshot.unverified.length, 0)
})
