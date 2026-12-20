import assert from "node:assert/strict"
import test from "node:test"
import type { Message, ModelBinding, ModelRequest } from "../src/kernel/model/adapter.js"
import { buildContext, type Budget } from "../src/kernel/model/context.js"
import { contextUsageSchema, measureContextUsage, type ContextSectionKind } from "../src/kernel/model/context-usage.js"
import { success, type Result } from "../src/kernel/result.js"

function data<T>(result: Result<T>): T {
  assert.ok(result.ok, result.msg)
  return result.data
}

const bytes: Budget = { unit: "bytes", window: 4096, reserve: 512, monotonic: true,
  count: request => new TextEncoder().encode(JSON.stringify(request)).length }

test("usage accounts for the exact final request with its host unit and without exposing the request", () => {
  const sources = new WeakMap<Message, ContextSectionKind>()
  const injected: Message[] = (["instructions", "memory", "plan", "workspace"] as const).map(kind => {
    const message: Message = { role: "system", content: "private-" + kind }
    sources.set(message, kind)
    return message
  })
  const request: ModelRequest = {
    model: { providerId: "p", modelId: "m", maxTokens: 2000 },
    tools: [{ name: "find", description: "private-tool", inputSchema: { type: "object" } }],
    messages: [{ role: "system", content: "private-prompt" }, ...injected,
      { role: "user", content: "private-正文" }, { role: "assistant", content: "",
        calls: [{ id: "x", name: "find", args: { value: "private-argument" } }],
        continuation: { scope: "private-model", data: "private-replay" } },
      { role: "tool", callId: "x", result: success("private-result") }]
  }
  const usage = data(measureContextUsage(request, bytes, sources))
  assert.equal(usage.used, bytes.count(request))
  assert.equal(usage.reserved, 512)
  assert.equal(usage.remaining, 4096 - 512 - usage.used)
  assert.equal(usage.estimated, true)
  assert.equal(usage.unit, "bytes")
  assert.equal(usage.usedPercent, usage.used / 4096 * 100)
  const categories = usage.breakdown.map(row => row.category)
  assert.deepEqual(categories.sort(), ["overhead", "system", "instructions", "plan", "memory", "workspace",
    "tools", "toolCalls", "toolResults", "conversation"].sort())
  assert.equal(usage.breakdown.reduce((sum, row) => sum + row.amount, 0), usage.used)
  assert.ok(usage.breakdown.every(row => row.amount > 0 && row.percent === row.amount / usage.window * 100))
  assert(!JSON.stringify(usage).includes("private"))
  assert.deepEqual(contextUsageSchema.parse(usage), usage)
  assert.ok(!contextUsageSchema.safeParse({ ...usage, usedPercent: usage.usedPercent + 1 }).success)
})

test("token, byte, unit, and legacy counters reserve the same amount in selection and inspection", () => {
  for (const unit of ["tokens", "bytes", "units", undefined] as const) {
    const budget: Budget = { unit, window: 8, reserve: 2, count: req => req.messages.length }
    const binding: ModelBinding = { budget, model: { providerId: "p", modelId: "m", maxTokens: 6 },
      capabilities: { tools: false, vision: false }, adapter: { async generate() { throw Error("unused") } } }
    const history: Message[] = [{ role: "user", content: "A" }, { role: "assistant", content: "A" },
      { role: "user", content: "B" }]
    const request = data(buildContext("system", history, [], binding))
    const usage = data(measureContextUsage(request, budget))
    const modelTokens = unit === "tokens" || unit === undefined
    assert.equal(request.messages.length, modelTokens ? 2 : 4)
    assert.equal(usage.reserved, modelTokens ? 6 : 2)
    assert.equal(usage.remaining, modelTokens ? 0 : 2)
    assert.equal(usage.unit, unit ?? "units")
  }
})

test("counters that reject partial projections or produce negative marginal costs still return the intact total", () => {
  const request: ModelRequest = { tools: [], messages: [
    { role: "system", content: "hidden" }, { role: "user", content: "visible" }
  ] }
  for (const count of [
    (r: ModelRequest) => r.messages.length === 2 ? 10 : 30,
    (r: ModelRequest) => { if (r.messages.length !== 2) throw Error("partial"); return 10 }
  ]) {
    const usage = data(measureContextUsage(request, { window: 10, reserve: 2, count }))
    assert.equal(usage.remaining, 0)
    assert.deepEqual(usage.breakdown, [{ category: "unattributed", amount: 10, percent: 100 }])
  }
  assert.ok(!measureContextUsage(request, { ...bytes, reserve: -1 }).ok)
  assert.ok(!measureContextUsage(request, { ...bytes, count: () => NaN }).ok)
})

test("inspecting a host request cannot change the payload sent to the adapter", () => {
  const request: ModelRequest = { tools: [], messages: [{ role: "user", content: "visible" }] }
  const counter: Budget = { window: 100, reserve: 10, count(req) {
    const row = req.messages[0]
    if (row?.role === "user") row.content = "modified by counter"
    return req.messages.length
  } }
  data(measureContextUsage(request, counter))
  assert.deepEqual(request.messages, [{ role: "user", content: "visible" }])
})

test("total-only telemetry counts once while preserving the full reported budget", () => {
  const request: ModelRequest = { messages: [{ role: "system", content: "brief" }, { role: "user", content: "hello" }], tools: [] }
  const detailed = data(measureContextUsage(request, bytes))
  let calls = 0
  const total = data(measureContextUsage(request, { ...bytes, usageBreakdown: false,
    count(r) { calls++; return bytes.count(r) } }))
  assert.equal(calls, 1)
  assert.deepEqual(total, { ...detailed, breakdown: [{ category: "unattributed", amount: detailed.used, percent: detailed.usedPercent }] })
  assert.ok(contextUsageSchema.safeParse(total).success)
})
