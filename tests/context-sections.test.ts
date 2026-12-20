import assert from "node:assert/strict"
import test from "node:test"
import {
  Smith, buildContext, buildPagedContext, createSummarizingContextBuilder, measureContextUsage, success,
  type Budget, type ContextSection, type Message, type ModelBinding, type ModelRequest, type Result
} from "../src/index.js"
import { budgetBinding } from "./fixtures/binding.js"

const signal = new AbortController().signal
const textCount = (request: ModelRequest) => request.messages.reduce((sum, message) =>
  sum + (message.role === "tool" ? JSON.stringify(message.result).length : message.content.length), 0)
const budget: Budget = { window: 1024, reserve: 10, unit: "units", monotonic: true, count: textCount }
const model = { providerId: "fixture", modelId: "local" }
function data<T>(result: Result<T>): T { assert.ok(result.ok, result.msg); return result.data }

test("instructions and opt-in materials keep their source, role, and order only in the request", () => {
  const sections: ContextSection[] = [
    { kind: "workspace", content: "cwd-A" }, { kind: "instructions", content: "trusted-host" },
    { kind: "memory", content: "look up old files" }, { kind: "plan", content: "write report" },
    { kind: "workspace", content: "   " }
  ]
  const history: Message[] = [{ role: "user", content: "question" }]
  const request = data(buildContext("base", history, [], budgetBinding(budget), { sections }))
  assert.deepEqual(request.messages.map(row => row.role), ["system", "system", "user", "user", "user", "user"])
  assert.deepEqual(request.messages.slice(0, 2), [{ role: "system", content: "base" }, { role: "system", content: "trusted-host" }])
  for (const [i, sample] of ["cwd-A", "look up old files", "write report"].entries()) {
    const row = request.messages[2 + i]
    assert.ok(row.role === "user" && row.content.includes(sample))
    assert.deepEqual(Object.keys(row).sort(), ["content", "role"])
  }
  assert.deepEqual(history, [{ role: "user", content: "question" }])
  const usage = data(measureContextUsage(request, budget))
  for (const kind of ["instructions", "memory", "workspace", "plan"])
    assert.ok(usage.breakdown.some(part => part.category === kind && part.amount > 0))
  assert.equal(usage.breakdown.find(part => part.category === "conversation")?.amount, "question".length)
})

test("keep the latest complete turn and the active input before optional references; skip a large reference as a whole", () => {
  const history: Message[] = [{ role: "user", content: "required question" },
    { role: "assistant", content: "required answer" }, { role: "user", content: "which one?" }]
  const brief: ContextSection[] = [{ kind: "instructions", content: "host" }, { kind: "plan", content: "tiny" }]
  const sections: ContextSection[] = [brief[0], { kind: "workspace", content: "giant".repeat(800) }, brief[1]]
  const expected = data(buildContext("base", history, [], budgetBinding(budget), { sections: brief }))
  const tight = { ...budget, window: budget.reserve + textCount(expected) }
  assert.deepEqual(data(buildContext("base", history, [], budgetBinding(tight), { sections })), expected)
  const onlyConversation = data(buildContext("base", history, [], budgetBinding(budget), { sections: [brief[0]] }))
  assert.deepEqual(data(buildContext("base", history, [], budgetBinding({ ...tight, window: tight.window - 1 }), { sections })), onlyConversation)
  const mandatory = [{ kind: "instructions" as const, content: "p".repeat(2000) }]
  assert.ok(!buildContext("base", history, [], budgetBinding(budget), { sections: mandatory }).ok)
})

test("paged and eager selection agree on both attribution and history across reference budget boundaries", async () => {
  const rows: Message[] = []
  for (let i = 0; i < 47; i++)
    rows.push({ role: "user", content: "question" + i }, { role: "assistant", content: "answer" + i })
  const sections: ContextSection[] = [{ kind: "instructions", content: "h" },
    { kind: "memory", content: "m".repeat(22) }, { kind: "plan", content: "note" }]
  for (const window of [40, 60, 71, 95, 125, 600, 2000]) {
    const counter = { ...budget, window }
    const eager = data(buildContext("base", rows, [], budgetBinding({ ...counter, monotonic: false }), { sections }))
    const source = { history: rows.slice(-5), historyOffset: rows.length - 5 }
    const paged = data(await buildPagedContext("base", source, [], budgetBinding(counter), signal, async () => {
      source.historyOffset = Math.max(0, source.historyOffset - 5)
      source.history = rows.slice(source.historyOffset)
      return success(undefined)
    }, sections))
    assert.deepEqual(paged, eager)
    assert.deepEqual(data(measureContextUsage(paged, counter)), data(measureContextUsage(eager, counter)))
  }
})

test("custom builders count pinned instructions during selection and include only budgeted references", async () => {
  const requests: ModelRequest[] = []
  const binding: ModelBinding = { model, budget: { ...budget, window: 130 }, capabilities: { tools: true, vision: false }, adapter: {
    async generate(request) { requests.push(request); return success({ role: "assistant", content: "ok" }) }
  } }
  const smith = new Smith({ currentModel: () => binding })
  let summarized = 0
  const builder = createSummarizingContextBuilder(async omitted => {
    summarized++
    assert.ok(!JSON.stringify(omitted).includes("host-material"))
    return success("short")
  })
  let builderCalls = 0
  const pin = "host-material".repeat(5)
  const open = () => smith.open({ sessionId: "s", systemPrompt: "Smith",
    contextSections: [{ kind: "instructions", content: pin }, { kind: "workspace", content: "oversize".repeat(1000) }],
    buildContext: async (prompt, rows, tools, selection, abort) => {
      builderCalls++
      assert.ok(!JSON.stringify(rows).includes("host-material"))
      const counter = "budget" in selection ? selection.budget : selection
      assert.equal(counter.count({ messages: [], tools: [] }), pin.length)
      return builder(prompt, rows, tools, selection, abort)
    }
  })
  const runtime = open()
  assert.equal((await runtime.context.previewUsage("x")).code, 501)
  assert.equal(builderCalls, 0)
  data(await runtime.send("q".repeat(42)))
  data(await open().send("follow-up question"))
  assert.equal(builderCalls, 2)
  assert.equal(summarized, 1)
  for (const request of requests) {
    const usage = data(measureContextUsage(request, binding.budget))
    assert.equal(usage.breakdown.find(p => p.category === "instructions")?.amount, pin.length)
    assert.ok(!usage.breakdown.some(p => p.category === "workspace"))
    assert.ok(usage.used + usage.reserved <= usage.window)
  }
  const state = data(await smith.sessions.read("s"))
  assert.ok(state && !JSON.stringify(state.snapshot.conversation.messages).includes("host-material"))
})
