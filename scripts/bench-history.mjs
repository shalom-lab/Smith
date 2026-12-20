// From the repository root: npm run build && node scripts/bench-history.mjs
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { performance } from "node:perf_hooks"
import { z } from "zod"
import { MemoryLock, MemoryStorage, Smith, StoredSessions, defineTool, success } from "../dist/src/index.js"

const file = "src/kernel/tools/registry.ts"
const lines = (await readFile(new URL("../" + file, import.meta.url), "utf8")).split(/\r?\n/)
const sectionCount = Math.ceil(lines.length / 16)
const toolName = "read_source_excerpt"
const budget = { window: 16000, reserve: 1024, monotonic: true,
  count: request => Buffer.byteLength(JSON.stringify(request)) }

function excerpt(section) {
  const start = section * 16
  return { file, startLine: start + 1, lines: lines.slice(start, start + 16) }
}

function call(index) {
  return { id: "read-" + index, name: toolName, args: { section: index % sectionCount } }
}

function seedHistory(turns) {
  const history = []
  for (let index = 0; index < turns; index++) {
    const invocation = call(index)
    history.push({ role: "user", content: "Read the next source excerpt." },
      { role: "assistant", content: "", calls: [invocation] },
      { role: "tool", callId: invocation.id, result: success(excerpt(invocation.args.section)) },
      { role: "assistant", content: "Read the requested excerpt." })
  }
  return history.map((message, index) => ({ ...message, id: "seed-" + index }))
}

// Keep byte counting out of timed iterations.
class MeasuredStorage extends MemoryStorage {
  measure = false
  bytesRead = 0
  bytesWritten = 0
  async get(key) {
    const result = await super.get(key)
    if (this.measure && result.ok) this.bytesRead += Buffer.byteLength(JSON.stringify(result.data))
    return result
  }
  async set(key, value) {
    if (this.measure) this.bytesWritten += Buffer.byteLength(JSON.stringify(value))
    return super.set(key, value)
  }
  async applyBatch(changes) {
    if (this.measure) for (const change of changes) if ("value" in change) this.bytesWritten += Buffer.byteLength(JSON.stringify(change.value))
    return super.applyBatch(changes)
  }
}

async function benchmark(turns) {
  const storage = new MeasuredStorage()
  const sessions = new StoredSessions(storage, undefined, new MemoryLock())
  const sessionId = "bench"
  const history = seedHistory(turns)
  const initial = await sessions.replace(sessionId, { conversation: { prompt: "Assist.", messages: history, offset: 0 },
    task: null, unverified: [], approvalRules: [] })
  assert.ok(initial.ok, initial.msg)

  let next = turns
  let modelRequests = 0
  let executions = 0
  const adapter = { async generate(request) {
    assert.ok(budget.count(request) <= budget.window - budget.reserve)
    modelRequests++
    if (request.messages.at(-1)?.role === "user") {
      return success({ role: "assistant", content: "", calls: [call(next++)] })
    }
    assert.equal(request.messages.at(-1)?.role, "tool")
    return success({ role: "assistant", content: "Read the requested excerpt." })
  } }
  const binding = { model: { providerId: "bench", modelId: "scripted" }, capabilities: { tools: true, vision: false }, budget, adapter }
  const smith = new Smith({ sessions, currentModel: () => binding })
  const registered = smith.registry.registerGroup({ tools: [defineTool({
    name: toolName, description: "Read a section of a source file.", readOnly: true,
    inputSchema: z.strictObject({ section: z.number().int().min(0).max(sectionCount - 1) }),
    execute: async ({ section }) => { executions++; return success(excerpt(section)) }
  })] })
  assert.ok(registered.ok, registered.msg)
  const tools = smith.registry.access({ tools: { [toolName]: "resident" } })
  assert.ok(tools.ok, tools.msg)
  const runtime = smith.open({ sessionId, systemPrompt: "Assist.", maxSteps: 2, allowAskUser: false, tools: tools.data })
  const timings = []
  for (let run = 0; run < 9; run++) {
    storage.measure = run === 8
    const start = performance.now()
    const outcome = await runtime.send("Read the next source excerpt.")
    const elapsed = performance.now() - start
    assert.equal(outcome.data?.status, "done", outcome.msg)
    if (run >= 3 && run < 8) timings.push(elapsed)
  }
  assert.equal(executions, 9)
  assert.equal(modelRequests, 18)
  return { turns, seedKiB: Math.round(Buffer.byteLength(JSON.stringify(history)) / 1024),
    medianMs: Number(timings.sort((a, b) => a - b)[2].toFixed(2)),
    readKiB: Math.round(storage.bytesRead / 1024), writtenKiB: Math.round(storage.bytesWritten / 1024) }
}

const counts = process.argv.slice(2).map(Number)
assert.ok(counts.every(value => Number.isSafeInteger(value) && value > 0), "Expected positive turn counts")
const results = []
for (const count of counts.length ? counts : [20, 200, 2000]) results.push(await benchmark(count))
console.table(results)
