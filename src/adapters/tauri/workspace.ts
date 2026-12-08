import { failure, success } from "../../kernel/result.js"
import { MAX_WORKSPACE_BYTES, validateWorkspaceText } from "../../workspace/files.js"
import { validateNativeWorkspacePath, withWorkspaceCleanup } from "../../workspace/native-policy.js"
import type {
  WorkspaceDirectoryListing, WorkspaceEntry, WorkspaceFiles, WorkspaceText,
  WorkspaceWrite
} from "../../interfaces/workspace.js"
import type { Result } from "../../interfaces/result.js"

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


const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const encoder = new TextEncoder()
const cancelled = () => failure("工作区操作已取消", 499)
const changed = () => failure("文件已变化，请重新读取", 409)
const missing = () => failure("工作区文件不存在", 404)
const ioError = () => failure("Tauri 无法访问工作区文件，请检查目录授权和文件状态")
const isLink = (info: FileInfo) => info.isSymlink || ((info.fileAttributes ?? 0) & 0x400) !== 0
const isTextCandidate = (info: FileInfo) => info.isFile && !isLink(info) && (info.nlink === null || info.nlink === 1)

function identity(info: FileInfo) {
  return [info.dev, info.ino, info.size, info.mtime?.getTime(), info.birthtime?.getTime(), info.mode, info.fileAttributes].join("/")
}
// A trailing slash on a child path makes some lstat implementations follow the final link.
function directoryName(path: string) { return /^(?:[a-z]:)?\/$/i.test(path) ? path : path.slice(0, -1) }
async function contentRevision(path: string, bytes: Uint8Array<ArrayBuffer>) {
  const prefix = encoder.encode(path + "\0")
  const content = new Uint8Array(prefix.length + bytes.length)
  content.set(prefix)
  content.set(bytes, prefix.length)
  const hash = await crypto.subtle.digest("SHA-256", content)
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("")
}

/** The native Tauri capability scope must also restrict access to the authorized project. */
export class TauriWorkspaceFiles implements WorkspaceFiles {
  private readonly root: string
  readonly listDirectory?: WorkspaceDirectoryListing["listDirectory"]
  constructor(root: string, private readonly fs: TauriWorkspaceFS) {
    const normalized = root.replaceAll("\\", "/")
    if (!/^(?:[a-z]:\/|\/)/i.test(normalized) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(normalized))
      throw new Error("Tauri 工作区需要宿主选择的绝对目录")
    this.root = normalized.replace(/\/+$/, "") + "/"
    const readDir = fs.readDir?.bind(fs)
    if (readDir) this.listDirectory = (path, signal) => this.list(path, signal, readDir)
  }

  private async directory(path: string, includeLast = false) {
    if (path !== "" || !includeLast) {
      const valid = validateNativeWorkspacePath(path)
      if (!valid.ok) return valid
    }
    const parts = path ? path.split("/") : []
    if (!includeLast) parts.pop()
    let parent = this.root
    for (const part of ["", ...parts]) {
      if (part) parent += part + "/"
      const directory = directoryName(parent)
      let info: FileInfo
      try { info = await this.fs.lstat(directory) }
      catch { return await this.fs.exists(directory) ? ioError() : failure("工作区父目录不存在", 422) }
      if (!info.isDirectory || isLink(info)) return failure("工作区目录路径无效或包含链接", 403)
    }
    return success(parent)
  }

