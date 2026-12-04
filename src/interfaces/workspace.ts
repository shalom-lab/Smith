import { z } from "zod"
import type { Result } from "./result.js"

export const projectNameSchema = z.string().trim().min(1)

const identity = z.string().min(1)
const version = z.number().int().positive()

export const projectRootModeSchema = z.enum(["read-only", "read-write"])

export const primaryRootInputSchema = z.strictObject({ workspaceId: identity, label: projectNameSchema })

export const extraRootInputSchema = primaryRootInputSchema.extend({ mode: projectRootModeSchema })

export const projectRootSchema = extraRootInputSchema.extend({ id: identity })
export const projectSchema = z.object({
  id: identity, name: projectNameSchema, version, archived: z.boolean(),
  primaryRootId: identity, roots: z.array(projectRootSchema).nonempty()
})

/** 一个项目目录允许的操作范围：只读或可读写。 */
export type ProjectRootMode = z.infer<typeof projectRootModeSchema>
/** 项目中挂载的一个目录，包含工作区标识、供人阅读的名称以及访问权限。 */
export type ProjectRoot = z.infer<typeof projectRootSchema>
/** 一个项目的公开资料，包括主目录和其他挂载目录。多个会话可引用同一项目。 */
export type Project = z.infer<typeof projectSchema>

/** 读取文件得到的正文和版本凭据。准备修改时应保存这次读到的 revision。 */
export interface WorkspaceText { text: string; revision: string }
/** 写入成功后返回的新版本凭据，下次修改同一文件时可以使用。 */
export interface WorkspaceWrite { revision: string }
/** 目录里的一项，用 path 和 kind 区分子文件与子目录。 */
export interface WorkspaceEntry { path: string; kind: "file" | "directory" }
/** 支持目录浏览的驱动可实现这个接口。界面每展开一层就读取该目录的直接子项。 */
export interface WorkspaceDirectoryListing {
  /** 只列当前目录的直接子项。空字符串表示根目录，返回的路径都相对于工作区。 */
  listDirectory(directory: string, signal: AbortSignal): Promise<Result<WorkspaceEntry[]>>
}
/** 宿主把一个工作区交给文件工具使用。工具按路径读写，驱动负责访问实际文件并核对版本。 */
export interface WorkspaceFiles extends Partial<WorkspaceDirectoryListing> {
  /** 文件不存在时返回 404。revision 由驱动生成，只在当前工作区的当前路径下使用。 */
  readText(path: string, signal: AbortSignal): Promise<Result<WorkspaceText>>
  /** 新建时传 null，修改时传上次读到的 revision。目标不符合预期时返回 409，并保留现有内容。 */
  writeText(path: string, text: string, expectedRevision: string | null, signal: AbortSignal): Promise<Result<WorkspaceWrite>>
}

/** 随任务保存的项目权限版本。任务开始后新增的授权对这次任务不可见。 */
export interface ProjectAccessSnapshot { readonly id: string; readonly version: number }

interface FileInfo {
  isFile: boolean
  isDirectory: boolean
  isSymlink: boolean
  size: number
  mode: number | null
  nlink: number | null
  fileAttributes: number | null
  readonly?: boolean
  mtime: Date | null
  birthtime?: Date | null
  ino: number | null
  dev: number | null
}

/** 桌面宿主从 Tauri 文件系统插件 v2 提供的操作，供工作区驱动访问本机文件。 */
export interface TauriWorkspaceFS {
  exists(path: string): Promise<boolean>
  lstat(path: string): Promise<FileInfo>
  readDir?(path: string): Promise<readonly { name: string; isFile: boolean; isDirectory: boolean; isSymlink: boolean }[]>
  open(path: string, options: { read?: boolean; write?: boolean; createNew?: boolean; mode?: number }): Promise<{
    stat(): Promise<FileInfo>
    read(buffer: Uint8Array): Promise<number | null>
    write(buffer: Uint8Array): Promise<number>
    close(): Promise<void>
  }>
  rename(from: string, to: string): Promise<void>
  remove(path: string): Promise<void>
}
