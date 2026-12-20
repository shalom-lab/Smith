import { StoredSessionDirectory } from "../session/store.js"
import { withWorkspaceLinks } from "./ownership.js"
import { z } from "zod"
import { workspaceMountInputSchema } from "../interfaces/workspace.js"
import { StoredProjects } from "./project-store.js"
import { emitSafely } from "../core/events.js"
import { failure, success } from "../core/result.js"
import type { EventSink } from "../interfaces/events.js"
import type { SessionManager } from "../session/manager.js"
import type { Result } from "../interfaces/result.js"
import type { SessionDirectoryStore, SessionOwnership } from "../interfaces/session.js"
import type { IStorage } from "../interfaces/storage.js"
import {
  projectNameSchema, mountPatchSchema, primaryWorkspaceInputSchema, type ProjectStore, type StoredProject, type ProjectManager as Manager,
  type ProjectWorkspace, type Project, type ProjectAccessSnapshot
} from "../interfaces/project.js"

export type { ProjectWorkspaceMode, ProjectWorkspace, Project, ProjectAccessSnapshot } from "../interfaces/project.js"

function visibleMount(mount: StoredProject["workspaces"][number], at: number): ProjectWorkspace {
  return {
    ...(mount.builtIn && { builtIn: mount.builtIn }),
    id: mount.id, workspaceId: mount.workspaceId, label: mount.label,
    mode: mount.writeGrantedAt !== null && mount.writeGrantedAt <= at ? "read-write" : "read-only"
  }
}
function projectView(project: StoredProject): Project {
  const workspaces = project.workspaces.map(mount => visibleMount(mount, project.version))
  const selected = project.defaultMountId === undefined ? workspaces[0]?.id : project.defaultMountId
  const defaultMountId = workspaces.find(m => m.id === selected && m.builtIn !== "disabled")?.id
    ?? workspaces.find(m => m.builtIn === "enabled")?.id ?? null
  return { ...project, defaultMountId, workspaces }
}
const missing = () => failure("项目不存在", 404)
const archived = () => failure("项目已归档", 403)
const policyLock = (projectId: string) => JSON.stringify(["smith:project-roots", projectId])

/** id 为 projectId，sessionRoots 用 sessionId 查找该会话自带的 workspaceId。 */
export type ProjectDeletion = {
  id: string
  name: string
  version: number
  sessionIds: string[]
  sessionRoots: Record<string, string | null>
  workspaceIds: string[]
  retained: number
}

interface ProjectResource { removeProject(projectId: string): Promise<Result<void>> }

/** Stores only project membership and access policy. The host owns the underlying files and handles. */
export class ProjectManager implements Manager {
  private readonly resource?: ProjectResource
  private readonly store: ProjectStore
  private readonly events?: EventSink
  private readonly sessions?: Pick<SessionDirectoryStore, "read">
  private readonly sessionLinks?: Pick<SessionDirectoryStore, "read">

  constructor(store: ProjectStore, events?: EventSink, sessions?: Pick<SessionDirectoryStore, "read">, resource?: ProjectResource)
  constructor(storage: IStorage, owner?: SessionOwnership, events?: EventSink, sessions?: Pick<SessionDirectoryStore, "read">)
  constructor(storage: ProjectStore | IStorage, ownerOrEvents?: SessionOwnership | EventSink, eventsOrSessions?: EventSink | Pick<SessionDirectoryStore, "read">,
    resource?: Pick<SessionDirectoryStore, "read"> | ProjectResource) {
    if (resource && "removeProject" in resource) this.resource = resource
    const sessions = resource && "read" in resource ? resource : undefined
    this.store = "edit" in storage ? storage : new StoredProjects(storage,
      ownerOrEvents && "runExclusive" in ownerOrEvents ? ownerOrEvents : undefined)
    this.events = ownerOrEvents && "emit" in ownerOrEvents ? ownerOrEvents : eventsOrSessions && "emit" in eventsOrSessions ? eventsOrSessions : undefined
    this.sessions = eventsOrSessions && "read" in eventsOrSessions ? eventsOrSessions : sessions
    // Fall back to the colocated index for link checks only. Deletion requires an explicit member directory.
    this.sessionLinks = this.sessions ?? ("edit" in storage ? undefined : new StoredSessionDirectory(storage, this.store.ownership))
  }

