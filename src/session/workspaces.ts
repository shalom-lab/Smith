import { withWorkspaceLinks } from "../workspace/ownership.js"
import { failure, success } from "../kernel/result.js"
import { workspaceMountInputSchema } from "../interfaces/workspace.js"
import { mountPatchSchema } from "../interfaces/project.js"

import type { EventSink } from "../interfaces/events.js"
import { emitHost } from "../kernel/events.js"
import type { Project, ProjectManager } from "../interfaces/project.js"
import type { Result } from "../interfaces/result.js"
import type { SessionDirectoryStore, SessionMeta, SessionWorkspace, SessionWorkspaces } from "../interfaces/session.js"
import type { SessionLock } from "../interfaces/persistence.js"
import type { WorkspaceMount } from "../interfaces/workspace.js"
import type { ToolScope } from "../interfaces/tools.js"
import type { z } from "zod"

export const sessionWorkspaceLock = (id: string) => JSON.stringify(["smith:session-workspaces", id])

function directMounts(session: SessionMeta, project?: Project) {
  const enabled = session.workspaces.filter(m => m.builtIn !== "disabled")
  if (!project) return enabled
  const inherited = new Set(project.workspaces.map(mount => mount.workspaceId))
  return enabled.filter(mount => !inherited.has(mount.workspaceId))
}

function defaultMount(session: SessionMeta, project: Project | undefined, direct = directMounts(session, project)) {
  const id = session.defaultMountId
  if (id && (direct.some(m => m.id === id) || project?.workspaces.some(m => m.id === id && m.builtIn !== "disabled"))) return id
  return project?.defaultMountId ?? direct.find(m => m.builtIn === "enabled")?.id ?? null
}

export class ManagedSessionWorkspaces implements SessionWorkspaces {
  constructor(private readonly directory: SessionDirectoryStore, private readonly owner?: SessionLock,
    private readonly projects?: Pick<ProjectManager, "withActive" | "withProject" | "listMounts" | "list">, private readonly events?: EventSink,
    private readonly projectLinks: Pick<ProjectManager, "list"> | undefined = projects) {}

  private async access<T>(id: string, work: (session: SessionMeta, project?: Project) => Promise<Result<T>>, active = true): Promise<Result<T>> {
    if (!this.owner) return failure("会话工作区需要共享会话锁")
    return this.owner.run(sessionWorkspaceLock(id), async () => {
      const rows = await this.directory.read()
      if (!rows.ok) return rows
      const session = rows.data.find(item => item.id === id)
      if (!session || session.deleting) return failure("会话不存在或正在删除", 404)
      if (active && session.archived) return failure("对话已归档，请先恢复", 403)
      if (!session.projectId) return work(session)
      if (!this.projects) return failure("项目会话需要项目管理器")
      return (active ? this.projects.withActive.bind(this.projects) : this.projects.withProject.bind(this.projects))(session.projectId, project => work(session, project))
    })
  }

  private edit<T>(id: string, change: (session: SessionMeta) => Result<T>) {
    return this.directory.edit(rows => {
      const session = rows.find(item => item.id === id)
      return session ? change(session) : failure("会话不存在", 404)
    }, () => emitHost(this.events, { type: "session_workspaces_changed", sessionId: id, detail: "会话关联目录已更新" }))
  }

  async attach(id: string, input: z.input<typeof workspaceMountInputSchema>) {
    const parsed = workspaceMountInputSchema.safeParse(input)
    if (!parsed.success) return failure("会话工作区配置无效", 400)
    return withWorkspaceLinks(this.owner, this.directory, this.projectLinks, [parsed.data], () =>
      this.access(id, async (session, project) => {
        if (parsed.data.builtIn && session.workspaces.some(m => m.builtIn)) return failure("会话已有自带工作区", 409)
        const matches = (mount: { workspaceId: string }) => mount.workspaceId === parsed.data.workspaceId
        if (session.workspaces.some(matches) || project?.workspaces.some(matches)) return failure("会话已有这个工作区", 409)
        const mount = { ...parsed.data, id: crypto.randomUUID() }
        return this.edit(id, entry => {
          entry.workspaces.push(mount)
          return success(mount)
        })
      }))
  }

  detach(id: string, mountId: string) {
    return this.access(id, () => this.edit(id, entry => {
      const index = entry.workspaces.findIndex(mount => mount.id === mountId)
      if (index < 0) return failure("会话没有直接关联这个目录", 404)
      if (entry.workspaces[index].builtIn) return failure("请先转为独立工作区", 409)
      if (entry.defaultMountId === mountId) delete entry.defaultMountId
      entry.workspaces.splice(index, 1)
      return success(undefined)
    }), false)
  }

