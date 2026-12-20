import assert from "node:assert/strict"
import { test } from "node:test"
import { buildContext, buildPagedContext, type Budget } from "../src/kernel/model/context.js"
import type { Message, ModelBinding } from "../src/kernel/model/adapter.js"
import { failure, success } from "../src/kernel/result.js"
import { budgetBinding } from "./fixtures/binding.js"

const signal = new AbortController().signal
const countRows: Budget = { window: 17, reserve: 1, count: request => request.messages.length }
const binding: ModelBinding = {
  model: { providerId: "test", modelId: "example" },
  adapter: { async generate() { return failure("unused") } }, capabilities: { tools: true, vision: false }, budget: countRows
}
const history: Message[] = []
for (let i = 0; i < 27; i++) {
  history.push({ role: "user", content: "task " + i },
    { role: "assistant", content: "", calls: [{ id: "call" + i, name: "lookup", args: {} }] },
    { role: "tool", callId: "call" + i, result: success(i) },
    { role: "user", content: "followup", steer: true },
    { role: "assistant", content: "done " + i })
}

function paged(rows: Message[], pageSize: number) {
  const start = Math.max(0, rows.length - pageSize)
  const source = { history: rows.slice(start), historyOffset: start }
  const prepend = async () => {
    const from = Math.max(0, source.historyOffset - pageSize)
    source.history = [...rows.slice(from, source.historyOffset), ...source.history]
    source.historyOffset = from
    return success(undefined)
  }
  return { source, prepend }
}

test("paged projection matches full-history selection across turns, partial exchanges and budget boundaries", async () => {
  for (const rows of [history, history.slice(0, -1), history.slice(0, -2)]) {
    for (const supportsTools of [true, false]) {
      for (const window of [4, 7, 16, 33, 73, 200]) {
        const selection = { ...binding, capabilities: { tools: supportsTools, vision: false }, budget: { ...countRows, window } }
        const eager = buildContext("Smith", rows, [], selection)
        const optimized = { ...selection, budget: { ...selection.budget, monotonic: true } }
        const { source, prepend } = paged(rows, 9)
        assert.deepEqual(await buildPagedContext("Smith", source, [], optimized, signal, prepend), eager)
        assert.deepEqual(buildContext("Smith", rows, [], optimized), eager)
      }
    }
  }
})

test("oversized recent turns skip older pages and the model receives detached messages", async () => {
  const { source } = paged(history, 25)
  const outcome = await buildPagedContext("Smith", source, [], budgetBinding({ ...countRows, monotonic: true }),
    signal, async () => failure("older page was read"))
  assert(outcome.ok)
  const answer = outcome.data.messages.at(-1)
  assert(answer?.role === "assistant")
  answer.content = "mutated"
  assert.notDeepEqual(source.history.at(-1), answer)
})

test("the first older page that proves the bound ends storage reads", async () => {
  const rows: Message[] = Array.from({ length: 80 }, (_, i) => ({ role: "user", content: String(i) }))
  const { source, prepend } = paged(rows, 3)
  let reads = 0
  const outcome = await buildPagedContext("", source, [], budgetBinding({ ...countRows, window: 6, monotonic: true }), signal,
    () => ++reads === 1 ? prepend() : Promise.resolve(failure("unneeded page read")))
  assert.deepEqual(outcome, buildContext("", rows, [], budgetBinding({ ...countRows, window: 6 })))
  assert.equal(reads, 1)
})

test("an arbitrary host counter can fit a full history even when shorter suffixes exceed its budget", async () => {
  const { source, prepend } = paged(history, 10)
  const budget: Budget = { window: 20, reserve: 1, count: req => req.messages.length > 100 ? 1 : 100 }
  const binding = budgetBinding(budget)
  const full = buildContext("Smith", history, [], binding)
  const singlePage = await buildPagedContext("Smith", source, [], binding, signal, prepend)
  assert.deepEqual(singlePage, full)
  assert.equal(source.historyOffset, 0)
  const batched = paged(history, 10)
  let reads = 0
  const result = await buildPagedContext("Smith", batched.source, [], binding, signal, async pages => {
    assert.equal(pages, Infinity)
    reads++
    batched.source.history = history
    batched.source.historyOffset = 0
    return success(undefined)
  })
  assert.deepEqual(result, full)
  assert.equal(reads, 1)
})

test("a page read that fails, makes no progress or gets cancelled terminates context building", async () => {
  const { source } = paged(history, 2)
  const budget = budgetBinding({ ...countRows, monotonic: true })
  const pageError = failure("cannot load page", 503)
  assert.deepEqual(await buildPagedContext("", source, [], budget, signal, async () => pageError), pageError)
  assert.equal((await buildPagedContext("", source, [], budget, signal, async () => success(undefined))).ok, false)
  const controller = new AbortController()
  assert.equal((await buildPagedContext("", source, [], budget, controller.signal, async () => {
    controller.abort()
    return success(undefined)
  })).ok, false)
})
