import { z } from "zod"
import { workspaceMountSchema, workspaceMountInputSchema, type WorkspaceMount } from "./workspace.js"
import type { Result } from "./result.js"
import type { SessionOwnership } from "./session.js"

export const projectNameSchema = z.string().trim().min(1)

const identity = z.string().min(1).regex(/\S/)
const version = z.number().int().positive()

export const primaryWorkspaceInputSchema = workspaceMountInputSchema.extend({ mode: workspaceMountInputSchema.shape.mode.default("read-write") })

export const projectSchema = z.object({
  id: identity, name: projectNameSchema, version, archived: z.boolean(), pinned: z.boolean().optional(),
  /** 旧记录未指定时沿用原首项。未指定可用目录时回退到已启用的自带目录，否则返回 null。 */
  defaultMountId: identity.nullable().optional(),
  workspaces: z.array(workspaceMountSchema)
})

/** 一个项目目录允许的操作范围：只读或可读写。 */
export type ProjectWorkspaceMode = WorkspaceMount["mode"]
/** 一个工作区在当前项目里的设置。id 是这条关联的 mountId，workspaceId 指向工作区本身。 */
export type ProjectWorkspace = WorkspaceMount
/** 项目的 id 是 projectId。公开资料包括主目录和其他挂载目录。多个会话可引用同一项目。 */
export type Project = z.infer<typeof projectSchema>

/** 存储授权的生效版本，恢复中的旧任务只能使用当时已有的授权。 */
export const storedProjectWorkspaceSchema = workspaceMountSchema.extend({ attachedAt: version, writeGrantedAt: version.nullable() })
export const storedProjectSchema = projectSchema.extend({
  /** 此版本及以前的任务已被生命周期操作撤销授权。 */
  revokedThrough: z.int().nonnegative().optional(),
  workspaces: z.array(storedProjectWorkspaceSchema)
}).refine(project => {
  const mounts = project.workspaces
  return (project.revokedThrough ?? 0) <= project.version && (project.defaultMountId == null || mounts.some(m => m.id === project.defaultMountId)) &&
    new Set(mounts.map(mount => mount.id)).size === mounts.length &&
    new Set(mounts.map(mount => mount.workspaceId)).size === mounts.length &&
    mounts.every(mount => mount.attachedAt <= project.version && (mount.mode === "read-only"
      ? mount.writeGrantedAt === null
      : mount.writeGrantedAt !== null && mount.writeGrantedAt >= mount.attachedAt && mount.writeGrantedAt <= project.version))
})
export type StoredProject = z.infer<typeof storedProjectSchema>
/** edit 在共享存储锁下提交，失败不写入。ownership 同时协调文件操作和权限变更。 */
export interface ProjectStore {
  readonly ownership: SessionOwnership
  read(): Promise<Result<StoredProject[]>>
  edit<T>(change: (projects: StoredProject[]) => Result<T>): Promise<Result<T>>
}
export const mountPatchSchema = z.strictObject({ makeIndependent: z.literal(true).optional(), enabled: z.boolean().optional(), label: projectNameSchema.optional(), mode: workspaceMountInputSchema.shape.mode.optional() })
/** 管理项目成员、授权和生命周期，由文件工具在访问时核对。 */
export interface ProjectManager {
  create(title: string, primary?: z.input<typeof primaryWorkspaceInputSchema>): Promise<Result<Project>>
  get(projectId: string): Promise<Result<Project>>
  list(includeArchived?: boolean): Promise<Result<Project[]>>
  rename(projectId: string, name: string): Promise<Result<Project>>
  setPinned(projectId: string, pinned: boolean): Promise<Result<Project>>
  attach(projectId: string, mount: z.input<typeof workspaceMountInputSchema>): Promise<Result<Project>>
  updateMount(projectId: string, mountId: string, patch: z.input<typeof mountPatchSchema>): Promise<Result<Project>>
  detach(projectId: string, mountId: string): Promise<Result<Project>>
  archive(projectId: string): Promise<Result<Project>>
  /** 恢复项目。归档前任务的目录授权不会随之恢复。 */
  restore(projectId: string): Promise<Result<Project>>
  /** 无会话引用后才可删除项目记录，底层工作区独立保留。 */
  delete(projectId: string): Promise<Result<void>>
  setDefaultMount(projectId: string, mountId: string | null): Promise<Result<Project>>
  /** 管理资料时可访问归档项目，不授予文件访问权限。 */
  withProject<T>(projectId: string, work: (project: Project) => Promise<Result<T>>): Promise<Result<T>>
  snapshot(projectId: string): Promise<Result<ProjectAccessSnapshot>>
  /** 在项目有效期间读取当前目录配置。回调完成前，项目的授权变更会等待。 */
  withActive<T>(projectId: string, work: (project: Project) => Promise<Result<T>>): Promise<Result<T>>
  listMounts(scope: ProjectAccessSnapshot): Promise<Result<ProjectWorkspace[]>>
  /** 按任务授权检查读写权限，并在同一把项目锁内执行操作。省略 mountId 时使用默认工作区。 */
  withMount<T>(scope: ProjectAccessSnapshot, mountId: string | undefined, access: "read" | "write",
    operation: (mount: ProjectWorkspace) => Promise<Result<T>>): Promise<Result<T>>
}

/** 随任务保存的项目权限版本。任务开始后新增的授权对这次任务不可见。 */
/** id 是 projectId，defaultMountId 指向这个项目中的一条挂载。 */
export interface ProjectAccessSnapshot { readonly id: string; readonly version: number; readonly defaultMountId?: string | null }