  setDefaultMount(id: string, mountId: string | null) {
    return this.access(id, (session, project) => {
      if (mountId && !directMounts(session, project).some(m => m.id === mountId) &&
        !project?.workspaces.some(m => m.id === mountId && m.builtIn !== "disabled"))
        return Promise.resolve(failure("目录不可用", 404))
      return this.edit(id, entry => {
        if (mountId) entry.defaultMountId = mountId
        else delete entry.defaultMountId
        return success(undefined)
      })
    })
  }

  update(id: string, mountId: string, patch: { makeIndependent?: true; enabled?: boolean; label?: string; mode?: WorkspaceMount["mode"] }) {
    const parsed = mountPatchSchema.safeParse(patch)
    if (!parsed.success) return Promise.resolve(failure("目录设置无效", 400))
    return this.access(id, (session, project) => this.edit(id, entry => {
      const mount = entry.workspaces.find(m => m.id === mountId)
      if (!mount) return failure("会话没有直接关联这个目录", 404)
      if (parsed.data.makeIndependent) {
        if (mount.builtIn !== "enabled" || session.archived || project?.archived || parsed.data.enabled !== undefined)
          return failure("请先启用自带工作区", 409)
        if (defaultMount(entry, project) === mountId) entry.defaultMountId = mountId
        delete mount.builtIn
      }
      if (parsed.data.label !== undefined) mount.label = parsed.data.label
      const { enabled, mode } = parsed.data
      if (enabled !== undefined && !mount.builtIn) return failure("仅自带工作区支持启停", 400)
      if (mode && mode !== mount.mode || enabled !== undefined && enabled !== (mount.builtIn === "enabled")) {
        if (mode) mount.mode = mode
        if (enabled !== undefined) mount.builtIn = enabled ? "enabled" : "disabled"
        mount.id = crypto.randomUUID()
        if (entry.defaultMountId === mountId) entry.defaultMountId = mount.id
      }
      return success({ ...mount })
    }), false)
  }

  snapshot(id: string) {
    return this.access(id, async (session, project) => {
      const direct = directMounts(session, project)
      const defaultMountId = defaultMount(session, project, direct)
      return success({ id, version: project?.version ?? 0,
        ...(session.membershipVersion && { membershipVersion: session.membershipVersion }),
        sessionMounts: direct.map(mount => mount.id), defaultMountId })
    })
  }

  private resolve<T>(id: string, scope: ToolScope | undefined, work: (mounts: SessionWorkspace[]) => Promise<Result<T>>) {
    return this.access(id, async (session, project) => {
      if (scope && scope.membershipVersion !== session.membershipVersion) return failure("会话所属项目已变更，请在新任务中访问目录", 403)
      if (scope && (!scope.sessionMounts || (!project && scope.version !== 0))) return failure("任务的会话目录授权无效", 403)
      let inherited = project?.workspaces.filter(m => m.builtIn !== "disabled") ?? []
      if (scope && project && scope.version !== project.version) {
        const visible = await this.projects!.listMounts({ id: project.id, version: scope.version })
        if (!visible.ok) return visible
        inherited = visible.data
      }
      const allowed = scope && new Set(scope.sessionMounts)
      const direct = directMounts(session, project).filter(mount => !allowed || allowed.has(mount.id))
      return work([...inherited.map(mount => ({ ...mount, source: "project" as const })),
        ...direct.map(mount => ({ ...mount, source: "session" as const }))])
    })
  }

  list(id: string) { return this.resolve(id, undefined, async mounts => success(mounts)) }

  listMounts(scope: ToolScope) { return this.resolve(scope.id, scope, async mounts => success(mounts)) }

  withMount<T>(scope: ToolScope, mountId: string | undefined, access: "read" | "write",
    work: (mount: SessionWorkspace) => Promise<Result<T>>) {
    return this.resolve(scope.id, scope, async mounts => {
      const targetId = mountId ?? (scope.defaultMountId === undefined
        ? scope.version === 0 ? scope.sessionMounts?.[0] : undefined : scope.defaultMountId)
      const target = mounts.find(mount => mount.id === targetId)
      if (!target) return failure("当前任务未获授权访问这个目录", 403)
      if (access === "write" && target.mode !== "read-write") return failure("当前任务对这个目录只有只读权限", 403)
      return work(target)
    })
  }
}
