// Build first, then run: node --env-file-if-exists=.env scripts/eval-long-task.mjs
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { z } from "zod"
import { createOpenAIAdapter, failure, MemoryOwnership, PlanStore, registerPlanTool,
  Smith, SQLiteStorage, StoredSessions, success } from "../dist/src/index.js"

const sessionId = "discount-policy"
const crashExit = 73
const prompt = "修复商店折扣配置。整数订单金额 0 至 1000 元，满 100 元减 5%，满 500 元减 12%，其余无折扣，取最高适用档。"
  + "先用 plan 工具成功保存分步计划，再运行现有测试定位错误。修复配置、重新测试并更新计划后，报告验证结果。"
const initial = [{ minimum: 101, percent: 5 }, { minimum: 500, percent: 10 }]
const cases = [0, 99, 100, 499, 500, 1000]
const policySchema = z.object({ tiers: z.array(z.object({
  minimum: z.number().int().min(0).max(1000), percent: z.number().int().min(0).max(100)
})).max(12) })

function value(result) {
  if (!result.ok) throw Error(result.msg)
  return result.data
}

function discount(tiers, amount) {
  return Math.max(0, ...tiers.filter(tier => tier.minimum <= amount).map(tier => tier.percent))
}

function expected(amount) { return amount >= 500 ? 12 : amount >= 100 ? 5 : 0 }

async function evaluate(phase, file) {
  const db = new DatabaseSync(file)
  try {
    const storage = value(SQLiteStorage.open(db))
    const owner = new MemoryOwnership()
    const sessions = new StoredSessions(storage, undefined, owner)
    const plans = new PlanStore(storage, owner)
    const { SMITH_BASE_URL: baseUrl, SMITH_MODEL_NAME: modelId, SMITH_API_PROTOCOL: protocol } = process.env
    if (!baseUrl || !modelId) throw Error("请配置 SMITH_BASE_URL 和 SMITH_MODEL_NAME")
    if (protocol && !["chat-completions", "responses"].includes(protocol)) throw Error("SMITH_API_PROTOCOL 无效")
    const adapter = createOpenAIAdapter({ baseUrl, getApiKey: () => process.env.SMITH_API_KEY, timeoutMs: 60000 }, protocol || undefined)
    const binding = { adapter, model: { providerId: "eval", modelId }, capabilities: { tools: true, vision: false },
      budget: { window: 64000, reserve: 4096, count: req => Buffer.byteLength(JSON.stringify(req)) } }
    const smith = new Smith({ sessions, currentModel: () => binding })
    value(registerPlanTool(smith.registry, plans))
    const readPolicy = async () => value(await storage.get("policy")) ?? initial
    value(smith.registry.register("read_policy", "读取折扣配置。minimum 为含边界的最低金额，percent 为折扣百分比。",
      z.object({}), async () => success(await readPolicy())))
    value(smith.registry.register("write_policy", "替换全部折扣档位。", policySchema,
      async ({ tiers }) => storage.set("policy", tiers)))
    let observedFailure = false
    value(smith.registry.register("test_policy", "用公开用例测试当前配置，列出实际和预期不一致的输入。", z.object({}), async () => {
      const tiers = await readPolicy()
      const failures = cases.filter(n => discount(tiers, n) !== expected(n))
        .map(amount => ({ amount, actual: discount(tiers, amount), expected: expected(amount) }))
      if (failures.length) {
        observedFailure = true
        return failure(JSON.stringify(failures))
      }
      return success({ passed: cases.length })
    }))
    // model_start follows the committed tool batch. Exit without running runtime cleanup.
    smith.events.subscribe(event => {
      if (phase === "first" && observedFailure && event.type === "model_start") {
        console.error("失败测试的回执已保存，正在中断第一个进程。")
        process.exit(crashExit)
      }
    })
    const grants = new Map(["plan", "read_policy", "write_policy", "test_policy"].map(name => [name, "resident"]))
    const runtime = smith.open({ sessionId, systemPrompt: "你负责维护一个独立的商店折扣样例。工具结果是执行依据。",
      grants, allowAskUser: false, maxModelRequests: 16 })
    if (phase === "first") {
      const result = await runtime.run(prompt)
      if (!result.ok) throw Error(result.msg)
      console.error("首段运行结束，未到达预定中断点：", result.data.status)
      return false
    }

    const before = value(await sessions.load(sessionId))
    if (!before?.active) throw Error("未找到中断时的活动快照")
    const readPlan = async task => value(await plans.execute(sessionId, task, { action: "read" }, new AbortController().signal))
    const originalPlan = await readPlan(before.taskId)
    const result = await runtime.resumeTask(before.taskId)
    const final = value(await sessions.load(sessionId))
    const plan = await readPlan(final.taskId)
    const tiers = await readPolicy()
    const callNames = new Map(final.history.flatMap(row => row.role === "assistant"
      ? (row.calls ?? []).map(call => [call.id, call.name]) : []))
    const receipts = final.history.filter(row => row.role === "tool")
    const lastWrite = receipts.findLastIndex(row => callNames.get(row.callId) === "write_policy" && row.result.ok)
    const retested = lastWrite >= 0 && receipts.slice(lastWrite + 1).some(row => callNames.get(row.callId) === "test_policy" && row.result.ok)
    const checks = {
      sameTask: before.taskId === final.taskId,
      sameTrace: Boolean(before.origin?.traceId && before.origin.traceId === final.origin?.traceId),
      noContinuationPrompt: !final.history.slice(before.history.length).some(row => row.role === "user"),
      reproducedFailure: before.history.some(row => row.role === "tool" && callNames.get(row.callId) === "test_policy" && !row.result.ok),
      plannedBeforeCrash: originalPlan.steps.length > 0,
      correctForAllAmounts: Array.from({ length: 1001 }, (_, n) => n).every(n => discount(tiers, n) === expected(n)),
      retestedAfterLastWrite: retested,
      finalPlanCompleted: plan.steps.length > 0 && plan.steps.every(step => step.status === "completed"),
      finished: result.ok && result.data.status === "done"
    }
    console.log(JSON.stringify({ modelId,
      roundsBeforeCrash: before.rounds, finalTaskRounds: final.rounds, tiers,
      planBeforeCrash: originalPlan.steps, finalPlan: plan.steps, checks }, null, 2))
    if (!result.ok) throw Error(result.msg)
    return Object.values(checks).every(Boolean)
  } finally { db.close() }
}

function run() {
  const file = join(tmpdir(), "smith-eval-" + randomUUID() + ".sqlite")
  try {
    for (const phase of ["first", "restart"]) {
      const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), phase, file], { stdio: "inherit" })
      if (child.error) throw child.error
      if (phase === "first" && child.status === crashExit) continue
      return child.status === 0 && phase === "restart"
    }
  } finally {
    for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(file + suffix, { force: true })
  }
}

try {
  const [phase, file] = process.argv.slice(2)
  const passed = phase ? await evaluate(phase, file) : run()
  process.exitCode = passed ? 0 : 1
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
