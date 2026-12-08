import { failure, success } from "../../kernel/result.js"
import { BrowserOwnership } from "../../kernel/session/ownership.js"
import { MAX_WORKSPACE_BYTES, validateWorkspaceText } from "../../workspace/files.js"
import { validateNativeWorkspacePath } from "../../workspace/native-policy.js"
import type { Result } from "../../interfaces/result.js"
import type { SessionOwnership } from "../../interfaces/session.js"
import type { WorkspaceEntry, WorkspaceFiles, WorkspaceText, WorkspaceWrite } from "../../interfaces/workspace.js"

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const changed = () => failure("文件版本已变化，请重新读取", 409)
const cancelled = () => failure("工作区操作已取消", 499)
const blocked = () => failure("工作区目录权限不足，请重新连接目录", 403)
const maxEntries = 4096

// Directory iteration and permission queries are implemented by browsers before some DOM declarations.
type IterableDirectory = FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> }
type DirectoryRoot = FileSystemDirectoryHandle & {
  queryPermission?(descriptor: { mode: "read" | "readwrite" }): Promise<PermissionState>
}

function errorName(error: unknown) {
  return error && typeof error === "object" && "name" in error ? error.name : undefined
}
function ioError(error: unknown, signal: AbortSignal) {
  if (signal.aborted) return cancelled()
  switch (errorName(error)) {
    case "NotAllowedError": case "SecurityError": return blocked()
    case "NotFoundError": return failure("工作区文件不存在", 404)
    case "TypeMismatchError": case "InvalidModificationError": return failure("工作区路径与条目类型不符", 400)
    case "NotReadableError": case "InvalidStateError": return changed()
    case "NoModificationAllowedError": return failure("目标文件正被占用或无法写入", 423)
    case "QuotaExceededError": return failure("文件系统空间不足", 507)
    default: return failure("浏览器无法访问工作区文件，请检查目录和文件状态")
  }
}

/** The host chooses and remembers the root. This adapter never opens a picker or requests permission. */
export class BrowserDirectoryWorkspaceFiles implements WorkspaceFiles {
  private readonly owner: SessionOwnership
  constructor(private readonly root: FileSystemDirectoryHandle, private readonly workspaceId: string, owner?: SessionOwnership) {
    if (!workspaceId?.trim() || root.kind !== "directory") throw new Error("工作区需要稳定标识和目录句柄")
    this.owner = owner ?? new BrowserOwnership("smith:browser-directory")
  }

  private async permitted(mode: "read" | "readwrite", signal: AbortSignal) {
    signal.throwIfAborted()
    const root: DirectoryRoot = this.root
    return !root.queryPermission || await root.queryPermission({ mode }) === "granted"
  }

  private async directory(parts: string[], signal: AbortSignal) {
    let directory = this.root
    for (const name of parts) {
      signal.throwIfAborted()
      directory = await directory.getDirectoryHandle(name)
    }
    return directory
  }

