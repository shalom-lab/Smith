import { failure, success } from "../result.js"
import type { Result } from "../../interfaces/result.js"
import { budgetUnits, type ModelConfig, type ModelRequest, type Budget } from "../../interfaces/model.js"

export { budgetUnits } from "../../interfaces/model.js"

export type { BudgetUnit } from "../../interfaces/model.js"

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