  private async list(path: string, signal: AbortSignal, readDir: NonNullable<TauriWorkspaceFS["readDir"]>): Promise<Result<WorkspaceEntry[]>> {
    try {
      signal.throwIfAborted()
      const directory = await this.directory(path, true)
      if (!directory.ok) return directory
      const name = directoryName(directory.data)
      const before = await this.fs.lstat(name)
      if (!before.isDirectory || isLink(before)) return failure("工作区目录已变化", 409)
      const children = await readDir(name)
      if (children.length > 4096) return failure("单个工作区目录超过 4096 项，请指定子目录", 413)
      const entries: WorkspaceEntry[] = []
      for (const child of children) {
        signal.throwIfAborted()
        const relative = path ? path + "/" + child.name : child.name
        if (child.isSymlink || child.name.includes("/") || !validateNativeWorkspacePath(relative).ok) continue
        const stat = await this.fs.lstat(directory.data + child.name)
        if (isLink(stat)) continue
        if (stat.isDirectory || isTextCandidate(stat)) entries.push({ path: relative, kind: stat.isDirectory ? "directory" : "file" })
      }
      signal.throwIfAborted()
      const checked = await this.directory(path, true)
      if (!checked.ok) return checked
      const after = await this.fs.lstat(name)
      if (!after.isDirectory || isLink(after) || identity(before) !== identity(after)) return failure("工作区目录已变化", 409)
      signal.throwIfAborted()
      return success(entries)
    } catch { return signal.aborted ? cancelled() : ioError() }
  }

  private async removeOwned(path: string, file: string, owned: FileInfo | undefined) {
    if (!owned || !(await this.directory(path)).ok) throw new Error("无法确认工作区路径")
    const info = await this.fs.lstat(file)
    if (!isTextCandidate(info) || identity(info) !== identity(owned)) throw new Error("临时文件已变化")
    await this.fs.remove(file)
  }

  private async snapshot(file: string, signal: AbortSignal): Promise<Result<WorkspaceText & { mode: number; readonly: boolean }>> {
    let before: FileInfo
    try { before = await this.fs.lstat(file) }
    catch {
      return await this.fs.exists(file) ? ioError() : missing()
    }
    if (!isTextCandidate(before)) return failure("工作区仅读取普通文件", 403)
    if (!Number.isSafeInteger(before.size) || before.size < 0) return ioError()
    if (before.size > MAX_WORKSPACE_BYTES) return failure("工作区文本文件超过 1 MiB", 413)
    const handle = await this.fs.open(file, { read: true })
    try {
      const opened = await handle.stat()
      if (!isTextCandidate(opened) || identity(opened) !== identity(before)) return changed()
      const bytes = new Uint8Array(before.size)
      let offset = 0
      while (offset < bytes.length) {
        signal.throwIfAborted()
        const chunk = bytes.subarray(offset, Math.min(offset + 65536, bytes.length))
        const n = await handle.read(chunk)
        if (!n || !Number.isSafeInteger(n) || n < 0 || n > chunk.length) return changed()
        offset += n
      }
      const after = await this.fs.lstat(file)
      if (!isTextCandidate(after) || identity(after) !== identity(before) || identity(await handle.stat()) !== identity(before)) return changed()
      let text: string
      try { text = decoder.decode(bytes) } catch { return failure("文件不是有效的 UTF-8 文本", 415) }
      const valid = validateWorkspaceText(text)
      if (!valid.ok) return valid
      const mode = (before.mode ?? 0o600) & 0o777
      return success({ text, revision: await contentRevision(file, bytes), mode, readonly: !!before.readonly || !(mode & 0o222) })
    } finally { await handle.close() }
  }

  async readText(path: string, signal: AbortSignal): Promise<Result<WorkspaceText>> {
    try {
      signal.throwIfAborted()
      const parent = await this.directory(path)
      if (!parent.ok) return parent
      const current = await this.snapshot(this.root + path, signal)
      if (signal.aborted) return cancelled()
      return current.ok ? success({ text: current.data.text, revision: current.data.revision }) : current
    } catch { return signal.aborted ? cancelled() : ioError() }
  }

