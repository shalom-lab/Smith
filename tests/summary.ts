import assert from "node:assert/strict"
import test from "node:test"
import { failure, success } from "../src/kernel/result.js"
import type { Message, ModelBinding, ModelRequest, ToolSpec } from "../src/kernel/model/adapter.js"
import { buildContext } from "../src/kernel/model/context.js"
import { createSummarizingContextBuilder } from "../src/kernel/model/summary.js"
import { budgetBinding } from "./fixtures/binding.js"

const tools: ToolSpec[] = [{ name: "host-selected-tool", description: "only the model gets the active grants", inputSchema: {} }]
const history: Message[] = [
  { role: "system", content: "host system prefix" },
  { role: "user", content: "old ".repeat(100) },
  { role: "system", content: "private system instruction" },
  { role: "assistant", content: "", calls: [{ id: "a", name: "old-read", args: {} }, { id: "b", name: "old-read", args: {} }] },
  { role: "tool", callId: "b", result: success("2") }, { role: "tool", callId: "a", result: success("1") },
  { role: "assistant", content: "old answer" }, { role: "user", content: "recent" },
  { role: "assistant", content: "recent reply" }, { role: "user", content: "current question" }
]
const budget = { window: 175, reserve: 20, count: (request: ModelRequest) =>
  request.tools.length * 10 + request.messages.reduce((sum, row) => sum + (row.role === "tool" ? 10 : row.content.length), 0) }
const signal = new AbortController().signal
const prompt = "active system prompt"

for (const supportsTools of [true, false]) {
  test("summarizes only omitted complete turns with supportsTools=" + supportsTools, async () => {
    const binding: ModelBinding = { budget, capabilities: { tools: supportsTools, vision: false }, model: { modelId: "m", providerId: "p", maxTokens: 24 },
      adapter: { async generate() { throw new Error("local test must not call an LLM") } } }
    const baseline = buildContext(prompt, history, tools, binding)
    assert(baseline.ok)
    const saved = JSON.stringify(history)
    let calls = 0
    const build = createSummarizingContextBuilder(async (omitted, received) => {
      calls++
      assert.equal(received, signal)
      assert.deepEqual(omitted, [history[1], ...history.slice(3, 7)])
      const snapshot = JSON.stringify(omitted)
      for (const secret of ["system", "recent", "current", "host-selected-tool"]) assert(!snapshot.includes(secret))
      const first = omitted[0]
      if (first.role === "user") first.content = "modified by summarizer"
      return success("archived discussion")
    })
    const result = await build(prompt, history, tools, binding, signal)
    assert(result.ok)
    assert.equal(calls, 1)
    const [system, summary, ...recent] = result.data.messages
    assert.deepEqual(system, { role: "system", content: prompt })
    assert(summary.role === "assistant" && summary.content.includes("历史摘要") && summary.content.includes("archived discussion"))
    assert.deepEqual(recent, baseline.data.messages.slice(1))
    assert.equal(result.data.model, binding.model)
    assert.deepEqual(result.data.tools, baseline.data.tools)
    assert.equal(JSON.stringify(history), saved)
  })
}

test("skips full, current-only or unpaired turns; long and failed summaries preserve baseline", async () => {
  let count = 0
  const build = createSummarizingContextBuilder(async () => { count++; return success("x") })
  const recent = history.slice(-3)
  const binding = budgetBinding(budget)
  assert.deepEqual(await build(prompt, recent, tools, binding, signal), buildContext(prompt, recent, tools, binding))
  const currentOnly: Message[] = [{ role: "user", content: "current" },
    { role: "assistant", content: "old intermediate reply ".repeat(100) },
    { role: "user", content: "additional requirement", steer: true }, { role: "assistant", content: "last" }]
  assert.deepEqual(await build(prompt, currentOnly, tools, binding, signal), buildContext(prompt, currentOnly, tools, binding))
  const incomplete = [history[1], history[3], history[4], history[9]]
  assert.deepEqual(await build(prompt, incomplete, tools, binding, signal), buildContext(prompt, incomplete, tools, binding))
  assert.equal(count, 0)
  const baseline = buildContext(prompt, history, tools, binding)
  for (const summarizer of [async () => failure("failed"), async () => success("x".repeat(1024)),
    async () => { throw new Error("failed") }]) {
    assert.deepEqual(await createSummarizingContextBuilder(summarizer)(prompt, history, tools, binding, signal), baseline)
  }
})

test("cancellation interrupts a summarizer that ignores its signal", { timeout: 1000 }, async () => {
  const controller = new AbortController()
  let called = 0
  const build = createSummarizingContextBuilder(() => { called++; return new Promise(() => {}) })
  const binding = budgetBinding(budget)
  const inFlight = build(prompt, history, tools, binding, controller.signal)
  controller.abort()
  assert(!(await inFlight).ok)
  assert(!(await build(prompt, history, tools, binding, controller.signal)).ok)
  assert.equal(called, 1)
})
