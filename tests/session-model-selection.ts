import assert from "node:assert/strict"
import test from "node:test"
import { SessionManager, EventBus, MemoryLock, MemoryStorage, PromptManager, ProviderManager,
  StoredSessions, failure, success, type JsonValue, type Result } from "../src/index.js"

function value<T>(result: Result<T>): T {
  assert.ok(result.ok, result.msg)
  return result.data
}

function fixture(metadata = new MemoryStorage()) {
  const records = new MemoryStorage()
  const owner = new MemoryLock()
  const prompts = new PromptManager(metadata)
  const events = new EventBus()
  function open() {
    const sessions = new StoredSessions(records, undefined, owner)
    const chats = new SessionManager(metadata, sessions, { prompts, events })
    return { sessions, chats }
  }
  return { ...open(), open, metadata, prompts, owner, events }
}

test("a session model survives reopening, independently of prompts, other chats and the provider default", async () => {
  const { chats, open, metadata, prompts } = fixture()
  const providers = new ProviderManager(metadata, async () => success("test-key"), async () => success(undefined))
  value(await providers.saveAfterTest({ id: "local", name: "local", baseUrl: "https://example.invalid",
    models: ["quick", "review"] }, new AbortController().signal))
  value(await providers.setDefault("local", "quick"))
  const preset = value(await prompts.create({ name: "reviewer", content: "Review changes.", isDefault: true }))
  const first = value(await chats.create())
  const other = value(await chats.create({ providerId: "local", modelName: "quick" }))
  value(await chats.addMessage(first.id, { role: "user", content: "Review my changes." }))
  const history = value(await chats.getHistory(first.id))
  assert.equal(value(await chats.getModel(first.id)), null)

  value(await chats.setModel(first.id, { providerId: "local", modelName: "review" }))
  const restarted = open()
  assert.deepEqual(value(await restarted.chats.getModel(first.id)), { providerId: "local", modelName: "review" })
  assert.deepEqual(value(await restarted.chats.getModel(other.id)), { providerId: "local", modelName: "quick" })
  assert.equal(value(await restarted.chats.list()).find(chat => chat.id === first.id)?.modelName, "review")
  assert.deepEqual(value(await restarted.chats.getHistory(first.id)), history)
  assert.equal(value(await restarted.sessions.read(first.id))?.snapshot.conversation.prompt, preset.content)
  value(await restarted.chats.setModel(first.id, null))
  assert.equal(value(await open().chats.getModel(first.id)), null)
  assert.deepEqual(value(await providers.getDefault()), { providerId: "local", modelName: "quick" })
  assert.equal(value(await prompts.getDefault())?.id, preset.id)
})

test("changing the model while a task holds the session lock leaves the pending question intact", async () => {
  const { chats, sessions, owner } = fixture()
  const { id } = value(await chats.create())
  value(await sessions.commit(id, { task: { taskId: "t", steps: 1, stepLimit: 4, expanded: [], denied: [],
    pending: [{ call: { id: "ask", name: "ask_user", args: {} }, operationId: "op" }],
    suspension: { reason: "question", callId: "ask", ask: { questions: [{ kind: "text", id: "city", prompt: "City?" }] } } } }))
  const before = value(await sessions.read(id))

  value(await owner.run(id, () => chats.setModel(id, { providerId: "local", modelName: "review" })))
  assert.deepEqual(value(await sessions.read(id)), before)
  assert.deepEqual(value(await chats.getModel(id)), { providerId: "local", modelName: "review" })
})

test("simultaneous model changes and renaming preserve complete selections and other metadata", async () => {
  const { chats, open } = fixture()
  const peer = open().chats
  const { id } = value(await chats.create())
  const { id: other } = value(await chats.create())
  const changes = await Promise.all([
    chats.setModel(id, { providerId: "one", modelName: "a" }),
    peer.rename(id, "review"),
    peer.setModel(other, { providerId: "two", modelName: "b" })
  ])
  changes.forEach(value)
  assert.equal(value(await chats.get(id))?.title, "review")
  assert.deepEqual(value(await chats.getModel(id)), { providerId: "one", modelName: "a" })
  assert.deepEqual(value(await peer.getModel(other)), { providerId: "two", modelName: "b" })
})

test("a legacy partial selection can be completed, but a missing snapshot cannot be revived", async () => {
  const { chats, sessions, metadata } = fixture()
  const old = value(await chats.create())
  const { id } = old
  value(await metadata.set("smith:session-directory", [{ ...old, providerId: "legacy" }]))
  assert.equal(value(await chats.getModel(id)), null)
  value(await chats.setModel(id, { providerId: "local", modelName: "review" }))
  assert.deepEqual(value(await chats.getModel(id)), { providerId: "local", modelName: "review" })

  // A process may stop after deleting the snapshot and before forgetting its directory entry.
  value(await sessions.remove(id))
  assert.equal(value(await chats.get(id)), null)
  assert.equal((await chats.setModel(id, { providerId: "local", modelName: "new" })).ok, false)
  assert.equal(value(await sessions.read(id)), null)
})

test("failed updates preserve the old choice and only committed changes publish a model event", async () => {
  class FailingMetadata extends MemoryStorage {
    rejectWrite = false
    override async set(key: string, data: JsonValue) {
      return this.rejectWrite ? failure("write refused") : super.set(key, data)
    }
  }
  const metadata = new FailingMetadata()
  const { chats, events } = fixture(metadata)
  const { id } = value(await chats.create({ providerId: "local", modelName: "a" }))
  const changed: string[] = []
  events.subscribe(event => {
    if (event.type === "session_model_changed") changed.push(event.sessionId)
  })

  assert.equal((await chats.setModel(id, { providerId: " ", modelName: "b" })).ok, false)
  assert.equal((await chats.setModel(id, { providerId: "local", modelName: "" })).ok, false)
  assert.equal((await chats.setModel(id, { providerId: 42 as unknown as string, modelName: "b" })).ok, false)
  assert.equal((await chats.setModel("missing", { providerId: "local", modelName: "b" })).ok, false)
  metadata.rejectWrite = true
  assert.equal((await chats.setModel(id, { providerId: "local", modelName: "b" })).ok, false)
  assert.deepEqual(value(await chats.getModel(id)), { providerId: "local", modelName: "a" })
  assert.deepEqual(changed, [])

  metadata.rejectWrite = false
  value(await chats.setModel(id, { providerId: "local", modelName: "b" }))
  value(await chats.setModel(id, { providerId: "local", modelName: "b" }))
  assert.deepEqual(changed, [id])
  value(await chats.delete(id))
  assert.equal((await chats.setModel(id, { providerId: "local", modelName: "b" })).ok, false)
  assert.equal(value(await chats.get(id)), null)
})
