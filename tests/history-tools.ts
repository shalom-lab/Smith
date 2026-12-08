import assert from "node:assert/strict"
import test from "node:test"
import { success, type Result } from "../src/kernel/result.js"
import { SessionHistoryReader } from "../src/session/history-reader.js"
import { SessionManager } from "../src/session/manager.js"
import { MemoryOwnership } from "../src/kernel/session/ownership.js"
import { MemorySessions, StoredSessions, type Session } from "../src/session/store.js"
import { Smith } from "../src/smith.js"
import { MemoryStorage, toJsonValue } from "../src/kernel/storage/storage.js"
import { registerHistoryTools } from "../src/session/tools/history.js"
import { ToolRegistry } from "../src/kernel/tools/registry.js"

function value<T>(result: Result<T>): T {
  assert.ok(result.ok, result.msg)
  return result.data
}

function state(history: Session["history"]): Session {
  return { prompt: "system prompt", history, expanded: [], pending: null, remaining: [], rounds: 0, active: false }
}

test("bounded history reads use stable IDs, immutable pages and UTF-16 continuation offsets", async () => {
  const sessions = new class extends MemorySessions {
    pagesRead = 0
    override readPreviousHistoryPage(id: string, snapshot: Session, beforeOffset: number) {
      this.pagesRead++
      return super.readPreviousHistoryPage(id, snapshot, beforeOffset)
    }
  }()
  const seed = state(Array.from({ length: 100 }, (_, i) => ({ role: "user", content: "sample " + i })))
  seed.history.push({ role: "assistant", content: "x🚀" + "sample".repeat(600) })
  value(await sessions.save("one", seed))
  const reader = new SessionHistoryReader(sessions)
  const first = value(await reader.search("one", { query: "sample", limit: 2 }))
  const latest = seed.messageIds!.at(-1)!
  assert.equal(sessions.pagesRead, 0)
  assert.deepEqual(first.items.map(x => x.messageId), [latest, seed.messageIds![99]])
  assert.ok(first.items[0].snippet.length <= 192)
  const start = value(await reader.readMessage("one", { messageId: latest, length: 2 }))
  assert.deepEqual([start.text, start.nextOffset], ["x", 1])
  assert.equal(value(await reader.readMessage("one", { messageId: latest, offset: start.nextOffset, length: 2 })).text, "🚀")
  assert.equal((await reader.readMessage("one", { messageId: latest, offset: 2 })).ok, false)
  assert.equal((await reader.readMessage("one", { messageId: latest, length: 2049 })).ok, false)
  seed.history.push({ role: "user", content: "sample new" })
  value(await sessions.save("one", seed))
  const second = value(await reader.search("one", { query: "sample", limit: 2, beforeId: first.nextBeforeId }))
  assert.deepEqual(second.items.map(x => x.messageId), [seed.messageIds![98], seed.messageIds![97]])
  assert.deepEqual(value(await reader.search("one", { query: "sample 0" })).items.map(x => x.messageId), [seed.messageIds![0]])
  assert.ok(sessions.pagesRead > 0)
  assert.equal((await reader.search("one", { query: "sample", beforeId: "deleted" })).code, 409)
  assert.equal((await reader.search("one", { query: "sample" }, AbortSignal.abort())).ok, false)
})