  private async edit<T>(change: (projects: StoredProject[]) => Result<T>) {
    const result = await this.store.edit(change)
    if (result.ok) emitSafely(this.events, { type: "projects_changed", detail: "项目已更新" })
    return result
  }

  async list(includeArchived = false): Promise<Result<Project[]>> {
    const items = await this.store.read()
    return items.ok ? success(items.data.filter(p => includeArchived || !p.archived).map(projectView)) : items
  }

  private async record(projectId: string): Promise<Result<StoredProject>> {
    const items = await this.store.read()
    if (!items.ok) return items
    const project = items.data.find(p => p.id === projectId)
    return project ? success(project) : missing()
  }

  async get(projectId: string): Promise<Result<Project>> {
    const project = await this.record(projectId)
    return project.ok ? success(projectView(project.data)) : project
  }

  create(title: string, primary?: z.input<typeof primaryWorkspaceInputSchema>): Promise<Result<Project>> {
    const name = projectNameSchema.safeParse(title)
    if (!name.success) return Promise.resolve(failure("项目名称不能为空", 400))
    const workspaces: StoredProject["workspaces"] = []
    if (primary !== undefined) {
      const input = primaryWorkspaceInputSchema.safeParse(primary)
      if (!input.success) return Promise.resolve(failure("目录配置无效", 400))
      workspaces.push({ ...input.data, id: crypto.randomUUID(), attachedAt: 1,
        writeGrantedAt: input.data.mode === "read-write" ? 1 : null })
    }
    return withWorkspaceLinks(this.store.ownership, this.sessionLinks, this, workspaces, () => this.edit(items => {
      const project: StoredProject = { id: crypto.randomUUID(), name: name.data,
        workspaces, defaultMountId: workspaces[0]?.id ?? null, version: 1, archived: false }
      items.push(project)
      return success(projectView(project))
    }))
  }

  private change(projectId: string, edit: (project: StoredProject) => Result<void>, allowArchived = false): Promise<Result<Project>> {
    return this.store.ownership.runExclusive(policyLock(projectId), () => this.edit(items => {
      const project = items.find(p => p.id === projectId)
      if (!project) return missing()
      if (project.archived && !allowArchived) return archived()
      const result = edit(project)
      return result.ok ? success(projectView(project)) : result
    }))
  }

  setPinned(projectId: string, pinned: boolean) {
    return this.change(projectId, project => {
      if (typeof pinned !== "boolean") return failure("置顶状态无效", 400)
      if (pinned) project.pinned = true
      else delete project.pinned
      return success(undefined)
    })
  }

  rename(projectId: string, title: string) {
    return this.change(projectId, project => {
      const parsed = projectNameSchema.safeParse(title)
      if (!parsed.success) return failure("项目名称不能为空", 400)
      project.name = parsed.data
      return success(undefined)
    })
  }

  attach(projectId: string, mount: z.input<typeof workspaceMountInputSchema>) {
    const input = workspaceMountInputSchema.safeParse(mount)
    if (!input.success) return Promise.resolve(failure("附加目录配置无效", 400))
    return withWorkspaceLinks(this.store.ownership, this.sessionLinks, this, [input.data], () => this.change(projectId, project => {
      if (input.data.builtIn && project.workspaces.some(m => m.builtIn)) return failure("项目已有自带工作区", 409)
      if (project.workspaces.some(r => r.workspaceId === input.data.workspaceId)) return failure("目录已加入这个项目", 409)
      project.version++
      project.workspaces.push({ ...input.data, id: crypto.randomUUID(), attachedAt: project.version,
        writeGrantedAt: input.data.mode === "read-write" ? project.version : null })
      return success(undefined)
    }))
  }

  updateMount(projectId: string, mountId: string, patch: z.input<typeof mountPatchSchema>) {
    return this.change(projectId, project => {
      const input = mountPatchSchema.safeParse(patch)
      if (!input.success) return failure("目录设置无效", 400)
      const mount = project.workspaces.find(r => r.id === mountId)
      if (!mount) return failure("项目目录不存在", 404)
      const { enabled } = input.data
      if (input.data.makeIndependent) {
        if (mount.builtIn !== "enabled" || enabled !== undefined) return failure("请先启用自带工作区", 409)
        if (projectView(project).defaultMountId === mountId) project.defaultMountId = mountId
        delete mount.builtIn
        project.version++
      }
      if (enabled !== undefined && !mount.builtIn) return failure("仅自带工作区支持启停", 400)
      if (enabled !== undefined && enabled !== (mount.builtIn === "enabled")) {
        mount.builtIn = enabled ? "enabled" : "disabled"
        mount.attachedAt = ++project.version
        mount.writeGrantedAt = mount.mode === "read-write" ? project.version : null
      }
      const nextMode = input.data.mode
      if (input.data.label !== undefined) mount.label = input.data.label
      if (nextMode && nextMode !== mount.mode) {
        project.version++
        mount.mode = nextMode
        mount.writeGrantedAt = nextMode === "read-write" ? project.version : null
      }
      return success(undefined)
    })
  }

