import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import { type ToolDefinition, failure, success, UNKNOWN_OUTCOME, type OperationOutcome } from "../src/index.js"
import { harness, must, say } from "./fixtures/runtime.js"

test("verified retry preserves evidence through denial and refuses an already completed write", async () => {
  let status: OperationOutcome = { status: "unknown" }
  let writes = 0
  const write: ToolDefinition = { name: "write", description: "save", inputSchema: z.object({}),
    async checkOutcome() { return success(status) },
    async prepare() { return success({ preconditionToken: "preview", preview: "confirm" }) },
    async executeApproved() { return success(++writes) } }
  const h = harness({ tools: [write], grants: { tools: { write: { visibility: "resident", permission: "ask" } } },
    steps: [() => say("denied")] })
  const call = { id: "c", name: "write", args: {} }
  must(await h.sessions.replace("s1", {
    conversation: { prompt: "test", messages: [
      { id: "u", role: "user", content: "save" },
      { id: "a", role: "assistant", content: "", calls: [call] },
      { id: "r", role: "tool", callId: "c", result: failure("unknown", UNKNOWN_OUTCOME) }
    ], offset: 0 },
    task: null, approvalRules: [], unverified: [{ operationId: "op", taskId: "t", call, historyIndex: 2 }]
  }))
  const retry = () => h.open().command({ kind: "retryOperation", operationId: "op", requireNotCompleted: true })
  assert.equal((await retry()).code, 409)
  status = { status: "not_completed" }
  const ask = must(await retry())
  assert.ok(ask.status === "suspended" && ask.suspension.reason === "approval")
  must(await h.open().command({ kind: "deny", callId: ask.suspension.callId }))
  assert.equal(must(await h.sessions.read("s1"))!.snapshot.unverified.length, 1)
  status = { status: "completed", result: success("done") }
  assert.equal((await retry()).code, 409)
  assert.equal(writes, 0)
  assert.equal(must(await h.sessions.read("s1"))!.snapshot.unverified.length, 0)
})
