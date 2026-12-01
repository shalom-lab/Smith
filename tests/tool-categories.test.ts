import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import {
  AgentRuntime, MemorySessions, MemoryStorage, StorageWorkspaceFiles, ToolRegistry, registerFileTools, registerMcpTools, success,
  type Grant, type LLMAdapter, type ToolSearchPage
} from "../src/index.js"
import { currentTestModel } from "./fixtures/binding.js"

const input = z.object({})
const handler = async () => success(null)

test("catalog entries keep their functional category independently of their installation source", () => {
  const registry = new ToolRegistry()
  assert.ok(registerFileTools(registry, new StorageWorkspaceFiles(new MemoryStorage(), "project")).ok)
  assert.ok(registry.register("read_file_alias", "file helper", input, handler).ok)
  assert.ok(registry.registerBuiltinGroup(group => group.register("legacy_builtin", "old group", input, handler)).ok)
  assert.ok(registry.register("diagram", "Draw", input, handler, undefined, { category: "graphics" }).ok)
  assert.ok(registry.registerBuiltinGroup("graphics", group => group.register("layout", "Arrange", input, handler)).ok)
  assert.ok(registry.registerCatalog([{ name: "remote_lookup", description: "Lookup",
    source: { kind: "mcp", namespace: "editor", remoteName: "lookup" }, category: "file",
    inputSchema: { type: "object" }, handler }]).ok)
  for (const [name, category, source] of [
    ["read_file", "file", "builtin"], ["write_file", "file", "builtin"], ["edit_file", "file", "builtin"],
    ["search_tools", "discovery", "builtin"], ["expand_tool", "discovery", "builtin"],
    ["ask_user", "interaction", "builtin"], ["spawn_agent", "delegation", "builtin"],
    ["read_file_alias", "other", "local"], ["legacy_builtin", "other", "builtin"],
    ["remote_lookup", "file", "mcp"], ["diagram", "graphics", "local"], ["layout", "graphics", "builtin"]
  ]) {
    const info = registry.describe(name)
    assert.equal(info?.category, category, name)
    assert.equal(info?.source.kind, source, name)
    assert.deepEqual(registry.list().find(item => item.name === name), info)
  }
  assert.deepEqual(registry.list("graphics").map(tool => tool.name).sort(), ["diagram", "layout"])
  assert.deepEqual(registry.list("discovery").map(tool => tool.name).sort(), ["expand_tool", "search_tools"])
})

test("invalid nested categories cannot partially install a catalog", () => {
  const registry = new ToolRegistry()
  for (const invalid of ["file/preview", "file.preview"]) {
    const result = registry.registerCatalog(["file", invalid].map((category, i) => ({
      name: "item" + i, description: "Lookup", category, inputSchema: { type: "object" }, handler
    })))
    assert.equal(result.ok, false, invalid)
    assert.equal(registry.describe("item0"), undefined)
    assert.equal(registry.describe("item1"), undefined)
  }
})

test("MCP categories come from host configuration while remote names retain their source identity", async () => {
  const registry = new ToolRegistry()
  const names = ["open", "inspect"]
  const linked = await registerMcpTools(registry, "editor", {
    async listTools() { return { tools: names.map(name => ({ name, category: "external", inputSchema: { type: "object" } })) } },
    async callTool() { throw Error("catalog inspection should not execute a tool") }
  }, new AbortController().signal, { categoryFor: name => name === "open" ? "file" : undefined })
  assert.ok(linked.ok, linked.msg)
  assert.deepEqual(linked.data.map(name => registry.describe(name)?.category), ["file", "other"])
  assert.deepEqual(registry.describe(linked.data[0])?.source, { kind: "mcp", namespace: "editor", remoteName: "open" })
})

