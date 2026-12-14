import { z } from "zod"
import { failure, success } from "../core/result.js"
import { selectModel } from "../runtime/model-request.js"
import type { Smith } from "../smith.js"
import type { InputRoute } from "../interfaces/session.js"
import type { ToolGrants } from "../interfaces/tools.js"
import type { AgentRole, Delegation } from "../interfaces/orchestration.js"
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
    const files = new Set(["list_mounts", "list_files", "read_file"])
    this.profiles.set(profile.name, profile)
    this.roles.set(profile.name, {
      systemPrompt: profile.systemPrompt, maxModelRequests: profile.maxModelRequests,
      allowNetwork: false, allowDelete: false, allowAskUser: false,
      grants: { get: name => this.profiles.get(profile.name) === profile && profile.readWorkspace && files.has(name)
        ? "discoverable" : undefined }
    })
    return success(undefined)
  }

  remove(name: string) {
    this.profiles.delete(name)
    this.roles.delete(name)
  }

  delegation(smith: Smith, sessionId: string, parent: ToolGrants, expectedModel?: InputRoute): Delegation {
    // Snapshot eligible roles. Changes may revoke a running grant but never expand it.
    const enabled = new Map(this.roles)
    const eligible = (name: string) => this.roles.has(name) && this.roles.get(name) === enabled.get(name)
    const orchestrator = new Orchestrator(smith, {
      roles: this.roles, concurrency: 2, maxQueued: 8, maxDepth: 1, ephemeral: true,
      resolveModel: signal => selectModel({ expectedModel, resolveModel: active => smith.resolveSessionModel(sessionId, active) }, signal)
    })
    const grants: ToolGrants = { get(name, registrationId) {
      const grant = parent.get(name, registrationId)
      return typeof grant === "string" || grant?.permission === "allow" ? grant : undefined
    } }
    const available = () => [...enabled.keys()].filter(eligible)
    return {
      get roles() { return available() },
      spawn: (...args) => orchestrator.delegation(grants, available()).spawn!(...args),
      answer: (...args) => orchestrator.delegation(grants, available()).answer!(...args)
    }
  }
}
