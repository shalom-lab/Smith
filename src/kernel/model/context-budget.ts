import { failure, success } from "../result.js"
import type { Result } from "../../interfaces/result.js"
import { budgetUnits, type ModelBinding, type ModelConfig, type ModelRequest, type Budget } from "../../interfaces/model.js"

export { budgetUnits } from "../../interfaces/model.js"

export type { BudgetUnit } from "../../interfaces/model.js"

/** Model limits may tighten the host budget. A byte or unit count cannot be converted to tokens. */
export function applyModelLimits(binding: ModelBinding): ModelBinding {
  const { capabilities: { contextWindowTokens, maxOutputTokens }, budget, model } = binding
  const limitWindow = budget.unit === "tokens" && contextWindowTokens !== undefined && contextWindowTokens < budget.window
  const reservedTokens = budget.unit === "tokens" && budget.reserve > 0 ? budget.reserve : undefined
  const maxTokens = maxOutputTokens === undefined ? model.maxTokens :
    Math.min(maxOutputTokens, model.maxTokens ?? reservedTokens ?? maxOutputTokens)
  if (!limitWindow && maxTokens === model.maxTokens) return binding
  return {
    ...binding,
    budget: limitWindow ? { ...budget, window: contextWindowTokens, count: request => budget.count(request) } : budget,
    model: maxTokens === model.maxTokens ? model : { ...model, maxTokens }
  }
}

/** Legacy counters historically treated maxTokens as part of the output reserve. */
export function outputReserve(budget: Budget, model?: ModelConfig): Result<number> {
  if (budget.unit !== undefined && !budgetUnits.includes(budget.unit))
    return failure("未知的上下文预算单位")
  const reserved = budget.unit === undefined || budget.unit === "tokens"
    ? Math.max(budget.reserve, model?.maxTokens ?? 0) : budget.reserve
  if (!Number.isSafeInteger(budget.window) || budget.window <= 0 || !Number.isSafeInteger(budget.reserve) ||
      budget.reserve < 0 || !Number.isSafeInteger(reserved) || reserved >= budget.window) {
    return failure("模型上下文预算无效")
  }
  return success(reserved)
}

export function countRequest(budget: Budget, request: ModelRequest): number {
  const used = budget.count(request)
  if (!Number.isSafeInteger(used) || used < 0) throw new RangeError("模型上下文计数无效")
  return used
}