  detach(projectId: string, mountId: string) {
    return this.change(projectId, project => {
      const index = project.workspaces.findIndex(r => r.id === mountId)
      if (index === -1) return failure("项目目录不存在", 404)
      if (project.workspaces[index].builtIn) return failure("请先转为独立工作区", 409)
      if (projectView(project).defaultMountId === mountId) project.defaultMountId = null
      project.workspaces.splice(index, 1)
      project.version++
      return success(undefined)
    }, true)
  }

  archive(projectId: string) {
    return this.change(projectId, project => {
      project.archived = true
      project.version++
      project.revokedThrough = project.version
      return success(undefined)
    })
  }

  restore(projectId: string) {
    return this.change(projectId, project => {
      if (project.archived) { project.archived = false; project.version++ }
      return success(undefined)
    }, true)
  }

  setDefaultMount(projectId: string, mountId: string | null) {
    return this.change(projectId, project => {
      if (mountId !== null && !project.workspaces.some(m => m.id === mountId && m.builtIn !== "disabled")) return failure("项目目录不存在", 404)
      if (project.defaultMountId !== mountId) { project.defaultMountId = mountId; project.version++ }
      return success(undefined)
    })
  }

  /** Include archived members. Only exclusive project-owned workspaces are removal candidates. */
  async previewDeletion(projectId: string): Promise<Result<ProjectDeletion>> {
    if (!this.sessions) return failure("删除项目需要会话目录", 400)
    const projects = await this.list(true)
    if (!projects.ok) return projects
    const project = projects.data.find(item => item.id === projectId)
    if (!project) return missing()
    const entries = await this.sessions.read()
    if (!entries.ok) return entries
    // Count direct links, including old links within this project. Inheritance adds no link.
    const references = new Map<string, number>()
    for (const row of [...projects.data, ...entries.data]) for (const { workspaceId } of row.workspaces)
      references.set(workspaceId, (references.get(workspaceId) ?? 0) + 1)
    const members = entries.data.filter(row => row.projectId === projectId)
    const sessionIds = members.map(row => row.id).sort()
    const sessionRoots = Object.fromEntries(members.map(row => [row.id, row.workspaces.find(m => m.builtIn)?.workspaceId ?? null]))
    const exclusive = (mount: ProjectWorkspace) => !!mount.builtIn && references.get(mount.workspaceId) === 1
    const workspaceIds = [project, ...members].flatMap(row => row.workspaces.filter(exclusive).map(m => m.workspaceId)).sort()
    return success({ id: projectId, name: project.name, version: project.version, sessionIds, sessionRoots,
      workspaceIds, retained: project.workspaces.filter(m => !exclusive(m)).length })
  }

  /** Accept only the confirmed set. Never hold a project lock while acquiring member or file locks. */
  async deleteWithContents(preview: ProjectDeletion, chats: Pick<SessionManager, "checkDeletion" | "delete">,
    removeWorkspace: (workspaceId: string) => Promise<Result<void>>): Promise<Result<void>> {
    const signature = ({ id: projectId, version, name, sessionIds, sessionRoots, workspaceIds, retained }: ProjectDeletion) =>
      JSON.stringify([projectId, version, name, sessionIds.map(key => [key, sessionRoots[key]]), workspaceIds, retained])
    const expected = signature(preview)
    const current = await this.previewDeletion(preview.id)
    if (!current.ok) return current
    if (signature(current.data) !== expected) return failure("项目内容已变化，请重新确认删除范围", 409)
    const { id: projectId, sessionIds, workspaceIds, version } = current.data
    for (const member of sessionIds) {
      const checked = await chats.checkDeletion(member)
      if (!checked.ok) return checked
    }
    const verified = await this.previewDeletion(projectId)
    if (!verified.ok) return verified
    if (signature(verified.data) !== expected) return failure("项目内容已变化，请重新确认删除范围", 409)
    for (const member of sessionIds) {
      const deleted = await chats.delete(member, projectId, current.data.sessionRoots[member])
      if (!deleted.ok) return deleted
    }
    const removed = await this.delete(projectId, version)
    if (!removed.ok) return removed
    const errors: string[] = []
    for (const workspaceId of workspaceIds) {
      const cleaned = await removeWorkspace(workspaceId)
      if (!cleaned.ok && cleaned.code !== 404) errors.push(cleaned.msg)
    }
    return errors.length ? failure("项目已删除，仍有 " + errors.length + " 个工作区未清理，请在工作区页面检查：" + errors[0])
      : success(undefined)
  }

