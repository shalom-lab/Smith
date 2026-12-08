import { MemoryOwnership } from "../src/kernel/session/ownership.js"
import { MemoryStorage } from "../src/kernel/storage/storage.js"
import { PlanStore } from "../src/session/plan.js"
import { registerPlanTool } from "../src/session/tools/plan.js"
import { SessionManager } from "../src/session/manager.js"
import { MemorySessions } from "../src/session/store.js"
import { ToolRegistry } from "../src/kernel/tools/registry.js"
import { failure } from "../src/kernel/result.js"
import type { IStorage } from "../src/kernel/storage/storage.js"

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
const plans = new PlanStore(storage, ownership)
const initialPlan = await plans.execute("direct", "task", { action: "replace", expectedVersion: 0,
  steps: [{ description: "  验证接口  ", status: "pending" }] }, signal)
check(initialPlan.ok && initialPlan.data.steps[0].description === "验证接口", "宿主直调应规范化描述")
const rejected = await plans.execute("direct", "task", { action: "replace", expectedVersion: 1,
  steps: [{ description: "   ", status: "completed" }] }, signal)
check(!rejected.ok && rejected.code === 400, "无效步骤应在写入前被拒绝")
const intact = await plans.execute("direct", "task", { action: "read" }, signal)
check(intact.ok && JSON.stringify(intact.data) === JSON.stringify(initialPlan.data), "失败写入改变了旧计划或版本")
const directory = new SessionManager(storage, new MemorySessions(), undefined, [plans])
const chat = await directory.create()
check(chat.ok, "无法创建带计划的会话")
const legacyKey = JSON.stringify(["smith:plan", chat.data.id, "legacy"])
const unrelated = JSON.stringify(["smith:plan", chat.data.id + "-other", "legacy"])
await storage.set(legacyKey, { version: 1, steps: [] })
await storage.set(unrelated, { version: 1, steps: [] })
check((await run(write, { sessionId: chat.data.id, executionId: "another" })).ok, "无法保存计划")
check((await directory.delete(chat.data.id)).ok && (await directory.delete(chat.data.id)).ok, "会话清理须可重试")
check((await storage.get(legacyKey)).data === null && (await storage.get(unrelated)).data !== null &&
  (await storage.get(JSON.stringify(["smith:plan", chat.data.id, "another"]))).data === null, "未按会话清理全部新旧计划")

// A get/set/remove-only host can report a missing key as an error. Its durable plan
// index must survive a partial deletion and support retry from a freshly opened host.
const records = new MemoryStorage(), metadata = new MemoryStorage(), sessions = new MemorySessions()
let failRemoval: string | undefined
const oldDriver: IStorage = {
  get: key => records.get(key),
  set: (key, value) => records.set(key, value),
  async remove(key) {
    if (key === failRemoval) { failRemoval = undefined; return failure("temporary write failure") }
    if ((await records.get(key)).data === null) return failure("no such key")
    return records.remove(key)
  }
}
const openPlans = () => new PlanStore(oldDriver, ownership)
const openDirectory = () => new SessionManager(metadata, sessions, undefined, [openPlans()])
const first = await openDirectory().create(), second = await openDirectory().create()
check(first.ok && second.ok, "cannot create test sessions")
const planId = (sessionId: string, id: string) => JSON.stringify(["smith:plan", sessionId, id])
for (const sessionId of [first.data.id, second.data.id]) {
  for (const executionId of ["first", "next", "last"]) {
    check((await openPlans().execute(sessionId, executionId, { action: "replace", expectedVersion: 0, steps: [] }, signal)).ok,
      "failed to index a plan")
  }
}
failRemoval = planId(first.data.id, "next")
check(!(await openDirectory().delete(first.data.id)).ok, "did not report partial cleanup")
check((await openDirectory().get(first.data.id)).data !== null, "lost the session before resource cleanup committed")
check((await records.get(planId(first.data.id, "first"))).data === null &&
  (await records.get(planId(first.data.id, "next"))).data !== null, "did not exercise a partial cleanup")
check((await openDirectory().delete(first.data.id)).ok && (await openDirectory().delete(first.data.id)).ok,
  "could not retry cleanup with a strict legacy driver")
check((await openDirectory().get(first.data.id)).data === null && (await openDirectory().get(second.data.id)).data !== null,
  "session directory did not retain the unrelated session")
for (const id of ["first", "next", "last"]) {
  check((await records.get(planId(first.data.id, id))).data === null &&
    (await records.get(planId(second.data.id, id))).data !== null, "incorrect resource cleanup scope")
}
console.log("通过：计划工具的持久化、版本冲突、会话和执行隔离。")
