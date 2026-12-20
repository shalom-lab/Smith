import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import { defineTool, EventBus, MemoryStorage, PromptManager, promptPresetTools, success, ToolRegistry,
  type Result } from "../src/index.js"
import { toolbox } from "./fixtures/runtime.js"

function value<T>(result: Result<T>): T {
  assert.ok(result.ok, result.msg)
  return result.data
}

test("preset tools expose only user shortcuts, page results and read complete Unicode text", async () => {
  const db = new MemoryStorage()
  const system = new PromptManager(db)
  const user = new PromptManager(db, undefined, undefined, "user")
  const hidden = value(await system.create({ name: "private", content: "system only", isDefault: true }))
  const review = value(await user.create({ name: "Release review", content: "A🚀B", isDefault: true }))
  const style = value(await user.create({ name: "Chinese style", description: "review", content: "/exit" }))
  assert.equal(promptPresetTools(system).ok, false)
  const tools = toolbox(value(promptPresetTools(user)))
  const run = (name: string, args: unknown) => tools.call(name, args)
  const page = z.object({ items: z.array(z.strictObject({ id: z.string(), name: z.string(), description: z.string(),
    isDefault: z.boolean() })), nextCursor: z.string().nullable() })
  const first = page.parse(value(await run("list_prompt_presets", { query: "REVIEW", limit: 1 })))
  assert.equal(first.items.length, 1)
  assert.equal(first.nextCursor, first.items[0].id)
  const last = page.parse(value(await run("list_prompt_presets", { query: "REVIEW", limit: 1, cursor: first.nextCursor })))
  assert.equal(last.nextCursor, null)
  assert.deepEqual([first.items[0].id, last.items[0].id].sort(), [review.id, style.id].sort())
  for (const [offset, content, nextOffset] of [[0, "A", 1], [1, "🚀", 3], [3, "B", null]] as const)
    assert.deepEqual(value(await run("read_prompt_preset", { offset, length: 2 })), { id: review.id, content, nextOffset })
  assert.deepEqual(value(await run("read_prompt_preset", { id: style.id })), { id: style.id, content: "/exit", nextOffset: null })
  for (const args of [{ id: hidden.id }, { offset: 2 }, { kind: "system" }])
    assert.equal((await run("read_prompt_preset", args)).ok, false)
  const listOnly = toolbox(value(promptPresetTools(user)), { tools: { list_prompt_presets: "resident" } })
  assert.equal((await listOnly.call("read_prompt_preset", {})).ok, false)
})

test("prompt preset tools register as one batch and roll back when a name is taken", () => {
  const bus = new EventBus()
  const registry = new ToolRegistry(bus)
  const prompts = new PromptManager(new MemoryStorage(), undefined, undefined, "user")
  const announced: string[] = []
  bus.subscribe(event => { if (event.type === "tool_registered") announced.push(event.detail) })
  value(registry.register(defineTool({ name: "read_prompt_preset", description: "host", readOnly: true, inputSchema: z.object({}), execute: async () => success(null) })))
  announced.length = 0
  assert.equal(registry.registerGroup({ tools: value(promptPresetTools(prompts)) }).ok, false)
  assert.equal(registry.get("list_prompt_presets"), undefined)
  assert.deepEqual(announced, [])
  value(registry.unregister("read_prompt_preset"))
  value(registry.registerGroup({ tools: value(promptPresetTools(prompts)) }))
  assert.deepEqual(registry.describe("read_prompt_preset")?.category, "prompt")
})
