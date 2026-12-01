import { z } from "zod"
import { describe, failure, success, type Result } from "../core/result.js"
import type { Message, ModelRequest } from "./adapter.js"
import type { Budget } from "./context.js"
import { countRequest, outputReserve } from "./context-budget.js"
import { contextSectionSources } from "./context-sections.js"

export type ContextSectionKind = "instructions" | "memory" | "plan" | "workspace"
const kinds = ["system", "instructions", "memory", "plan", "workspace", "conversation", "toolCalls", "toolResults", "tools"] as const
type ContentKind = typeof kinds[number]
const category = z.enum([...kinds, "overhead", "unattributed"])
export type ContextUsageCategory = z.infer<typeof category>
const amount = z.number().int().nonnegative()
const partSchema = z.object({ category, amount, percent: z.number().nonnegative() })
type Part = z.infer<typeof partSchema>
export const contextUsageSchema = z.object({
  estimated: z.literal(true), unit: z.enum(["tokens", "bytes", "units"]), window: z.number().int().positive(),
  used: amount, reserved: amount, remaining: amount, usedPercent: z.number().nonnegative(),
  breakdown: z.array(partSchema).max(category.options.length)
}).refine(usage => usage.reserved < usage.window &&
  usage.usedPercent === usage.used / usage.window * 100 &&
  usage.remaining === Math.max(0, usage.window - usage.used - usage.reserved) &&
  new Set(usage.breakdown.map(part => part.category)).size === usage.breakdown.length &&
  usage.breakdown.every(part => part.percent === part.amount / usage.window * 100) &&
  usage.breakdown.reduce((sum, part) => sum + part.amount, 0) === usage.used,
  "上下文用量与预算或分项计数不一致")
export type ContextUsage = z.infer<typeof contextUsageSchema>

type SectionSources = Pick<ReadonlyMap<Message, ContextSectionKind>, "get">

function messageCategory(message: Message, sources: SectionSources): ContentKind {
  const section = sources.get(message)
  if (section) return section
  if (message.role === "system") return "system"
  if (message.role === "tool") return "toolResults"
  if (message.role === "assistant" && message.calls?.length) return "toolCalls"
  return "conversation"
}

/** Attribute by successive additions to the same request, preserving wire message order.
 * The empty envelope retains model metadata. Tool-call rows include their text and
 * continuation. All percentages use the host window, including unused and reserved space.
 * A host counter can require complete exchanges or have negative marginal costs. In
 * that case only the count of the intact request is meaningful. No request content is returned.
 */
export function measureContextUsage(request: ModelRequest, budget: Budget,
  sources: SectionSources = contextSectionSources): Result<ContextUsage> {
  const reserve = outputReserve(budget, request.model)
  if (!reserve.ok) return reserve
  try {
    const labels = request.messages.map(message => messageCategory(message, sources))
    // Observing usage must never let a host counter mutate the dispatched payload.
    const observed = structuredClone(request)
    const used = countRequest(budget, observed)
    const part = (category: ContextUsageCategory, amount: number): Part => ({
      category, amount, percent: amount / budget.window * 100
    })
    const breakdown: Part[] = []
    const present = new Set(labels)
    if (request.tools.length) present.add("tools")
    const groups = kinds.filter(kind => present.has(kind))
    try {
      let previous = groups.length ? countRequest(budget, { ...observed, messages: [], tools: [] }) : used
      if (previous > used) throw new RangeError()
      if (previous) breakdown.push(part("overhead", previous))
      const included = new Set<ContentKind>()
      for (const kind of groups) {
        included.add(kind)
        // Read the final payload only once, and skip probes for absent groups.
        const next = included.size === groups.length ? used : countRequest(budget, {
          ...observed, messages: observed.messages.filter((_, index) => included.has(labels[index])),
          tools: included.has("tools") ? observed.tools : []
        })
        if (next < previous || next > used) throw new RangeError()
        breakdown.push(part(kind, next - previous))
        previous = next
      }
    } catch {
      breakdown.splice(0, breakdown.length, part("unattributed", used))
    }
    return success({ estimated: true, unit: budget.unit ?? "units", window: budget.window, used,
      reserved: reserve.data, remaining: Math.max(0, budget.window - used - reserve.data),
      usedPercent: used / budget.window * 100, breakdown })
  } catch (error) { return failure(describe(error)) }
}