  async listDirectory(path: string, signal: AbortSignal): Promise<Result<WorkspaceEntry[]>> {
    try {
      if (path !== "") {
        const checked = validateNativeWorkspacePath(path)
        if (!checked.ok) return checked
      }
      if (!await this.permitted("read", signal)) return blocked()
      const directory = await this.directory(path ? path.split("/") : [], signal)
      const rows: WorkspaceEntry[] = []
      let seen = 0
      for await (const entry of (directory as IterableDirectory).values()) {
        signal.throwIfAborted()
        if (++seen > maxEntries) return failure("目录条目过多，请打开更具体的子目录", 413)
        const fullPath = path ? path + "/" + entry.name : entry.name
        if (validateNativeWorkspacePath(fullPath).ok) rows.push({ path: fullPath, kind: entry.kind })
      }
      signal.throwIfAborted()
      return success(rows.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    } catch (error) { return ioError(error, signal) }
  }

  private async revision(path: string, text: string): Promise<string> {
    const bytes = encoder.encode(JSON.stringify([this.workspaceId, path, text]))
    const hash = await crypto.subtle.digest("SHA-256", bytes)
    return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("")
  }

  private async snapshot(path: string, handle: FileSystemFileHandle, signal: AbortSignal): Promise<Result<WorkspaceText>> {
    signal.throwIfAborted()
    const file = await handle.getFile()
    if (file.size > MAX_WORKSPACE_BYTES) return failure("工作区文本文件超过 1 MiB", 413)
    const bytes = await file.arrayBuffer()
    if (bytes.byteLength !== file.size) return changed()
    let text: string
    try { text = decoder.decode(bytes) } catch { return failure("文件不是有效的 UTF-8 文本", 415) }
    const valid = validateWorkspaceText(text)
    if (!valid.ok) return valid
    const revision = await this.revision(path, text)
    signal.throwIfAborted()
    return success({ text, revision })
  }

  private async sameTarget(parts: string[], name: string, handle: FileSystemFileHandle, signal: AbortSignal) {
    try {
      const parent = await this.directory(parts, signal)
      return await handle.isSameEntry(await parent.getFileHandle(name))
    } catch (error) {
      if (errorName(error) === "NotFoundError" || errorName(error) === "TypeMismatchError") return false
      throw error
    }
  }

  async readText(path: string, signal: AbortSignal): Promise<Result<WorkspaceText>> {
    try {
      const valid = validateNativeWorkspacePath(path)
      if (!valid.ok) return valid
      if (!await this.permitted("read", signal)) return blocked()
      const parts = path.split("/")
      const name = parts.pop()!
      const parent = await this.directory(parts, signal)
      const handle = await parent.getFileHandle(name)
      const snapshot = await this.snapshot(path, handle, signal)
      if (!snapshot.ok) return snapshot
      const same = await this.sameTarget(parts, name, handle, signal)
      signal.throwIfAborted()
      return same ? snapshot : changed()
    } catch (error) {
      if (!signal.aborted && errorName(error) === "NotFoundError") {
        // 浏览器的旧 File 快照也可能报 NotFound，只有路径仍不存在才认定为删除。
        try {
          if (!await this.permitted("read", signal)) return blocked()
          const parts = path.split("/"), name = parts.pop()!
          const parent = await this.directory(parts, signal)
          await parent.getFileHandle(name)
          signal.throwIfAborted()
          return changed()
        } catch (current) { return ioError(current, signal) }
      }
      return ioError(error, signal)
    }
  }

  async writeText(path: string, text: string, expectedRevision: string | null, signal: AbortSignal): Promise<Result<WorkspaceWrite>> {
    const valid = validateNativeWorkspacePath(path)
    if (!valid.ok) return valid
    const validText = validateWorkspaceText(text)
    if (!validText.ok) return validText
    if (expectedRevision !== null && (typeof expectedRevision !== "string" || !expectedRevision))
      return failure("工作区文件版本无效", 400)
    // One lock per mounted root also covers case-insensitive aliases of a path on native disks.
    return this.owner.runExclusive(JSON.stringify(["directory", this.workspaceId]), async () => {
      try {
        if (!await this.permitted("readwrite", signal)) return blocked()
        const parts = path.split("/")
        const name = parts.pop()!
        let parent: FileSystemDirectoryHandle
        try { parent = await this.directory(parts, signal) } catch (error) {
          return errorName(error) === "NotFoundError" ? failure("工作区文件需要已存在的父目录", 422) : ioError(error, signal)
        }
        let handle: FileSystemFileHandle
        try {
          handle = await parent.getFileHandle(name)
          if (expectedRevision === null) return changed()
        } catch (error) {
          if (errorName(error) !== "NotFoundError") throw error
          if (expectedRevision !== null) return changed()
          signal.throwIfAborted()
          handle = await parent.getFileHandle(name, { create: true })
        }
        const original = await this.snapshot(path, handle, signal)
        if (!original.ok) return original
        // create:true can return an entry concurrently created by an external process.
        if (expectedRevision === null ? original.data.text !== "" : original.data.revision !== expectedRevision) return changed()
        const revision = await this.revision(path, text)
        signal.throwIfAborted()
        const options = { mode: "exclusive", keepExistingData: false }
        const stream = await handle.createWritable(options)
        let committed = false
        try {
          await stream.write(encoder.encode(text))
          if (!await this.sameTarget(parts, name, handle, signal)) return changed()
          const current = await this.snapshot(path, handle, signal)
          if (!current.ok) return current
          if (original.data.revision !== current.data.revision) return changed()
          signal.throwIfAborted()
          try { await stream.close() } catch (error) {
            // A host can lose its acknowledgement after publishing. Check the actual path before reporting success.
            const saved = await this.readText(path, new AbortController().signal)
            if (revision === original.data.revision || !saved.ok || saved.data.revision !== revision) throw error
          }
          committed = true
          return success({ revision })
        } finally {
          if (!committed) await stream.abort().catch(() => {})
        }
      } catch (error) { return ioError(error, signal) }
    })
  }
}
