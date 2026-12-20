import { failure, type Budget, type LLMAdapter, type ModelBinding, type ModelConfig } from "../../src/index.js"

const defaultBudget: Budget = {
  window: 80_000,
  reserve: 500,
  count: request => JSON.stringify(request).length
}

/** Wrap a bare Budget for context builders that now require ModelBinding. */
export function budgetBinding(budget: Budget, supportsTools = true): ModelBinding {
  return {
    model: { providerId: "local", modelId: "budget" },
    capabilities: { tools: supportsTools, vision: false },
    budget,
    adapter: { async generate() { return failure("budget-only fixture") } }
  }
}

/** Build a ModelBinding for tests. Prefer this over the removed RuntimeOptions model+budget arm. */
export function testBinding(
  adapter: LLMAdapter,
  options: {
    budget?: Budget
    model?: ModelConfig
    supportsTools?: boolean
    routeKey?: string
  } = {}
): ModelBinding {
  return {
    adapter,
    budget: options.budget ?? defaultBudget,
    model: options.model ?? { providerId: "test", modelId: "test" },
    capabilities: { tools: options.supportsTools ?? true, vision: false },
    ...(options.routeKey !== undefined && { routeKey: options.routeKey })
  }
}

export function currentTestModel(
  adapter: LLMAdapter,
  options?: Parameters<typeof testBinding>[1]
): { currentModel(): ModelBinding } {
  const binding = testBinding(adapter, options)
  return { currentModel: () => binding }
}
