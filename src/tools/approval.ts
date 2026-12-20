import { z } from "zod"
import { success } from "../core/result.js"
import type { Result } from "../interfaces/result.js"
import type { JsonValue } from "../interfaces/storage.js"
import { toolScopeSchema, type ToolPreview, type BoundExecutionScope } from "../interfaces/tools.js"
import type { Entry } from "./definition.js"
import type { InstalledTool } from "./registry.js"

const boundToken = z.object({
  format: z.literal("smith-approval/2"), tool: z.string(), revision: z.string().nullable(),
  registry: z.string(), registration: z.string(), inputKey: z.string(), target: z.string(),
  execution: z.object({ sessionId: z.string(), executionId: z.string(), toolScope: toolScopeSchema.optional() }).optional()
})
function toolIdentity(tool: Entry) {
  const source = tool.source
  return JSON.stringify(source?.kind === "mcp"
    ? ["mcp", source.namespace, source.remoteName, tool.name] : [source?.kind ?? "local", tool.name])
}

// Key order has no meaning in JSON objects. Keep array order, the tool name and all parsed values.
export async function inputKeyFor(name: string, args: JsonValue) {
  const serialized = JSON.stringify([name, args], (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value)
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(serialized))
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("")
}

export function invocationPreview(name: string, args: JsonValue): Result<ToolPreview> {
  const preview = "确认调用 " + name + "，参数如下（仅确认参数，不校验目标版本）\n" + JSON.stringify(args, null, 2)
  return success({ preview, preconditionToken: "invocation" })
}

// Target tokens belong to the resource. Registration identity belongs to the host.
export function approvalToken(tool: InstalledTool, registryId: string, inputKey: string, targetToken: string, execution?: BoundExecutionScope) {
  return JSON.stringify({ format: "smith-approval/2", tool: toolIdentity(tool), revision: tool.revision ?? null,
    registry: registryId, registration: tool.registrationId, inputKey, target: targetToken,
    // A previous envelope without a normalized input key must be reviewed again.
    execution: execution && { sessionId: execution.sessionId, executionId: execution.taskId, toolScope: execution.toolScope } })
}
export function targetToken(tool: InstalledTool, registryId: string, inputKey: string, token: string, execution?: BoundExecutionScope): string | undefined {
  try {
    const parsed = boundToken.safeParse(JSON.parse(token))
    if (!parsed.success) return undefined
    const saved = parsed.data
    if (saved.execution?.sessionId !== execution?.sessionId || saved.execution?.executionId !== execution?.taskId)
      return undefined
    if (saved.execution?.toolScope?.defaultMountId !== execution?.toolScope?.defaultMountId ||
        saved.execution?.toolScope?.id !== execution?.toolScope?.id ||
        saved.execution?.toolScope?.version !== execution?.toolScope?.version ||
        saved.execution?.toolScope?.membershipVersion !== execution?.toolScope?.membershipVersion ||
        JSON.stringify(saved.execution?.toolScope?.sessionMounts) !== JSON.stringify(execution?.toolScope?.sessionMounts)) return undefined
    if (saved.inputKey !== inputKey || saved.tool !== toolIdentity(tool) || saved.revision !== (tool.revision ?? null)) return undefined
    // A different registry must explicitly attest to a stable release to resume a saved approval.
    if (saved.registry === registryId ? saved.registration !== tool.registrationId : !tool.revision) return undefined
    return saved.target
  } catch { return undefined }
}