test("a whole history scan reads each sealed page once without accumulating consumed messages", async () => {
  const offsets: number[] = []
  const sessions = new class extends MemorySessions {
    prepends = 0
    override async readPreviousHistoryPage(id: string, snapshot: Session, beforeOffset: number) {
      assert.equal(snapshot.history.length, 3)
      assert.equal(snapshot.historyOffset, 2048)
      offsets.push(beforeOffset)
      const result = await super.readPreviousHistoryPage(id, snapshot, beforeOffset)
      const page = value(result)
      assert.equal(page.history.length, 32)
      assert.equal(page.historyOffset, beforeOffset - page.history.length)
      assert.equal(snapshot.history.length, 3)
      return result
    }
    override prependHistory(id: string, snapshot: Session, count = 1) {
      this.prepends++
      return super.prependHistory(id, snapshot, count)
    }
  }()
  const seed = state(Array.from({ length: 2051 }, (_, index) => ({
    role: "user", content: index === 0 || index === 2048 ? "target " + index : "other " + index
  })))
  value(await sessions.save("large", seed))
  const search = { query: "target" }
  const page = value(await new SessionHistoryReader(sessions).search("large", search))
  assert.deepEqual(page.items.map(item => item.messageId), [seed.messageIds![2048], seed.messageIds![0]])
  assert.deepEqual(offsets, Array.from({ length: 64 }, (_, i) => 2048 - i * 32))
  assert.equal(sessions.prepends, 0)

  const original = { load: sessions.load.bind(sessions), save: sessions.save.bind(sessions) }
  const oldPaged = { ...original, loadRecent: sessions.loadRecent.bind(sessions),
    prependHistory: sessions.prependHistory.bind(sessions) }
  assert.deepEqual(value(await new SessionHistoryReader(oldPaged).search("large", search)), page)
  assert.equal(sessions.prepends, 64)
  assert.deepEqual(value(await new SessionHistoryReader(original).search("large", search)), page)
})

test("browsing without a keyword recovers recent references across pages in the current session", async () => {
  const sessions = new MemorySessions(), registry = new ToolRegistry()
  const original = state([{ role: "assistant", content: "已写入 文章/易经.md" },
    ...Array.from({ length: 36 }, (_, n) => ({ role: "user" as const, content: "之前的话题 " + n })),
    { role: "system", content: "system-only" },
    { role: "assistant", content: "", calls: [{ id: "c", name: "write_file", args: { text: "private body" } }] },
    { role: "tool", callId: "c", result: success("private receipt") },
    { role: "assistant", content: " \t" }, { role: "assistant", content: "你指的是哪个文件？" }])
  value(await sessions.save("current", original))
  value(await sessions.save("other", state([{ role: "assistant", content: "另一段会话.md" }])))
  value(registerHistoryTools(registry, new SessionHistoryReader(sessions)))
  const signal = new AbortController().signal
  const scope = registry.scope(new Map([["search_history", "resident"]]))
  const run = (input: unknown) => scope.execute("search_history", input, [], signal, undefined, undefined,
    { sessionId: "current", executionId: "turn" })
  const first = value(await run({ role: "assistant", limit: 1 }))
  assert.deepEqual(first, { items: [{ messageId: original.messageIds!.at(-1), role: "assistant", offset: 0,
    snippet: "你指的是哪个文件？" }], nextBeforeId: original.messageIds!.at(-1) })
  assert.deepEqual(value(await run({ role: "assistant", limit: 1, beforeId: original.messageIds!.at(-1) })),
    { items: [{ messageId: original.messageIds![0], role: "assistant", offset: 0, snippet: "已写入 文章/易经.md" }] })
  assert.equal((await run({ query: " " })).ok, false)
  assert.equal((await run({ sessionId: "other" })).ok, false)
  assert.equal((await registry.scope(new Map()).execute("search_history", {}, [], signal, undefined, undefined,
    { sessionId: "current", executionId: "turn" })).ok, false)
})

