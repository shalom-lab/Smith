import assert from "node:assert/strict"
import test from "node:test"
import { success, type Result } from "../src/kernel/result.js"
import { SessionHistoryReader } from "../src/session/history-reader.js"
import { MemorySessions } from "../src/session/store.js"
import { Smith } from "../src/smith.js"
import { historyTools } from "../src/session/tools/history.js"
import type { Message } from "../src/interfaces/model.js"
import type { StoredMessage } from "../src/interfaces/task.js"
import { toolbox } from "./fixtures/runtime.js"

function value<T>(result: Result<T>): T {
  assert.ok(result.ok, result.msg)
  return result.data
}

/** 写入一段完整历史，返回带 ID 的消息。 */
async function seed(sessions: MemorySessions, id: string, history: Message[]): Promise<StoredMessage[]> {
  const messages = history.map((message, index) => ({ ...message, id: id + "-" + index }) as StoredMessage)
  value(await sessions.replace(id, { conversation: { prompt: "system prompt", messages, offset: 0 }, task: null, unverified: [], approvalRules: [] }))
  return messages
}

class CountingSessions extends MemorySessions {
  pagesRead = 0
  override readHistory(id: string, before: number, limit: number) {
    this.pagesRead++
    return super.readHistory(id, before, limit)
  }
}

test("bounded history reads use stable IDs and UTF-16 continuation offsets, newest first", async () => {
  const sessions = new CountingSessions()
  const history: Message[] = Array.from({ length: 100 }, (_, i) => ({ role: "user", content: "sample " + i }))
  history.push({ role: "assistant", content: "x🚀" + "sample".repeat(600) })
  const messages = await seed(sessions, "one", history)
  const reader = new SessionHistoryReader(sessions)
  const first = value(await reader.search("one", { query: "sample", limit: 2 }))
  const latest = messages.at(-1)!.id
  assert.deepEqual(first.items.map(x => x.messageId), [latest, messages[99].id])
  assert.ok(first.items[0].snippet.length <= 192)
  const start = value(await reader.readMessage("one", { messageId: latest, length: 2 }))
  assert.deepEqual([start.text, start.nextOffset], ["x", 1])
  assert.equal(value(await reader.readMessage("one", { messageId: latest, offset: start.nextOffset, length: 2 })).text, "🚀")
  assert.equal((await reader.readMessage("one", { messageId: latest, offset: 2 })).ok, false)
  assert.equal((await reader.readMessage("one", { messageId: latest, length: 2049 })).ok, false)
  const second = value(await reader.search("one", { query: "sample", limit: 2, beforeId: first.nextBeforeId }))
  assert.deepEqual(second.items.map(x => x.messageId), [messages[98].id, messages[97].id])
  assert.deepEqual(value(await reader.search("one", { query: "sample 0" })).items.map(x => x.messageId), [messages[0].id])
  assert.ok(sessions.pagesRead > 0, "早于近期窗口的消息应按页读取")
  assert.equal((await reader.search("one", { query: "sample", beforeId: "deleted" })).code, 409)
  assert.equal((await reader.search("one", { query: "sample" }, AbortSignal.abort())).ok, false)
})

test("browsing without a keyword recovers recent references across pages in the current session", async () => {
  const sessions = new MemorySessions()
  const messages = await seed(sessions, "current", [{ role: "assistant", content: "已写入 文章/易经.md" },
    ...Array.from({ length: 36 }, (_, n) => ({ role: "user" as const, content: "之前的话题 " + n })),
    { role: "system", content: "system-only" },
    { role: "assistant", content: "", calls: [{ id: "c", name: "write_file", args: { text: "private body" } }] },
    { role: "tool", callId: "c", result: success("private receipt") },
    { role: "assistant", content: " \t" }, { role: "assistant", content: "你指的是哪个文件？" }])
  await seed(sessions, "other", [{ role: "assistant", content: "另一段会话.md" }])
  const tools = toolbox(historyTools(new SessionHistoryReader(sessions)), { tools: { search_history: "resident" } })
  const run = (input: unknown) => tools.call("search_history", input, { task: { sessionId: "current", taskId: "turn" } })
  const first = value(await run({ role: "assistant", limit: 1 }))
  assert.deepEqual(first, { items: [{ messageId: messages.at(-1)!.id, role: "assistant", offset: 0,
    snippet: "你指的是哪个文件？" }], nextBeforeId: messages.at(-1)!.id })
  assert.deepEqual(value(await run({ role: "assistant", limit: 1, beforeId: messages.at(-1)!.id })),
    { items: [{ messageId: messages[0].id, role: "assistant", offset: 0, snippet: "已写入 文章/易经.md" }] })
  assert.equal((await run({ query: " " })).ok, false)
  assert.equal((await run({ sessionId: "other" })).ok, false)
})

test("history tools respect grants and return only visible conversation text in the task's session", async () => {
  const sessions = new MemorySessions()
  const first = await seed(sessions, "first", [{ role: "system", content: "private" },
    { role: "assistant", content: "public", calls: [{ id: "call", name: "internal", args: { private: 1 } }] },
    { role: "tool", callId: "call", result: success("private") }])
  const second = await seed(sessions, "second", [{ role: "user", content: "foreign" }])
  const tools = toolbox(historyTools(new SessionHistoryReader(sessions)))
  const call = (tool: string, input: unknown) => tools.call(tool, input, { task: { sessionId: "first", taskId: "run" } })
  assert.deepEqual(value(await call("search_history", { query: "private" })), { items: [] })
  assert.equal((await call("search_history", { query: "foreign", sessionId: "second" })).ok, false)
  const ungranted = toolbox(historyTools(new SessionHistoryReader(sessions)), { tools: {} })
  assert.equal((await ungranted.call("read_message", { messageId: first[1].id })).code, 403)
  for (const messageId of [first[0].id, first[2].id, second[0].id])
    assert.equal((await call("read_message", { messageId })).code, 404)
  const publicRow = value(await call("read_message", { messageId: first[1].id }))
  assert.deepEqual(publicRow, { messageId: first[1].id, role: "assistant", text: "public", totalLength: 6, offset: 0 })
})

test("an executing Smith agent can retrieve an archived message outside its current model context", async () => {
  const sessions = new MemorySessions()
  const old = "纪要：" + "会".repeat(400)
  const history: Message[] = [{ role: "user", content: old }]
  for (let i = 0; i < 120; i++) history.push({ role: "assistant", content: "recent".repeat(60) })
  const messages = await seed(sessions, "run", history)
  let requests = 0
  const smith = new Smith({ sessions, currentModel: () => ({
    model: { providerId: "test", modelId: "test" }, capabilities: { tools: true, vision: false },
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
        assert.equal(page.items[0].messageId, messages[0].id)
        return success({ role: "assistant", content: "",
          calls: [{ id: "read", name: "read_message", args: { messageId: page.items[0].messageId, offset: 300 } }] })
      }
      assert.equal(last.callId, "read")
      assert.equal((last.result.data as { text: string }).text, old.slice(300))
      return success({ role: "assistant", content: "找到记录" })
    } }
  }) })
  value(smith.registry.registerGroup({ tools: historyTools(new SessionHistoryReader(sessions)) }))
  const agent = smith.open({ sessionId: "run", systemPrompt: "", maxSteps: 3,
    tools: value(smith.registry.access({ tools: { search_history: "resident", read_message: "resident" } })) })
  assert.equal(value(await agent.send("帮我找回之前那条记录")).status, "done")
  assert.equal(requests, 3)
})
