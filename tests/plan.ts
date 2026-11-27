import { MemoryOwnership } from "../src/session/ownership.js"
import { MemoryStorage } from "../src/storage/storage.js"
import { registerPlanTool } from "../src/tools/plan.js"
import { ToolRegistry } from "../src/tools/registry.js"

function check(value: unknown, message: string): asserts value { if (!value) throw new Error(message) }
const storage = new MemoryStorage()
const ownership = new MemoryOwnership()
function createScope() {
  const registry = new ToolRegistry()
  check(registerPlanTool(registry, storage, ownership).ok, "计划工具注册失败")
  return registry.scope(new Map([["plan", "resident"]]))
}
const write = { action: "replace", expectedVersion: 0, steps: [{ description: "验证接口", status: "completed" }] }
const signal = new AbortController().signal
const execution = { sessionId: "conversation", executionId: "task" }
const run = (args: unknown, context = execution) => createScope().execute("plan", args, [], signal, undefined, undefined, context)
const races = await Promise.all([run(write), run(write)])
check(races.filter(r => r.ok).length === 1 && races.some(r => r.code === 409), "并发写入覆盖了计划")
const restored = await run({ action: "read" })
check(restored.ok && JSON.stringify(restored.data) === JSON.stringify({ version: 1, steps: write.steps }), "计划未恢复")
for (const context of [{ ...execution, sessionId: "other" }, { ...execution, executionId: "next" }]) {
  const other = await run({ action: "read" }, context)
  check(other.ok && JSON.stringify(other.data) === '{"version":0,"steps":[]}', "发生跨任务计划泄露")
}
check(!(await createScope().execute("plan", write, [], signal)).ok, "缺少任务绑定仍执行计划")
check(!(await run({ ...write, expectedVersion: 1, executionId: "next" })).ok, "模型可切换计划命名空间")
console.log("通过：计划工具的持久化、版本冲突、会话和执行隔离。")
