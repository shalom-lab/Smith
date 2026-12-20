import assert from "node:assert/strict"
import test from "node:test"
import { MemoryStorage, Orchestrator, ProjectManager, Smith, StorageWorkspaceFiles, projectFileTools, success,
  type AgentRole, type JsonValue, type LLMAdapter, type ModelBinding, type Reply, type Result, type ToolGrantRules } from "../src/index.js"

function value<T>(result: Result<T>): T {
  assert.ok(result.ok, result.msg)
  return result.data
}
function model(generate: LLMAdapter["generate"]): ModelBinding {
  return { adapter: { generate }, capabilities: { tools: true, vision: false }, model: { providerId: "test", modelId: "test" },
    budget: { window: 8000, reserve: 100, count: () => 2 } }
}
const call = (name: string, args: JsonValue): Result<Reply> => success({
  role: "assistant", content: "", calls: [{ id: "call", name, args }]
})

test("delegated responders and their nested workers share the granting task's project scope", async () => {
  const store = new MemoryStorage(), projects = new ProjectManager(store)
  const project = value(await projects.create("Project", { label: "original", workspaceId: "primary" }))
  const root = model(async ({ messages }) => {
    if (messages.at(-1)?.role === "user") {
      value(await projects.attach(project.id, { label: "late", workspaceId: "late", mode: "read-write" }))
      return call("ask_user", { responder: "reviewer", questions: [{ id: "q", kind: "text", prompt: "Which roots?" }] })
    }
    return success({ role: "assistant", content: "done" })
  })
  const grants: ToolGrantRules = { tools: { list_mounts: "resident" } }
  const smith = new Smith({ currentModel: () => root })
  const files = new StorageWorkspaceFiles(store, "test")
  value(smith.registry.registerGroup({ tools: projectFileTools(projects, project.id, () => files) }))
  let observed: unknown
  const roles = new Map<string, AgentRole>([
    ["reviewer", { grants, delegates: ["reader"], maxSteps: 2, systemPrompt: "review",
      currentModel: () => model(async ({ messages }) => messages.at(-1)?.role === "user"
        ? call("spawn_agent", { role: "reader", task: "list" })
        : success({ role: "assistant", content: JSON.stringify([{ questionId: "q", text: "read" }]) })) }],
    ["reader", { grants, maxSteps: 2, systemPrompt: "read",
      currentModel: () => model(async ({ messages }) => {
        const last = messages.at(-1)
        if (last?.role !== "tool") return call("list_mounts", {})
        observed = value(last.result)
        return success({ role: "assistant", content: "read" })
      }) }]
  ])
  const pool = new Orchestrator(smith, { roles, concurrency: 2, maxDepth: 2 })
  const parent = smith.open({ sessionId: "parent", systemPrompt: "", tools: value(smith.registry.access(grants)),
    captureToolScope: () => projects.snapshot(project.id), delegation: pool.delegation(["reviewer"]) })
  assert.equal(value(await parent.send("ask")).status, "done")
  assert.ok(observed)
  assert.match(JSON.stringify(observed), /original/)
  assert.doesNotMatch(JSON.stringify(observed), /late/)
})