test("history tools respect grants and return only visible conversation text in the execution session", async () => {
  const sessions = new MemorySessions()
  const first = state([{ role: "system", content: "private" },
    { role: "assistant", content: "public", calls: [{ id: "call", name: "internal", args: { private: 1 } }] },
    { role: "tool", callId: "call", result: success("private") }])
  const second = state([{ role: "user", content: "foreign" }])
  value(await sessions.save("first", first))
  value(await sessions.save("second", second))
  const registry = new ToolRegistry()
  value(registerHistoryTools(registry, new SessionHistoryReader(sessions)))
  const scope = registry.scope(new Map([["search_history", "resident"], ["read_message", "resident"]]))
  const signal = new AbortController().signal
  const context = { sessionId: "first", executionId: "run" }
  const call = (tool: string, input: unknown) => scope.execute(tool, input, [], signal, undefined, undefined, context)
  assert.deepEqual(value(await call("search_history", { query: "private" })), { items: [] })
  assert.equal((await call("search_history", { query: "foreign", sessionId: "second" })).ok, false)
  assert.equal((await scope.execute("search_history", { query: "public" }, [], signal)).ok, false)
  assert.equal((await registry.scope(new Map()).execute("read_message", { messageId: first.messageIds![1] },
    [], signal, undefined, undefined, context)).ok, false)
  for (const messageId of [first.messageIds![0], first.messageIds![2], second.messageIds![0]])
    assert.equal((await call("read_message", { messageId })).code, 404)
  const publicRow = value(await call("read_message", { messageId: first.messageIds![1] }))
  assert.deepEqual(publicRow, { messageId: first.messageIds![1], role: "assistant", text: "public", totalLength: 6, offset: 0 })
})

test("legacy ID migration never waits on the active turn lease and reuses host history IDs", async () => {
  const storage = new MemoryStorage(), owner = new MemoryOwnership()
  const sessions = new StoredSessions(storage, undefined, owner)
  const reader = new SessionHistoryReader(sessions)
  const seed = state([{ role: "user", content: "legacy" }])
  value(await storage.set("smith:session:old", value(toJsonValue(seed))))
  const busy = await owner.runExclusive("old", () => reader.search("old", { query: "legacy" }))
  assert.equal(busy.code, 409)
  const id = value(await reader.search("old", { query: "legacy" })).items[0].messageId
  assert.equal(value(await new SessionManager(storage, sessions).getHistory("old"))[0].id, id)
  assert.equal(value(await owner.runExclusive("old", () => reader.readMessage("old", { messageId: id }))).text, "legacy")
})

test("an executing Smith agent can retrieve an archived message outside its current model context", async () => {
  const sessions = new MemorySessions(), registry = new ToolRegistry()
  const old = "纪要：" + "会".repeat(400)
  const seed = state([{ role: "user", content: old }])
  for (let i = 0; i < 120; i++) seed.history.push({ role: "assistant", content: "recent".repeat(60) })
  value(await sessions.save("run", seed))
  value(registerHistoryTools(registry, new SessionHistoryReader(sessions)))
  let requests = 0
  const smith = new Smith({ sessions, registry, currentModel: () => ({
    model: { providerId: "test", modelName: "test" }, supportsTools: true,
    budget: { window: 8000, reserve: 1000, monotonic: true, count: req => JSON.stringify(req).length },
    adapter: { async generate(request) {
      assert.ok(!request.messages.some(message => message.role === "user" && message.content === old))
      const last = request.messages.at(-1)!
      if (++requests === 1) return success({ role: "assistant", content: "",
        calls: [{ id: "search", name: "search_history", args: { query: "纪要" } }] })
      assert.ok(last.role === "tool" && last.result.ok)
      if (requests === 2) {
        assert.equal(last.callId, "search")
        const page = last.result.data as { items: { messageId: string }[] }
        assert.equal(page.items[0].messageId, seed.messageIds![0])
        return success({ role: "assistant", content: "",
          calls: [{ id: "read", name: "read_message", args: { messageId: page.items[0].messageId, offset: 300 } }] })
      }
      assert.equal(last.callId, "read")
      assert.equal((last.result.data as { text: string }).text, old.slice(300))
      return success({ role: "assistant", content: "找到记录" })
    } }
  }) })
  const agent = smith.open({ sessionId: "run", systemPrompt: "", maxModelRequests: 3,
    grants: new Map([["search_history", "resident"], ["read_message", "resident"]]) })
  assert.equal(value(await agent.send("帮我找回之前那条记录")).status, "done")
  assert.equal(requests, 3)
})
