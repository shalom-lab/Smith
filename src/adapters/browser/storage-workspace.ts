import { z } from "zod"
import { waitWithSignal } from "../../kernel/abort.js"
import { describe, failure, success } from "../../kernel/result.js"
import { BrowserOwnership } from "../../kernel/session/ownership.js"
import { storageOwner } from "../../kernel/storage/coordination.js"
import { validateWorkspacePath, validateWorkspaceText } from "../../workspace/files.js"
import type { Result } from "../../interfaces/result.js"
import type { SessionOwnership } from "../../interfaces/session.js"
import type { IStorage } from "../../interfaces/storage.js"
import type { WorkspaceEntry, WorkspaceFiles, WorkspaceText, WorkspaceWrite } from "../../interfaces/workspace.js"

const fileRecord = z.strictObject({ text: z.string(), revision: z.string().min(1) })
const fileNamespace = "smith:workspace-file:v1"

/** Use an origin-wide lock namespace in browser windows and workers, including independently opened tabs.
 * Other hosts sharing a database across processes must inject their own shared owner. */
export class StorageWorkspaceFiles implements WorkspaceFiles {
  private readonly owner: SessionOwnership

  constructor(private readonly storage: IStorage, private readonly workspaceId: string, owner?: SessionOwnership) {
    this.owner = owner ?? (typeof globalThis.location !== "undefined"
      ? new BrowserOwnership("smith:workspace-files:v1") : storageOwner(storage))
  }

  private key(path: string): Result<string> {
    if (typeof this.workspaceId !== "string" || !this.workspaceId.trim()) return failure("工作区标识不能为空")
    const checked = validateWorkspacePath(path)
    return checked.ok ? success(JSON.stringify([fileNamespace, this.workspaceId, checked.data])) : checked
  }

  /** Enumerate this virtual workspace without loading file contents. */
  listPaths(signal: AbortSignal): Promise<Result<string[]>> { return this.pathsBelow("", signal) }

  async listDirectory(directory: string, signal: AbortSignal): Promise<Result<WorkspaceEntry[]>> {
    if (directory) {
      const checked = validateWorkspacePath(directory)
      if (!checked.ok) return checked
    }
    const prefix = directory ? directory + "/" : ""
    const paths = await this.pathsBelow(prefix, signal)
    if (!paths.ok) return paths
    if (directory && !paths.data.length) return failure("工作区目录不存在", 404)
    const children = new Map<string, WorkspaceEntry>()
    for (const path of paths.data) {
      const slash = path.indexOf("/", prefix.length)
      if (slash < 0) children.set(path, { path, kind: "file" })
      else children.set(path.slice(0, slash + 1), { path: path.slice(0, slash), kind: "directory" })
    }
    return success([...children.values()])
  }

  private async pathsBelow(pathPrefix: string, signal: AbortSignal): Promise<Result<string[]>> {
    try {
      signal.throwIfAborted()
      if (typeof this.workspaceId !== "string" || !this.workspaceId.trim()) return failure("工作区标识不能为空")
      const keys = this.storage.keys?.bind(this.storage)
      if (!keys) return failure("存储驱动不支持列出文件", 501)
      let prefix = JSON.stringify([fileNamespace, this.workspaceId]).slice(0, -1) + ","
      if (pathPrefix) prefix += JSON.stringify(pathPrefix).slice(0, -1)
      const found = await waitWithSignal(signal, () => keys(prefix))
      if (!found.ok) return found
      const paths: string[] = []
      for (const key of found.data) {
        if (!key.startsWith(prefix)) continue
        const tuple: unknown = JSON.parse(key)
        if (!Array.isArray(tuple) || tuple.length !== 3 || tuple[0] !== fileNamespace ||
          tuple[1] !== this.workspaceId || !validateWorkspacePath(tuple[2]).ok)
          return failure("工作区文件索引格式无效")
        if (tuple[2].startsWith(pathPrefix)) paths.push(tuple[2])
      }
      return success(paths.sort())
    } catch (error) { return signal.aborted ? failure("工作区操作已取消", 499) : failure(describe(error)) }
  }

  private async load(key: string, signal: AbortSignal): Promise<Result<WorkspaceText | null>> {
    const entry = await waitWithSignal(signal, () => this.storage.get(key))
    if (!entry.ok) return entry
    if (entry.data === null) return success(null)
    const record = fileRecord.safeParse(entry.data)
    if (!record.success) return failure("工作区文件记录格式无效")
    const text = validateWorkspaceText(record.data.text)
    return text.ok ? success(record.data) : text
  }

  async readText(path: string, signal: AbortSignal): Promise<Result<WorkspaceText>> {
    try {
      const key = this.key(path)
      if (!key.ok) return key
      const file = await this.load(key.data, signal)
      if (!file.ok) return file
      return file.data === null ? failure("工作区文件不存在", 404) : success(file.data)
    } catch (error) { return signal.aborted ? failure("工作区操作已取消", 499) : failure(describe(error)) }
  }

  async writeText(path: string, text: string, expectedRevision: string | null,
    signal: AbortSignal): Promise<Result<WorkspaceWrite>> {
    try {
      signal.throwIfAborted()
      const key = this.key(path)
      if (!key.ok) return key
      const checked = validateWorkspaceText(text)
      if (!checked.ok) return checked
      if (expectedRevision !== null && (typeof expectedRevision !== "string" || !expectedRevision))
        return failure("文件版本无效")
      const result = await this.owner.runExclusive(key.data, async () => {
        const current = await this.load(key.data, signal)
        if (!current.ok) return current
        if ((current.data?.revision ?? null) !== expectedRevision) return failure("文件版本已变化，请重新预览", 409)
        signal.throwIfAborted()
        const revision = crypto.randomUUID()
        let saved: Result<void>
        try { saved = await this.storage.set(key.data, { revision, text }) }
        catch (error) { saved = failure(describe(error)) }
        if (!saved.ok) {
          // A driver can lose the acknowledgment after committing. Verify under the same writer lock.
          const confirmed = await this.storage.get(key.data)
          if (!confirmed.ok) return saved
          const record = fileRecord.safeParse(confirmed.data)
          if (!record.success || record.data.revision !== revision || record.data.text !== text) return saved
        }
        return success({ revision })
      })
      return !result.ok && signal.aborted ? failure("工作区操作已取消", 499) : result
    } catch (error) { return signal.aborted ? failure("工作区操作已取消", 499) : failure(describe(error)) }
  }
}
