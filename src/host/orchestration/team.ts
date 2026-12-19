import { z } from "zod"
import { failure, success } from "../../kernel/result.js"
import { sameRoute } from "../../kernel/session/route.js"
import { bindingRoute } from "../../kernel/runtime/model.js"
import { MemorySessions } from "../../session/store.js"
import { Smith } from "../../smith.js"
import type { ModelRoute } from "../../interfaces/task.js"
import type { AgentRole, Delegation } from "../../interfaces/orchestration.js"
import { Orchestrator } from "./orchestrator.js"

/** Leaf profiles for unattended tasks. File access remains subject to the parent scope. */
export const roleProfileSchema = z.strictObject({
  name: z.string().trim().min(1).max(48).regex(/^[\p{L}\p{N}_-]+$/u).refine(name => name !== "human"),
  systemPrompt: z.string().trim().min(1).max(8000),
  maxModelRequests: z.number().int().min(1).max(32),
  readWorkspace: z.boolean()
})
export type RoleProfile = z.infer<typeof roleProfileSchema>

export class AgentTeam {
  private readonly profiles = new Map<string, RoleProfile>()
  private readonly roles = new Map<string, AgentRole>()

  list() { return [...this.profiles.values()].map(profile => ({ ...profile })) }

  save(input: RoleProfile) {
    const checked = roleProfileSchema.safeParse(input)
    if (!checked.success) return failure("请核对角色名、指令和请求上限（1 到 32）", 400)
    const profile = checked.data
    this.profiles.set(profile.name, profile)
    this.roles.set(profile.name, {
      systemPrompt: profile.systemPrompt, maxSteps: profile.maxModelRequests,
      allowNetwork: false, allowDelete: false, allowAskUser: false,
      grants: { tools: profile.readWorkspace ? { list_mounts: "discoverable", list_files: "discoverable", read_file: "discoverable" } : {} }
    })
    return success(undefined)
  }

  remove(name: string) {
    this.profiles.delete(name)
    this.roles.delete(name)
  }

  delegation(smith: Smith, sessionId: string, expectedModel?: ModelRoute): Delegation {
    const roles = new Map(this.roles)
    const eligible = (name: string) => roles.has(name) && roles.get(name) === this.roles.get(name)
    // Short-lived team members share the catalog, never the parent's persistent session store.
    const sessions = new MemorySessions()
    const team = new Smith({ currentModel: () => smith.model(), events: smith.events, registry: smith.registry, sessions })
    const runner = new Orchestrator(team, {
      roles, concurrency: 2, maxQueued: 8, maxDepth: 1,
      async resolveRole(name, signal) {
        const model = await smith.resolveSessionModel(sessionId, signal)
        if (!model.ok) return model
        if (!eligible(name) || !sameRoute(bindingRoute(model.data), expectedModel)) return failure("角色或模型已变更", 409)
        return model
      }
    }).delegation([...roles.keys()])
    return {
      get roles() { return [...roles.keys()].filter(eligible) },
      async spawn(request, ctx) {
        if (!eligible(request.role)) return failure("角色已变更", 403)
        try { return await runner.spawn!(request, ctx) }
        finally { await sessions.remove(ctx.childSessionId) }
      }
    }
  }
}
