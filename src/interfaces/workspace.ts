import { z } from "zod"
import type { Result } from "./result.js"

export const workspaceMountInputSchema = z.strictObject({
  /** 仅自带目录设置此字段。停用保留关联，撤销文件访问。 */
  builtIn: z.enum(["enabled", "disabled"]).optional(),
  workspaceId: z.string().min(1).regex(/\S/), label: z.string().trim().min(1), mode: z.enum(["read-only", "read-write"])
})
export const workspaceMountSchema = workspaceMountInputSchema.extend({ id: z.string().min(1) })
/** 项目或会话对一个工作区的关联。id 标识关联，workspaceId 标识文件空间。 */
export type WorkspaceMount = z.infer<typeof workspaceMountSchema>

/** 登记记录的 id 是 workspaceId，挂载时引用它。binding 是宿主重开目录所需的定位信息，权限在打开时检查。 */
export interface WorkspaceRecord<Binding> { id: string; name: string; binding: Binding }

/** 打开后的工作区沿用登记记录的 workspaceId。connected 表示本次检查能否访问，写入时仍须核对写权限。 */
export interface Workspace {
  readonly id: string
  readonly name: string
  readonly connected: boolean
  readonly files: WorkspaceFiles
}
export interface WorkspaceStore<Binding> {
  list(): Promise<Result<WorkspaceRecord<Binding>[]>>
  get(workspaceId: string): Promise<Result<WorkspaceRecord<Binding> | null>>
  /** 首次登记，ID 冲突时返回 409。 */
  add(record: WorkspaceRecord<Binding>): Promise<Result<void>>
  /** 原子更新登记名称，保留 ID 和目录绑定。缺少记录时返回 404。 */
  update(workspaceId: string, patch: { name: string }): Promise<Result<void>>
  /** 仅移除登记记录。缺少记录时返回 404。 */
  delete(workspaceId: string): Promise<Result<void>>
}
/** 管理工作区清单。get 读取一份完整记录，list 只列名称和 ID，两者都不访问目录。 */
export interface WorkspaceManager<Binding> extends Omit<WorkspaceStore<Binding>, "list"> {
  list(): Promise<Result<Pick<WorkspaceRecord<Binding>, "id" | "name">[]>>
}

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
