import { z } from "zod"
import { Catalog } from "../config/catalog.js"
import { emitSafely, type EventSink } from "../core/events.js"
import { failure, success, type Result } from "../core/result.js"
import type { SessionOwnership } from "../session/ownership.js"
import { storageOwner } from "../storage/coordination.js"
import type { IStorage } from "../storage/storage.js"

const name = z.string().trim().min(1)
const identity = z.string().min(1)
const version = z.number().int().positive()
const mode = z.enum(["read-only", "read-write"])
const primaryInput = z.strictObject({ workspaceId: identity, label: name })
const extraInput = primaryInput.extend({ mode })
const rootPatch = z.strictObject({ label: name.optional(), mode: mode.optional() })
const storedRoot = extraInput.extend({ id: identity, attachedAt: version, writeGrantedAt: version.nullable() })
const storedProject = z.object({
  id: identity, name, version, archived: z.boolean(), primaryRootId: identity, roots: z.array(storedRoot).nonempty()
}).refine(project => {
  const roots = project.roots
  return roots[0].id === project.primaryRootId && roots[0].mode === "read-write" &&
    new Set(roots.map(root => root.id)).size === roots.length &&
    new Set(roots.map(root => root.workspaceId)).size === roots.length &&
    roots.every(root => root.attachedAt <= project.version && (root.mode === "read-only"
      ? root.writeGrantedAt === null
      : root.writeGrantedAt !== null && root.writeGrantedAt >= root.attachedAt && root.writeGrantedAt <= project.version))
})
const projectsSchema = z.array(storedProject).refine(items => new Set(items.map(p => p.id)).size === items.length)
type StoredProject = z.infer<typeof storedProject>
type StoredRoot = z.infer<typeof storedRoot>

export type ProjectRootMode = z.infer<typeof mode>
export type ProjectRoot = Omit<StoredRoot, "attachedAt" | "writeGrantedAt">
export type Project = Omit<StoredProject, "roots"> & { roots: ProjectRoot[] }
/** Persist this watermark with the task. Grants made after it are invisible to this task. */
export interface ProjectAccessSnapshot { readonly id: string; readonly version: number }

function visibleRoot(root: StoredRoot, at: number): ProjectRoot {
  return {
    id: root.id, workspaceId: root.workspaceId, label: root.label,
    mode: root.writeGrantedAt !== null && root.writeGrantedAt <= at ? "read-write" : "read-only"
  }
}
function projectView(project: StoredProject): Project {
  return { ...project, roots: project.roots.map(root => visibleRoot(root, project.version)) }
}
const missing = () => failure("项目不存在", 404)
const archived = () => failure("项目已归档", 403)
const policyLock = (id: string) => JSON.stringify(["smith:project-roots", id])

/** Stores only project membership and access policy. The host owns the underlying files and handles. */
export class ProjectManager {
  private readonly catalog: Catalog<StoredProject[]>
  private readonly owner: SessionOwnership

  constructor(storage: IStorage, owner?: SessionOwnership, events?: EventSink) {
    this.owner = owner ?? storageOwner(storage)
    this.catalog = new Catalog(storage, "smith:projects", projectsSchema, () => [], this.owner,
      () => emitSafely(events, { type: "projects_changed", detail: "项目已更新" }))
  }

  async list(includeArchived = false): Promise<Result<Project[]>> {
    const items = await this.catalog.read()
    return items.ok ? success(items.data.filter(p => includeArchived || !p.archived).map(projectView)) : items
  }

  private async record(id: string): Promise<Result<StoredProject>> {
    const items = await this.catalog.read()
    if (!items.ok) return items
    const project = items.data.find(p => p.id === id)
    return project ? success(project) : missing()
  }

  async get(id: string): Promise<Result<Project>> {
    const project = await this.record(id)
    return project.ok ? success(projectView(project.data)) : project
  }

  create(title: string, primary: z.input<typeof primaryInput>): Promise<Result<Project>> {
    return this.catalog.edit(items => {
      const parsedName = name.safeParse(title)
      const input = primaryInput.safeParse(primary)
      if (!parsedName.success || !input.success) return failure("项目需要名称和有效的主目录", 400)
      const root: StoredRoot = { ...input.data, id: crypto.randomUUID(), mode: "read-write", attachedAt: 1, writeGrantedAt: 1 }
      const project: StoredProject = { id: crypto.randomUUID(), name: parsedName.data, primaryRootId: root.id,
        roots: [root], version: 1, archived: false }
      items.push(project)
      return success(projectView(project))
    })
  }