  async writeText(path: string, text: string, expectedRevision: string | null, signal: AbortSignal): Promise<Result<WorkspaceWrite>> {
    try {
      signal.throwIfAborted()
      const valid = validateWorkspaceText(text)
      if (!valid.ok) return valid
      const directory = await this.directory(path)
      if (!directory.ok) return directory
      signal.throwIfAborted()
      const lock = directory.data + ".smith-workspace.lock"
      let lockHandle
      try { lockHandle = await this.fs.open(lock, { write: true, createNew: true, mode: 0o600 }) }
      catch {
        return await this.fs.exists(lock) ? failure("工作目录正被写入，请检查 .smith-workspace.lock 后重试", 423) : ioError()
      }
      let lockInfo: FileInfo | undefined
      return await withWorkspaceCleanup(".smith-workspace.lock", async () => {
        lockInfo = await lockHandle.stat()
        return this.commit(path, directory.data, text, expectedRevision, signal)
      }, async () => {
        try { await lockHandle.close() } finally { await this.removeOwned(path, lock, lockInfo) }
      }, () => signal.aborted ? cancelled() : ioError())
    } catch { return signal.aborted ? cancelled() : ioError() }
  }

  private async commit(path: string, parent: string, text: string, expected: string | null, signal: AbortSignal): Promise<Result<WorkspaceWrite>> {
    const file = this.root + path
    const current = await this.snapshot(file, signal)
    if (!current.ok && current.code !== 404) return current
    if ((current.data?.revision ?? null) !== expected) return changed()
    if (current.data?.readonly) return failure("工作区文件是只读的", 403)
    const bytes = encoder.encode(text)
    const revision = await contentRevision(file, bytes)
    signal.throwIfAborted()
    const tempName = ".smith-workspace-" + crypto.randomUUID() + ".tmp"
    const staged = parent + tempName
    const staging = await this.fs.open(staged, { write: true, createNew: true, mode: current.data?.mode ?? 0o600 })
    let reservation: FileInfo | undefined
    let stagedInfo: FileInfo | undefined
    let published = false
    return withWorkspaceCleanup(tempName, async () => {
      try {
        let offset = 0
        while (offset < bytes.length) {
          signal.throwIfAborted()
          const chunk = bytes.subarray(offset, Math.min(offset + 65536, bytes.length))
          const n = await staging.write(chunk)
          if (!Number.isSafeInteger(n) || n <= 0 || n > chunk.length) return ioError()
          offset += n
        }
      } finally {
        try { stagedInfo = await staging.stat() } finally { await staging.close() }
      }
      const directory = await this.directory(path)
      if (!directory.ok) return directory
      const stagedNow = await this.fs.lstat(staged)
      if (!isTextCandidate(stagedNow) || stagedNow.size !== bytes.length || identity(stagedNow) !== identity(stagedInfo)) return changed()
      if (current.ok) {
        const fresh = await this.snapshot(file, signal)
        if (!fresh.ok) return fresh.code === 404 ? changed() : fresh
        if (fresh.data.revision !== expected || fresh.data.readonly || fresh.data.mode !== current.data.mode) return changed()
      } else {
        // The plugin has no no-replace rename. Reserve the target exclusively after staging all bytes.
        let handle
        try { handle = await this.fs.open(file, { write: true, createNew: true, mode: 0o600 }) }
        catch { return await this.fs.exists(file) ? changed() : ioError() }
        try { reservation = await handle.stat() } finally { await handle.close() }
        const final = await this.fs.lstat(file)
        if (!isTextCandidate(final) || final.size !== 0 || identity(final) !== identity(reservation)) return changed()
      }
      signal.throwIfAborted()
      try { await this.fs.rename(staged, file) }
      catch (error) {
        if (await this.fs.exists(staged)) throw error
        // The native replacement may have committed before the IPC acknowledgment was lost.
        published = true
        const confirmed = await this.snapshot(file, new AbortController().signal)
        return confirmed.ok && confirmed.data.revision === revision ? success({ revision })
          : failure("工作区文件的提交结果未确认，请先读取目标文件核实")
      }
      published = true
      return success({ revision })
    }, async () => {
      if (!published) {
        try {
          if (reservation && await this.fs.exists(file)) {
            const final = await this.fs.lstat(file)
            if (final.size === 0 && identity(final) === identity(reservation)) await this.removeOwned(path, file, reservation)
          }
        } finally { await this.removeOwned(path, staged, stagedInfo) }
      }
    }, () => signal.aborted ? cancelled() : ioError())
  }
}