  delete(projectId: string, expectedVersion?: number): Promise<Result<void>> {
    return this.store.ownership.runExclusive(policyLock(projectId), async () => {
      if (!this.sessions) return failure("删除项目需要会话目录", 400)
      const sessions = await this.sessions.read()
      if (!sessions.ok) return sessions
      if (sessions.data.some(s => s.projectId === projectId)) return failure("请先移出或删除项目中的会话", 409)
      if (this.resource) {
        const current = await this.record(projectId)
        if (!current.ok) return current
        if (expectedVersion !== undefined && current.data.version !== expectedVersion) return failure("项目已变化，请重新确认", 409)
        const cleared = await this.resource.removeProject(projectId)
        if (!cleared.ok) return cleared
      }
      return this.edit(items => {
        const index = items.findIndex(p => p.id === projectId)
        if (expectedVersion !== undefined && items[index]?.version !== expectedVersion)
          return failure("项目已变化，请重新确认", 409)
        if (index !== -1) items.splice(index, 1)
        return success(undefined)
      })
    })
  }

  async snapshot(projectId: string): Promise<Result<ProjectAccessSnapshot>> {
    const record = await this.record(projectId)
    if (!record.ok) return record
    if (record.data.archived) return archived()
    return success({ id: projectId, version: record.data.version, defaultMountId: projectView(record.data).defaultMountId })
  }

  withProject<T>(projectId: string, work: (project: Project) => Promise<Result<T>>): Promise<Result<T>> {
    return this.store.ownership.runExclusive(policyLock(projectId), async () => {
      const project = await this.get(projectId)
      return project.ok ? work(project.data) : project
    })
  }

  withActive<T>(projectId: string, work: (project: Project) => Promise<Result<T>>): Promise<Result<T>> {
    return this.withProject(projectId, async project => project.archived ? archived() : work(project))
  }

  private async authorizedProject(projectId: string, version: number): Promise<Result<StoredProject>> {
    const record = await this.record(projectId)
    if (!record.ok) return record
    const project = record.data
    if (project.archived) return archived()
    if (!Number.isSafeInteger(version) || version < 1 || version > project.version || version <= (project.revokedThrough ?? 0))
      return failure("任务的项目授权版本无效", 403)
    return record
  }

  /** The primary mount is first. Revocations apply immediately, including to running or restored tasks. */
  async listMounts({ id: projectId, version }: ProjectAccessSnapshot): Promise<Result<ProjectWorkspace[]>> {
    const project = await this.authorizedProject(projectId, version)
    return project.ok ? success(project.data.workspaces.filter(mount => mount.builtIn !== "disabled" && mount.attachedAt <= version).map(mount => visibleMount(mount, version))) : project
  }

  /** Serializes a bounded file operation with policy changes to this project, including across tabs with a shared owner. */
  withMount<T>({ id: projectId, version, defaultMountId }: ProjectAccessSnapshot, mountId: string | undefined, access: "read" | "write",
    operation: (mount: ProjectWorkspace) => Promise<Result<T>>): Promise<Result<T>> {
    return this.store.ownership.runExclusive(policyLock(projectId), async () => {
      const project = await this.authorizedProject(projectId, version)
      if (!project.ok) return project
      const { workspaces } = project.data
      const selected = mountId ?? (defaultMountId === undefined
        ? version === project.data.version ? projectView(project.data).defaultMountId : null : defaultMountId)
      const stored = workspaces.find(mount => mount.id === selected)
      if (!stored || stored.builtIn === "disabled" || stored.attachedAt > version) return failure("当前任务未获授权访问这个目录", 403)
      const mount = visibleMount(stored, version)
      if (access === "write" && mount.mode !== "read-write") return failure("当前任务对这个目录只有只读权限", 403)
      return operation(mount)
    })
  }
}