  private change(id: string, edit: (project: StoredProject) => Result<void>): Promise<Result<Project>> {
    return this.owner.runExclusive(policyLock(id), () => this.catalog.edit(items => {
      const project = items.find(p => p.id === id)
      if (!project) return missing()
      if (project.archived) return archived()
      const result = edit(project)
      return result.ok ? success(projectView(project)) : result
    }))
  }

  rename(id: string, title: string) {
    return this.change(id, project => {
      const parsed = name.safeParse(title)
      if (!parsed.success) return failure("项目名称不能为空", 400)
      project.name = parsed.data
      return success(undefined)
    })
  }

  attach(id: string, root: z.input<typeof extraInput>) {
    return this.change(id, project => {
      const input = extraInput.safeParse(root)
      if (!input.success) return failure("附加目录配置无效", 400)
      if (project.roots.some(r => r.workspaceId === input.data.workspaceId)) return failure("目录已加入这个项目", 409)
      project.version++
      project.roots.push({ ...input.data, id: crypto.randomUUID(), attachedAt: project.version,
        writeGrantedAt: input.data.mode === "read-write" ? project.version : null })
      return success(undefined)
    })
  }

  updateRoot(id: string, rootId: string, patch: z.input<typeof rootPatch>) {
    return this.change(id, project => {
      const input = rootPatch.safeParse(patch)
      if (!input.success) return failure("目录设置无效", 400)
      const root = project.roots.find(r => r.id === rootId)
      if (!root) return failure("项目目录不存在", 404)
      const nextMode = input.data.mode
      if (nextMode === "read-only" && root.id === project.primaryRootId) return failure("主目录需要可写", 400)
      if (input.data.label !== undefined) root.label = input.data.label
      if (nextMode && nextMode !== root.mode) {
        project.version++
        root.mode = nextMode
        root.writeGrantedAt = nextMode === "read-write" ? project.version : null
      }
      return success(undefined)
    })
  }

  detach(id: string, rootId: string) {
    return this.change(id, project => {
      if (rootId === project.primaryRootId) return failure("主目录不能移除", 400)
      const index = project.roots.findIndex(r => r.id === rootId)
      if (index === -1) return failure("项目目录不存在", 404)
      project.roots.splice(index, 1)
      project.version++
      return success(undefined)
    })
  }

  archive(id: string) {
    return this.change(id, project => {
      project.archived = true
      project.version++
      return success(undefined)
    })
  }

  async snapshot(id: string): Promise<Result<ProjectAccessSnapshot>> {
    const record = await this.record(id)
    if (!record.ok) return record
    if (record.data.archived) return archived()
    return success({ id, version: record.data.version })
  }

  /** Serialize creation of a project-owned record with project archival. */
  withActive<T>(id: string, create: () => Promise<Result<T>>): Promise<Result<T>> {
    return this.owner.runExclusive(policyLock(id), async () => {
      const scope = await this.snapshot(id)
      return scope.ok ? create() : scope
    })
  }

  private async authorizedProject(id: string, version: number): Promise<Result<StoredProject>> {
    const record = await this.record(id)
    if (!record.ok) return record
    const project = record.data
    if (project.archived) return archived()
    if (!Number.isSafeInteger(version) || version < 1 || version > project.version)
      return failure("任务的项目授权版本无效", 403)
    return record
  }

  /** The primary root is first. Revocations apply immediately, including to running or restored tasks. */
  async listRoots({ id, version }: ProjectAccessSnapshot): Promise<Result<ProjectRoot[]>> {
    const project = await this.authorizedProject(id, version)
    return project.ok ? success(project.data.roots.filter(root => root.attachedAt <= version).map(root => visibleRoot(root, version))) : project
  }

  /** Serializes a bounded file operation with policy changes to this project, including across tabs with a shared owner. */
  withRoot<T>({ id, version }: ProjectAccessSnapshot, rootId: string | undefined, access: "read" | "write",
    operation: (root: ProjectRoot) => Promise<Result<T>>): Promise<Result<T>> {
    return this.owner.runExclusive(policyLock(id), async () => {
      const project = await this.authorizedProject(id, version)
      if (!project.ok) return project
      const { roots } = project.data
      const stored = rootId === undefined ? roots[0] : roots.find(root => root.id === rootId)
      if (!stored || stored.attachedAt > version) return failure("当前任务未获授权访问这个目录", 403)
      const root = visibleRoot(stored, version)
      if (access === "write" && root.mode !== "read-write") return failure("当前任务对这个目录只有只读权限", 403)
      return operation(root)
    })
  }
}