test("model-driven category discovery paginates only authorized matches and keeps metadata off wire schemas", async () => {
  const registry = new ToolRegistry()
  const names = ["alpha", "beta", "denied", "hidden", "no_grant"]
  assert.ok(registry.registerCatalog(names.map(name => ({
    name, description: "Lookup " + name, category: "file", inputSchema: { type: "object" }, handler
  }))).ok)
  assert.ok(registry.register("file_lookup", "Lookup beta file helper", input, handler).ok)
  const grants = new Map<string, Grant>([
    ["alpha", "resident"], ["beta", "discoverable"], ["denied", { visibility: "resident", permission: "deny" }],
    ["hidden", "internal"], ["file_lookup", "discoverable"]
  ])
  const model: LLMAdapter = { async generate(request) {
    for (const tool of request.tools) {
      assert.deepEqual(Object.keys(tool).sort(), ["description", "inputSchema", "name"])
    }
    assert.ok(request.tools.some(tool => tool.name === "alpha"))
    assert.ok(!request.tools.some(tool => ["beta", "hidden", "denied", "no_grant", "file_lookup"].includes(tool.name)))
    const last = request.messages.at(-1)
    const search = (id: string, args: object) => success({ role: "assistant" as const, content: "",
      calls: [{ id, name: "search_tools", args }] })
    if (last?.role === "user") return search("first", { category: "file", limit: 1 })
    assert.ok(last?.role === "tool" && last.result.ok)
    const page = last.result.data as ToolSearchPage
    assert.ok(page.items.every(item => item.category === "file" && !("inputSchema" in item)))
    if (last.callId === "first") {
      assert.deepEqual(page.items.map(item => item.name), ["alpha"])
      assert.ok(page.hasMore && page.nextCursor)
      return search("next", { category: "file", limit: 1, cursor: page.nextCursor })
    }
    assert.equal(page.hasMore, false)
    assert.deepEqual(page.items.map(item => item.name), ["beta"])
    if (last.callId === "next") return search("narrow", { category: "file", query: "lookup beta" })
    assert.equal(last.callId, "narrow")
    return success({ role: "assistant", content: "done" })
  } }
  const scope = registry.scope(grants)
  assert.deepEqual(scope.list("file").map(item => item.name).sort(), ["alpha", "beta"])
  const runtime = new AgentRuntime({ sessionId: "categories", systemPrompt: "Smith",
    sessions: new MemorySessions(), tools: scope, ...currentTestModel(model, { budget: { window: 4096, reserve: 50, count: () => 100 } }),
    allowAskUser: false, maxModelRequests: 4 })
  const catalog = runtime.listTools()
  assert.deepEqual(catalog.filter(item => item.category === "file").map(item => item.name).sort(), ["alpha", "beta"])
  assert.deepEqual(runtime.listTools("file"), catalog.filter(item => item.category === "file"))
  assert.equal(catalog.find(item => item.name === "expand_tool")?.category, "discovery")
  assert.ok(!catalog.some(item => item.name === "ask_user" || item.name === "spawn_agent"))
  const result = await runtime.run("find the matching tools")
  assert.ok(result.ok && result.data.status === "done", result.msg)
})

test("old custom scopes cannot expose unrelated results on a category-filtered search", async () => {
  const legacy = { name: "legacy", description: "Legacy result", source: { kind: "local" as const }, supportsApproval: false }
  const file = { ...legacy, name: "matching", category: "file" }
  const registry = new ToolRegistry()
  for (const paged of [false, true]) {
    const runtime = new AgentRuntime({ sessionId: "legacy-" + paged, systemPrompt: "Smith", sessions: new MemorySessions(),
      tools: { ...registry.scope(new Map()), list: () => [legacy, file],
        search() { assert.fail("category search used unfiltered legacy search") },
        searchPage: paged ? () => success({ items: [file, legacy], hasMore: false }) : undefined
      },
      ...currentTestModel({ async generate({ messages }) {
        const last = messages.at(-1)
        if (last?.role === "user") return success({ role: "assistant", content: "", calls: [
          { name: "search_tools", id: "filtered", args: { query: "result", category: "file" } }
        ] })
        assert.ok(last?.role === "tool" && !last.result.ok)
        assert.equal(last.result.data, null)
        assert.doesNotMatch(last.result.msg, /Legacy result|unfiltered legacy search/)
        return success({ role: "assistant", content: "done" })
      } }, { budget: { window: 4096, reserve: 50, count: () => 100 } }), maxModelRequests: 2
    })
    assert.deepEqual(runtime.listTools("file").map(item => item.name), ["matching"])
    assert.equal(runtime.listTools("other")[0]?.name, "legacy")
    const result = await runtime.run("find files")
    assert.ok(result.ok && result.data.status === "done", result.msg)
  }
})
