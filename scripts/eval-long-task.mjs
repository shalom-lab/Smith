// Build first, then run: node --env-file-if-exists=.env scripts/eval-long-task.mjs
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { z } from "zod"
import { createOpenAIAdapter, defineTool, failure, MemoryLock, PlanStore, planTool,
  Smith, SQLiteStorage, StoredSessions, success } from "../dist/src/index.js"

const sessionId = "discount-policy"
const crashExit = 73
const prompt = "修复商店折扣配置。整数订单金额 0 至 1000 元，满 100 元减 5%，满 500 元减 12%，其余无折扣，取最高适用档。"
  + "先用 plan 工具成功保存分步计划，再运行现有测试定位错误。修复配置、重新测试并更新计划后，报告验证结果。"
const initial = [{ minimum: 101, percent: 5 }, { minimum: 500, percent: 10 }]
const cases = [0, 99, 100, 499, 500, 1000]
const tierSchema = z.strictObject({ minimum: z.number().int().min(0).max(1000), percent: z.number().int().min(0).max(100) })

function value(result) {
  if (!result.ok) throw Error(result.msg)
  return result.data
}

function discount(tiers, amount) {
  return Math.max(0, ...tiers.filter(tier => tier.minimum <= amount).map(tier => tier.percent))
}

function expected(amount) { return amount >= 500 ? 12 : amount >= 100 ? 5 : 0 }

function modelBinding() {
  const { SMITH_BASE_URL: baseUrl, SMITH_MODEL_NAME: modelId, SMITH_API_PROTOCOL: protocol } = process.env
  if (!baseUrl || !modelId) throw Error("请配置 SMITH_BASE_URL 和 SMITH_MODEL_NAME")
  if (protocol && !["chat-completions", "responses"].includes(protocol)) throw Error("SMITH_API_PROTOCOL 无效")
  const adapter = createOpenAIAdapter({ baseUrl, getApiKey: () => process.env.SMITH_API_KEY, timeoutMs: 60000 }, protocol || undefined)
  return { adapter, model: { providerId: "eval", modelId }, capabilities: { tools: true, vision: false },
    budget: { window: 64000, reserve: 4096, count: req => Buffer.byteLength(JSON.stringify(req)) } }
}

async function fullHistory(sessions) {
  const record = value(await sessions.read(sessionId))
  const { offset, messages } = record.snapshot.conversation
  const older = offset ? value(await sessions.readHistory(sessionId, offset, offset)).messages : []
  return { record, history: [...older, ...messages] }
}

async function evaluate(phase, file) {
  const db = new DatabaseSync(file)
  try {
    const storage = value(SQLiteStorage.open(db))
    const lock = new MemoryLock()
    const sessions = new StoredSessions(storage, undefined, lock)
    const plans = new PlanStore(storage, lock)
    const binding = modelBinding()
    const smith = new Smith({ sessions, currentModel: () => binding })
    const readPolicy = async () => value(await storage.get("policy")) ?? initial
    let observedFailure = false
    value(smith.registry.registerGroup({ tools: [planTool(plans), defineTool({
      name: "read_policy", description: "读取折扣配置。minimum 为含边界的最低金额，percent 为折扣百分比。", readOnly: true,
      inputSchema: z.strictObject({}), execute: async () => success(await readPolicy())
    }), defineTool({
      name: "write_policy", description: "替换全部折扣档位。", idempotent: true,
      inputSchema: z.strictObject({ tiers: z.array(tierSchema).max(12) }), execute: async ({ tiers }) => storage.set("policy", tiers)
    }), defineTool({
      name: "test_policy", description: "用公开用例测试当前配置，列出实际和预期不一致的输入。", readOnly: true,
      inputSchema: z.strictObject({}),
      execute: async () => {
        const tiers = await readPolicy()
        const failures = cases.filter(n => discount(tiers, n) !== expected(n))
          .map(amount => ({ amount, actual: discount(tiers, amount), expected: expected(amount) }))
        if (!failures.length) return success({ passed: cases.length })
        observedFailure = true
        return failure(JSON.stringify(failures))
      }
    })] }))
    const started = []
    // model_start of the next step follows the committed tool results. Exit without any runtime cleanup.
    smith.events.subscribe(event => {
      if (event.type === "task_started") started.push(event)
      if (phase === "first" && observedFailure && event.type === "model_start") {
        console.error("失败测试的结果已保存，正在中断第一个进程。")
        process.exit(crashExit)
      }
    })
    const tools = value(smith.registry.access({ tools: Object.fromEntries(
      ["plan", "read_policy", "write_policy", "test_policy"].map(name => [name, "resident"])) }))
    const runtime = smith.open({ sessionId, systemPrompt: "你负责维护一个独立的商店折扣样例。工具结果是执行依据。",
      tools, allowAskUser: false, maxSteps: 16 })
    if (phase === "first") {
      const result = await runtime.send(prompt)
      if (!result.ok) throw Error(result.msg)
      console.error("首段运行结束，未到达预定中断点：", result.data.status)
      return false
    }

    const state = value(await runtime.state())
    if (state.status !== "stalled") throw Error("重启后的任务应为失联状态，实际为 " + state.status)
    const before = await fullHistory(sessions)
    const task = before.record.snapshot.task
    const readPlan = async () => value(await plans.execute(sessionId, task.taskId, { action: "read" }, new AbortController().signal))
    const originalPlan = await readPlan()
    const result = await runtime.command({ kind: "resume" })
    const after = await fullHistory(sessions)
    const plan = await readPlan()
    const tiers = await readPolicy()
    const callNames = new Map(after.history.flatMap(row => row.role === "assistant"
      ? (row.calls ?? []).map(call => [call.id, call.name]) : []))
    const results = after.history.filter(row => row.role === "tool")
    const lastWrite = results.findLastIndex(row => callNames.get(row.callId) === "write_policy" && row.result.ok)
    const retested = lastWrite >= 0 && results.slice(lastWrite + 1).some(row => callNames.get(row.callId) === "test_policy" && row.result.ok)
    const checks = {
      resumedSameTask: started.length === 0 && after.record.snapshot.task === null,
      noContinuationPrompt: !after.history.slice(before.history.length).some(row => row.role === "user"),
      reproducedFailure: before.history.some(row => row.role === "tool" && callNames.get(row.callId) === "test_policy" && !row.result.ok),
      plannedBeforeCrash: originalPlan.steps.length > 0,
      correctForAllAmounts: Array.from({ length: 1001 }, (_, n) => n).every(n => discount(tiers, n) === expected(n)),
      retestedAfterLastWrite: retested,
      finalPlanCompleted: plan.steps.length > 0 && plan.steps.every(step => step.status === "completed"),
      finished: result.ok && result.data.status === "done"
    }
    console.log(JSON.stringify({ modelId: binding.model.modelId, stepsBeforeCrash: task.steps, tiers,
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
