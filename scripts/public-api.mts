// Compile against the public package after building. No imports from src or dist.
import { OPENAI_COMPATIBLE_PRESETS, OpenAICompatibleAdapter, OpenAIResponsesAdapter,
  ProviderManager, MemoryStorage, Smith, createOpenAIAdapter, resolveOpenAIProtocol, testModel,
  failure, success, type AgentInput, type ResponseFormat, type ReasoningEffort, type ModelModality,
  type ModelBinding, type Result, type Reply, type ProviderConfig } from "smith-agent-harness"
import { type LLMAdapter, type ModelCatalogAdapter } from "smith-agent-harness/interfaces"
import { type OpenAICompatibleOptions } from "smith-agent-harness/adapters/openai"

const legacy: Result<Reply> = { ok: false, data: null, code: 401, msg: "denied", notifyType: "toast" }
const adapter: LLMAdapter = { async generate() { return legacy } }
const binding: ModelBinding = { adapter, model: { providerId: "p", modelId: "m" }, capabilities: { tools: true, vision: false },
  budget: { window: 4096, reserve: 512, count: () => 1 } }
new Smith({ currentModel: () => binding }).open({ sessionId: "s", systemPrompt: "" })
const image: AgentInput = { text: "", images: [{ url: "https://example.org/image.png", detail: "auto" }] }
const reasoningEffort: ReasoningEffort = "low"
const responseFormat: ResponseFormat = { type: "json_object" }
const inputModalities: readonly ModelModality[] = ["text", "image"]
const vision: ModelBinding = { ...binding, model: { ...binding.model, responseFormat, reasoningEffort },
  capabilities: { tools: false, vision: true, inputModalities, reasoning: true, structuredOutput: true } }
const runtime = new Smith({ currentModel: () => vision }).open({ sessionId: "vision", systemPrompt: "" })
const result = await runtime.run(image)
if (result.ok && result.data.status === "done") void result.data.structured
runtime.inputQueue.add(["text", image])
runtime.context.previewUsage(image)
const presets: readonly { id: "openai" | "deepseek" | "openrouter"; name: string; baseUrl: string;
  protocol: "responses" | "chat-completions" }[] = OPENAI_COMPATIBLE_PRESETS
const signal = new AbortController().signal
for (const preset of presets) {
  const options: OpenAICompatibleOptions = { baseUrl: preset.baseUrl, getApiKey: () => "fixture" }
  const provider: ProviderConfig = { ...preset, models: [{ id: "m" }] }
  const manager = new ProviderManager(new MemoryStorage(), async () => failure("missing"), async () => success(undefined))
  const checked: Promise<Result<void>> = manager.test(provider, signal)
  manager.save(provider, signal)
  const created = await manager.save({ ...provider,
    models: [{ id: "m", capabilities: { contextWindowTokens: 8192, maxOutputTokens: 512 } }]
  }, signal, { expectedRevision: null })
  if (created.ok) {
    const expectedRevision = created.data.revision
    manager.save({ ...created.data, name: "renamed" }, signal)
    manager.save(provider, signal, { expectedRevision })
    manager.remove(provider.id, { expectedRevision })
  }
  manager.discoverModels({ ...provider, models: [] }, () => createOpenAIAdapter(options), signal)
  const bound: Promise<Result<ModelBinding>> = manager.bind({ providerId: provider.id, modelId: "m" },
    (info, model, key) => ({ adapter: createOpenAIAdapter({ baseUrl: info.baseUrl, getApiKey: () => key },
      model.protocol), budget: binding.budget }), signal)
  void bound
  const endpoints: (LLMAdapter & ModelCatalogAdapter)[] = [
    createOpenAIAdapter(options, resolveOpenAIProtocol(options.baseUrl)),
    new OpenAICompatibleAdapter(options), new OpenAIResponsesAdapter(options)
  ]
  for (const endpoint of endpoints) {
    endpoint.listModels(signal)
    const probe: Promise<Result<void>> = testModel({ adapter: endpoint, model: binding.model }, signal)
    const reply: Promise<Result<Reply>> = endpoint.generate({ messages: [], tools: [] }, signal)
    void [checked, probe, reply]
  }
}

// Local tools share one installation even when each has a different input and output type.
import { z } from "zod"
import { createToolGrants, defineTool, ToolRegistry, type ToolContext } from "smith-agent-harness"
import type { ToolDefinition, ToolPreviewContext } from "smith-agent-harness/interfaces"

const lookup = defineTool({
  name: "lookup", title: "查询", description: "Look up a word", readOnly: true,
  inputSchema: z.object({ word: z.string().trim() }), outputSchema: z.object({ word: z.string() }),
  async execute({ word }, ctx: ToolContext) {
    ctx.reportProgress("lookup")
    return success({ word: word.toLowerCase() })
  }
})
const edit = defineTool({
  name: "edit", description: "Edit an item", inputSchema: z.object({ item: z.number() }),
  prepare({ item }, ctx: ToolPreviewContext) {
    ctx.signal.throwIfAborted()
    return success({ preview: item.toFixed(), preconditionToken: "v1" })
  },
  executeApproved({ item }, token, ctx) {
    return success({ item, token, operationId: ctx.operationId })
  }
})
const registry = new ToolRegistry()
const tools: readonly ToolDefinition[] = [lookup, edit]
const installed = registry.registerGroup({ category: "vocabulary", tools })
if (installed.ok) {
  const grants = createToolGrants(registry, { categories: { vocabulary: "resident" },
    tools: { edit: { visibility: "resident", permission: "ask" } } })
  new Smith({ currentModel: () => binding, registry }).open({ sessionId: "tools", systemPrompt: "", grants,
    allowToolDiscovery: false, allowAskUser: false })
  installed.data.dispose()
}
registry.register(lookup)
registry.register("legacy", "Legacy", z.object({}), async () => success(null))
// @ts-expect-error a conditional writer must specify how to commit
defineTool({ name: "incomplete", description: "", inputSchema: edit.inputSchema, prepare: () => success({ preview: "x", preconditionToken: "v1" }) })
// @ts-expect-error returns a number where the output schema expects a string
defineTool({ name: "wrong", description: "", inputSchema: z.object({}), outputSchema: z.string(), execute: () => success(1) })
