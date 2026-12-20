import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { z } from "zod"
import { SUSPEND_REASONS, suspensionSchema, taskCheckpointSchema, type TaskState } from "../src/interfaces/task.js"
import { TOOL_ERRORS, type ToolDefinition, type ToolResult } from "../src/interfaces/tools.js"
import { queuedMessageSchema } from "../src/interfaces/persistence.js"

const src = resolve(dirname(fileURLToPath(import.meta.url)), "../../src/interfaces")
const call = { id: "c1", name: "write_file", args: { path: "a.txt" } }
const task = (patch: Record<string, unknown> = {}) => ({
  taskId: "t1", steps: 0, stepLimit: 8, expanded: [], pending: [], denied: [], suspension: null, ...patch
})

test("a task is running or suspended for exactly one of four reasons", () => {
  assert.deepEqual([...SUSPEND_REASONS], ["question", "approval", "budget", "error"])
  const suspensions = [
    { reason: "question", callId: "c1", ask: { questions: [{ kind: "text", id: "q", prompt: "路径？" }] } },
    { reason: "approval", callId: "c1", preview: "写入 a.txt", token: "v1", inputKey: "key" },
    { reason: "budget" },
    { reason: "error", code: 500, message: "模型请求失败" }
  ]
  assert.deepEqual(suspensions.map(value => suspensionSchema.parse(value).reason), [...SUSPEND_REASONS])
  assert.equal(suspensionSchema.safeParse({ reason: "stalled" }).success, false)
  assert.equal(taskCheckpointSchema.safeParse(task()).success, true)
  const states: TaskState["status"][] = ["idle", "running", "suspended", "stalled"]
  assert.equal(states.length, 4)
})

test("task checkpoints reject contradictory states", () => {
  assert.equal(taskCheckpointSchema.safeParse(task({ steps: 9 })).success, false)
  assert.equal(taskCheckpointSchema.safeParse(task({ suspension: { reason: "budget" } })).success, false)
  assert.equal(taskCheckpointSchema.safeParse(task({ steps: 8, suspension: { reason: "budget" } })).success, true)
  assert.equal(taskCheckpointSchema.safeParse(task({
    pending: [{ call, operationId: "op1", started: true }], suspension: { reason: "error", code: 1, message: "x" }
  })).success, false)
  assert.equal(taskCheckpointSchema.safeParse(task({
    pending: [{ call, operationId: "op1" }], suspension: { reason: "approval", callId: "other", preview: "", token: "", inputKey: "key" }
  })).success, false)
  assert.equal(taskCheckpointSchema.safeParse(task({ status: "running" })).success, false)
})

test("a definition has exactly one execution path", () => {
  const input = z.object({ path: z.string() })
  const query: ToolDefinition<{ path: string }> = {
    name: "read_file", description: "读文件", inputSchema: input, readOnly: true,
    execute: async args => ({ ok: true, code: 0, data: args.path, msg: "", notifyType: "silent" })
  }
  const write: ToolDefinition<{ path: string }> = {
    name: "write_file", description: "写文件", inputSchema: input, idempotent: true,
    prepare: async () => ({ ok: true, code: 0, data: { preview: "写入", preconditionToken: "v1" }, msg: "", notifyType: "silent" }),
    executeApproved: async () => ({ ok: true, code: 0, data: null, msg: "", notifyType: "silent" })
  }
  // @ts-expect-error a tool cannot have both execution modes
  const both: ToolDefinition = { ...query, prepare: write.prepare, executeApproved: write.executeApproved }
  // @ts-expect-error a tool must have an execution mode
  const neither: ToolDefinition = { name: "x", description: "x", inputSchema: input }
  const registry: ToolDefinition[] = [query, write]
  assert.deepEqual(registry.map(def => "execute" in def), [true, false])
  assert.ok(both && neither)
})

test("tool results are success, failure or a request to suspend", () => {
  const results: ToolResult<string>[] = [
    { ok: true, code: 0, data: "x", msg: "", notifyType: "silent" },
    { ok: false, code: 404, data: null, msg: "不存在", notifyType: "toast" },
    { suspend: { questions: [{ kind: "text", id: "q", prompt: "继续吗？" }] } }
  ]
  assert.deepEqual(results.map(result => "suspend" in result ? "suspend" : result.ok), [true, false, "suspend"])
  const codes = Object.values(TOOL_ERRORS)
  assert.equal(new Set(codes).size, codes.length)
  assert.ok(!(codes as number[]).includes(0))
})

test("queued input holds only user messages", () => {
  assert.equal(queuedMessageSchema.safeParse({ id: "m1", text: "改成 b", taskId: "t1", createdAt: 1 }).success, true)
  assert.equal(queuedMessageSchema.safeParse({ id: "m1", text: "", taskId: null, createdAt: 1 }).success, false)
  assert.equal(queuedMessageSchema.safeParse({ id: "m1", kind: "approve", taskId: null, createdAt: 1 }).success, false)
})

test("new contracts drop the retired execution vocabulary", () => {
  const retired = /\b(executionId|rounds|maxModelRequests|consumedInputIds|acknowledge|ScopedTools|(?:Direct|Approvable|Approval|Guarded)Tool|Turn[A-Z]\w*|internal)\b/
  for (const file of ["task.ts", "tools.ts", "persistence.ts", "runtime.ts", "orchestration.ts"]) {
    const text = readFileSync(resolve(src, file), "utf8")
    assert.equal(text.match(retired)?.[0], undefined, file)
  }
})
