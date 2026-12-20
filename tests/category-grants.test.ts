import assert from "node:assert/strict"
import test from "node:test"
import { success } from "../src/core/result.js"
import type { ModelBinding } from "../src/model/adapter.js"
import { Orchestrator } from "../src/orchestration/orchestrator.js"
import { Smith } from "../src/smith.js"
import { createToolGrants } from "../src/tools/category-grants.js"
import { ToolRegistry, type Grant } from "../src/tools/registry.js"
import { registerFileTools } from "../src/tools/workspace.js"
import type { WorkspaceFiles } from "../src/workspace/files.js"

const files: WorkspaceFiles = {
  async readText() { return success({ text: "article", revision: "v1" }) },
  async writeText() { return success({ revision: "v2" }) }
}

test("category grants capture installed tools; explicit names take precedence and retain normal name semantics", () => {
  const registry = new ToolRegistry()
  const beforeInstall = createToolGrants(registry, { categories: { file: "resident" } })
  assert.ok(registerFileTools(registry, files).ok)
  assert.equal(beforeInstall.get("read_file"), undefined)

  const approval: Grant = { visibility: "discoverable", permission: "ask" }
  const grants = createToolGrants(registry, { categories: { file: "resident", interaction: "resident" },
    tools: { write_file: approval } })
  approval.permission = "allow"
  const scope = registry.scope(grants)
  assert.ok(scope.visible([]).some(tool => tool.name === "read_file"))
  assert.ok(!scope.visible([]).some(tool => tool.name === "write_file"))
  assert.equal(scope.permission("write_file"), "ask")
  assert.equal(grants.get("ask_user"), undefined)

  for (const tool of registry.list().filter(tool => tool.category === "file")) assert.ok(registry.unregister(tool.name).ok)
  assert.ok(registerFileTools(registry, files).ok)
  assert.equal(scope.permission("read_file"), "deny")
  assert.equal(scope.permission("write_file"), "ask")
  const renewed = createToolGrants(registry, { categories: { file: "resident" } })
  assert.equal(registry.scope(renewed).permission("read_file"), "allow")
})

test("a role's category tools stay subject to the parent's current grants through dispatch", async () => {
  const parent = new Map<string, Grant>([["read_file", "resident"]])
  let requests = 0, reads = 0
  const binding: ModelBinding = {
    model: { providerId: "fixture", modelId: "test" }, capabilities: { tools: true, vision: false },
    budget: { window: 65536, reserve: 128, count: request => JSON.stringify(request).length },
    adapter: { async generate(request) {
      requests++
      const last = request.messages.at(-1)
      if (requests === 1) {
        assert.ok(request.tools.some(tool => tool.name === "read_file"))
        assert.ok(!request.tools.some(tool => tool.name === "write_file" || tool.name === "spawn_agent"))
        parent.delete("read_file")
        return success({ role: "assistant", content: "", calls: [{ id: "read", name: "read_file", args: { path: "article.md" } }] })
      }
      assert.equal(last?.role, "tool")
      assert.ok(last?.role === "tool" && !last.result.ok)
      return success({ role: "assistant", content: "access revoked" })
    } }
  }
  const smith = new Smith({ currentModel: () => binding })
  assert.ok(registerFileTools(smith.registry, { ...files, async readText(path, signal) {
    reads++; return files.readText(path, signal)
  } }).ok)
  const grants = createToolGrants(smith.registry, { categories: { file: "resident" } })
  const roles = new Map([["reader", { grants, systemPrompt: "review", maxModelRequests: 2 }]])
  const delegated = new Orchestrator(smith, { roles, concurrency: 1 }).delegation(parent, ["reader"])
  const result = await delegated.spawn!({ role: "reader", task: "read the article" },
    { agentId: "parent", traceId: "trace" }, new AbortController().signal)
  assert.ok(result.ok, result.msg)
  assert.equal(result.data.text, "access revoked")
  assert.equal(reads, 0)
  assert.equal(requests, 2)
})

test("category grants cannot authorize another registry's names, directly or through nested roles", async () => {
  const foreign = new ToolRegistry()
  assert.ok(registerFileTools(foreign, files).ok)
  const rules = { categories: { file: "resident" } } as const
  const foreignGrants = createToolGrants(foreign, rules)
  const observed: string[][] = []
  const binding: ModelBinding = {
    model: { providerId: "fixture", modelId: "test" }, capabilities: { tools: true, vision: false },
    budget: { window: 65536, reserve: 128, count: request => JSON.stringify(request).length },
    adapter: { async generate({ messages, tools }) {
      const first = messages[0]
      if (first.role === "system" && first.content === "leaf") {
        observed.push(tools.map(tool => tool.name))
        return success({ role: "assistant", content: "leaf done" })
      }
      return messages.at(-1)?.role === "tool" ? success({ role: "assistant", content: "middle done" }) :
        success({ role: "assistant", content: "", calls: [{ id: "delegate", name: "spawn_agent", args: { role: "leaf", task: "list tools" } }] })
    } }
  }
  const smith = new Smith({ currentModel: () => binding })
  assert.ok(registerFileTools(smith.registry, files).ok)
  const local = createToolGrants(smith.registry, rules)
  assert.equal(smith.registry.scope(foreignGrants).permission("read_file"), "deny")
  for (const [parent, leaf] of [[foreignGrants, local], [local, foreignGrants], [local, local]]) {
    const roles = new Map([
      ["middle", { grants: local, systemPrompt: "middle", maxModelRequests: 2, delegates: ["leaf"] }],
      ["leaf", { grants: leaf, systemPrompt: "leaf", maxModelRequests: 1 }]
    ])
    const delegation = new Orchestrator(smith, { roles, concurrency: 2, maxDepth: 2 }).delegation(parent, ["middle"])
    const answer = await delegation.spawn!({ role: "middle", task: "delegate" },
      { agentId: "root", traceId: "trace" }, new AbortController().signal)
    assert.ok(answer.ok, answer.msg)
  }
  assert.deepEqual(observed.map(names => names.includes("read_file")), [false, false, true])
})
