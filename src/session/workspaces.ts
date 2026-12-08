import { failure, success } from "../kernel/result.js"
import { workspaceMountInputSchema } from "../interfaces/workspace.js"
import { mountPatchSchema } from "../interfaces/project.js"

import type { EventSink } from "../interfaces/events.js"
import { emitSafely } from "../kernel/events.js"
import type { Project, ProjectManager } from "../interfaces/project.js"
import type { Result } from "../interfaces/result.js"
import type { SessionDirectoryStore, SessionMeta, SessionWorkspace, SessionWorkspaces } from "../interfaces/session.js"
import type { SessionLock } from "../interfaces/persistence.js"
import type { WorkspaceMount } from "../interfaces/workspace.js"
import type { ToolScope } from "../interfaces/tools.js"
import type { z } from "zod"

export const sessionWorkspaceLock = (id: string) => JSON.stringify(["smith:session-workspaces", id])

function directMounts(session: SessionMeta, project?: Project) {
  if (!project) return session.workspaces
  const inherited = new Set(project.workspaces.map(mount => mount.workspaceId))
  return session.workspaces.filter(mount => !inherited.has(mount.workspaceId))
}

export class ManagedSessionWorkspaces implements SessionWorkspaces {
  constructor(private readonly directory: SessionDirectoryStore, private readonly owner?: SessionLock,
    private readonly projects?: Pick<ProjectManager, "withActive" | "withProject" | "listMounts">, private readonly events?: EventSink) {}

  private async access<T>(id: string, work: (session: SessionMeta, project?: Project) => Promise<Result<T>>, active = true): Promise<Result<T>> {
    if (!this.owner) return failure("会话工作区需要共享会话锁")
    return this.owner.run(sessionWorkspaceLock(id), async () => {
      const rows = await this.directory.read()
      if (!rows.ok) return rows
      const session = rows.data.find(item => item.id === id)
      if (!session || session.deleting) return failure("会话不存在或正在删除", 404)
      if (!session.projectId) return work(session)
      if (!this.projects) return failure("项目会话需要项目管理器")
      return (active ? this.projects.withActive.bind(this.projects) : this.projects.withProject.bind(this.projects))(session.projectId, project => work(session, project))
    })
  }

  private edit<T>(id: string, change: (session: SessionMeta) => Result<T>) {
    return this.directory.edit(rows => {
      const session = rows.find(item => item.id === id)
      return session ? change(session) : failure("会话不存在", 404)
    }, () => emitSafely(this.events, { type: "session_workspaces_changed", sessionId: id, detail: "会话关联目录已更新" }))
  }

  async attach(id: string, input: z.input<typeof workspaceMountInputSchema>) {
    const parsed = workspaceMountInputSchema.safeParse(input)
    if (!parsed.success) return failure("会话工作区配置无效", 400)
    return this.access(id, async (session, project) => {
      const matches = (mount: { workspaceId: string }) => mount.workspaceId === parsed.data.workspaceId
      if (session.workspaces.some(matches) || project?.workspaces.some(matches)) return failure("会话已有这个工作区", 409)
      const mount = { ...parsed.data, id: crypto.randomUUID() }
      return this.edit(id, entry => {
        entry.workspaces.push(mount)
        return success(mount)
      })
    })
  }

  detach(id: string, mountId: string) {
    return this.access(id, () => this.edit(id, entry => {
      const index = entry.workspaces.findIndex(mount => mount.id === mountId)
      if (index < 0) return failure("会话没有直接关联这个目录", 404)
      entry.workspaces.splice(index, 1)
      return success(undefined)
    }), false)
  }

  update(id: string, mountId: string, patch: { label?: string; mode?: WorkspaceMount["mode"] }) {
    const parsed = mountPatchSchema.safeParse(patch)
    if (!parsed.success) return Promise.resolve(failure("目录设置无效", 400))
    return this.access(id, () => this.edit(id, entry => {
      const mount = entry.workspaces.find(m => m.id === mountId)
      if (!mount) return failure("会话没有直接关联这个目录", 404)
      if (parsed.data.label !== undefined) mount.label = parsed.data.label
      if (parsed.data.mode && parsed.data.mode !== mount.mode) {
        mount.mode = parsed.data.mode
        mount.id = crypto.randomUUID()
      }
      return success({ ...mount })
    }), false)
  }

  snapshot(id: string) {
    return this.access(id, async (session, project) => success({ id, version: project?.version ?? 0,
      ...(session.membershipVersion && { membershipVersion: session.membershipVersion }),
      sessionMounts: directMounts(session, project).map(mount => mount.id),
      defaultMountId: project ? project.defaultMountId ?? null : session.workspaces[0]?.id ?? null }))
  }

  private resolve<T>(id: string, scope: ToolScope | undefined, work: (mounts: SessionWorkspace[]) => Promise<Result<T>>) {
    return this.access(id, async (session, project) => {
      if (scope && scope.membershipVersion !== session.membershipVersion) return failure("会话所属项目已变更，请在新任务中访问目录", 403)
      if (scope && (!scope.sessionMounts || (!project && scope.version !== 0))) return failure("任务的会话目录授权无效", 403)
      let inherited = project?.workspaces ?? []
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
