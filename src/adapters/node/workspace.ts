import { createHash, randomUUID } from "node:crypto"
import { constants, realpathSync, statSync, type BigIntStats } from "node:fs"
import { access, link, lstat, open, opendir, realpath, rename, unlink, type FileHandle } from "node:fs/promises"
import { join, relative, resolve } from "node:path"
import { failure, success } from "../../kernel/result.js"
import { MemoryOwnership } from "../../kernel/session/ownership.js"
import { MAX_WORKSPACE_BYTES, validateWorkspaceText } from "../../workspace/files.js"
import { validateNativeWorkspacePath, withWorkspaceCleanup } from "../../workspace/native-policy.js"
import type { Result } from "../../interfaces/result.js"
import type { WorkspaceEntry, WorkspaceFiles, WorkspaceText, WorkspaceWrite } from "../../interfaces/workspace.js"

const localWriters = new MemoryOwnership()
const lockName = ".smith-workspace.lock"
const noFollow = constants.O_NOFOLLOW ?? 0
const nonBlocking = constants.O_NONBLOCK ?? 0
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

function codeOf(error: unknown) { return (error as NodeJS.ErrnoException | null)?.code }
function ioFailure(error: unknown, signal: AbortSignal): Result<never> {
  if (signal.aborted) return failure("工作区操作已取消", 499)
  switch (codeOf(error)) {
    case "ENOENT": return failure("工作区文件不存在", 404)
    case "EEXIST": return failure("目标已存在，请重新预览", 409)
    case "ELOOP": case "EACCES": case "EPERM": return failure("工作区路径不可访问", 403)
    case "EISDIR": case "ENOTDIR": return failure("工作区路径与文件类型不符", 400)
    default: return failure("本机文件系统操作失败")
  }
}
function sameFile(a: BigIntStats, b: BigIntStats) { return a.dev === b.dev && a.ino === b.ino }
function sameVersion(a: BigIntStats, b: BigIntStats) {
  return sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.mode === b.mode
}
function revision(file: string, stat: BigIntStats, bytes: Uint8Array) {
  return createHash("sha256").update(JSON.stringify([file, String(stat.dev), String(stat.ino),
    String(stat.mtimeNs), String(stat.mode)])).update(bytes).digest("hex")
}
interface Target { file: string; parent: string; parentStat: BigIntStats }
interface Snapshot extends WorkspaceText { stat: BigIntStats }

async function unlinkOwned(file: string, owned: BigIntStats, target: Target) {
  if (relative(target.parent, await realpath(target.parent)) !== "" ||
      !sameFile(target.parentStat, await lstat(target.parent, { bigint: true }))) throw new Error("工作目录已变化")
  const current = await lstat(file, { bigint: true })
  if (!sameFile(current, owned) || !current.isFile()) throw new Error("临时文件已变化")
  await unlink(file)
}

/** Bind a trusted, user-controlled local project. Parent directories must already exist. */
export class NodeWorkspaceFiles implements WorkspaceFiles {
  private readonly root: string
  private readonly rootStat: BigIntStats

  constructor(root: string) {
    this.root = realpathSync.native(resolve(root))
    this.rootStat = statSync(this.root, { bigint: true })
    if (!this.rootStat.isDirectory()) throw new Error("工作区根必须是目录")
  }

  private async directory(parts: readonly string[]): Promise<Result<Pick<Target, "parent" | "parentStat">>> {
    let parent = this.root
    let parentStat: BigIntStats
    try { parentStat = await lstat(parent, { bigint: true }) }
    catch (error) {
      if (codeOf(error) === "ENOENT") return failure("工作区根目录已移除", 422)
      throw error
    }
    if (!parentStat.isDirectory() || !sameFile(parentStat, this.rootStat))
      return failure("工作区根目录已变化", 403)
    for (const part of parts) {
      parent = join(parent, part)
      try { parentStat = await lstat(parent, { bigint: true }) }
      catch (error) {
        if (codeOf(error) === "ENOENT") return failure("工作区文件需要已存在的父目录", 422)
        throw error
      }
      if (parentStat.isSymbolicLink()) return failure("工作区不跟随链接目录", 403)
      if (!parentStat.isDirectory()) return failure("父路径不是目录", 400)
    }
    if (relative(parent, await realpath(parent)) !== "") return failure("工作区父路径已变化", 403)
    return success({ parent, parentStat })
  }

  private async target(path: string): Promise<Result<Target>> {
    const parsed = validateNativeWorkspacePath(path)
    if (!parsed.ok) return parsed
    const parts = path.split("/")
    const directory = await this.directory(parts.slice(0, -1))
    return directory.ok ? success({ ...directory.data, file: join(directory.data.parent, parts.at(-1)!) }) : directory
  }

  async listDirectory(path: string, signal: AbortSignal): Promise<Result<WorkspaceEntry[]>> {
    try {
      signal.throwIfAborted()
      if (path) {
        const checked = validateNativeWorkspacePath(path)
        if (!checked.ok) return checked
      }
      const directory = await this.directory(path ? path.split("/") : [])
      if (!directory.ok) return directory
      const entries: WorkspaceEntry[] = []
      const { parent, parentStat } = directory.data
      let scanned = 0
      for await (const child of await opendir(parent)) {
        signal.throwIfAborted()
        if (++scanned > 4096) return failure("单个工作区目录超过 4096 项，请指定子目录", 413)
        const name = path ? path + "/" + child.name : child.name
        if (child.isSymbolicLink() || !validateNativeWorkspacePath(name).ok) continue
        if (child.isFile() || child.isDirectory()) entries.push({ path: name, kind: child.isFile() ? "file" : "directory" })
      }
      if (relative(parent, await realpath(parent)) !== "" || !sameFile(parentStat, await lstat(parent, { bigint: true })))
        return failure("工作目录已变化，请重新读取", 409)
      return success(entries)
    } catch (error) { return ioFailure(error, signal) }
  }

  private async snapshot(target: Target, signal: AbortSignal): Promise<Result<Snapshot>> {
    const { file } = target
    const before = await lstat(file, { bigint: true })
    if (!before.isFile() || before.nlink !== 1n) return failure("工作区仅读取独立的普通文件", 403)
    const handle = await open(file, constants.O_RDONLY | noFollow | nonBlocking)
    try {
      const stat = await handle.stat({ bigint: true })
      if (!stat.isFile() || stat.nlink !== 1n || !sameVersion(before, stat) ||
          relative(file, await realpath(file)) !== "" || !sameFile(target.parentStat, await lstat(target.parent, { bigint: true })))
        return failure("文件路径已变化，请重新读取", 409)
      if (stat.size > BigInt(MAX_WORKSPACE_BYTES)) return failure("工作区文本文件超过 1 MiB", 413)
      // Read at most the stat-sized buffer even if another process is appending.
      const bytes = Buffer.alloc(Number(stat.size))
      let offset = 0
      while (offset < bytes.length) {
        signal.throwIfAborted()
        const read = await handle.read(bytes, offset, bytes.length - offset, offset)
        if (!read.bytesRead) return failure("文件在读取时已变化", 409)
        offset += read.bytesRead
      }
      signal.throwIfAborted()
      if (!sameVersion(stat, await handle.stat({ bigint: true }))) return failure("文件在读取时已变化", 409)
      let text: string
      try { text = decoder.decode(bytes) } catch { return failure("文件不是有效的 UTF-8 文本", 415) }
      const validated = validateWorkspaceText(text)
      if (!validated.ok) return validated
      return success({ text, revision: revision(file, stat, bytes), stat })
    } finally { await handle.close() }
  }

  async readText(path: string, signal: AbortSignal): Promise<Result<WorkspaceText>> {
    try {
      signal.throwIfAborted()
      const target = await this.target(path)
      if (!target.ok) return target
      const read = await this.snapshot(target.data, signal)
      return read.ok ? success({ text: read.data.text, revision: read.data.revision }) : read
    } catch (error) { return ioFailure(error, signal) }
  }

  async writeText(path: string, text: string, expectedRevision: string | null,
    signal: AbortSignal): Promise<Result<WorkspaceWrite>> {
    try {
      signal.throwIfAborted()
      const validated = validateWorkspaceText(text)
      if (!validated.ok) return validated
      const first = await this.target(path)
      if (!first.ok) return first
      const { parent } = first.data
      return await localWriters.runExclusive(parent, async () => {
        try {
          signal.throwIfAborted()
          const target = await this.target(path)
          if (!target.ok) return target
          if (!sameFile(first.data.parentStat, target.data.parentStat)) return failure("工作目录已变化", 409)
          const lockPath = join(parent, lockName)
          let lock: FileHandle
          try { lock = await open(lockPath, "wx", 0o600) }
          catch (error) {
            if (codeOf(error) !== "EEXIST") throw error
            return failure("工作目录正被写入。若写入进程已终止，请清理该目录的 " + lockName + " 后重试", 423)
          }
          return withWorkspaceCleanup(lockName, () => this.publish(path, target.data, text, expectedRevision, signal),
            async () => {
              let lockStat: BigIntStats
              try { lockStat = await lock.stat({ bigint: true }) } finally { await lock.close() }
              await unlinkOwned(lockPath, lockStat, target.data)
            }, error => ioFailure(error, signal))
        } catch (error) { return ioFailure(error, signal) }
      })
    } catch (error) { return ioFailure(error, signal) }
  }

  private async current(target: Target, expected: string | null, signal: AbortSignal): Promise<Result<Snapshot | null>> {
    try {
      const snapshot = await this.snapshot(target, signal)
      if (!snapshot.ok) return snapshot
      return snapshot.data.revision === expected ? snapshot : failure("工作区文件已变化，请重新预览", 409)
    } catch (error) {
      if (codeOf(error) !== "ENOENT") throw error
      return expected === null ? success(null) : failure("工作区文件已移除，请重新预览", 409)
    }
  }

  private async publish(path: string, target: Target, text: string, expected: string | null,
    signal: AbortSignal): Promise<Result<WorkspaceWrite>> {
    const current = await this.current(target, expected, signal)
    if (!current.ok) return current
    if (current.data) {
      if ((current.data.stat.mode & 0o222n) === 0n) return failure("工作区文件是只读的", 403)
      await access(target.file, constants.W_OK)
    }
    const tempName = ".smith-workspace-" + randomUUID() + ".tmp"
    const temp = join(target.parent, tempName)
    const handle = await open(temp, "wx", 0o600)
    let original: BigIntStats | undefined
    let removeTemp = true
    return withWorkspaceCleanup(tempName, async () => {
      const bytes = Buffer.from(text, "utf8")
      let stat: BigIntStats
      try {
        original = await handle.stat({ bigint: true })
        await handle.writeFile(bytes, { signal })
        if (current.data) await handle.chmod(Number(current.data.stat.mode & 0o777n))
        await handle.sync()
        stat = await handle.stat({ bigint: true })
      } finally { await handle.close() }
      const checked = await this.target(path)
      if (!checked.ok) return checked
      if (!sameFile(target.parentStat, checked.data.parentStat)) return failure("工作目录已变化", 409)
      const fresh = await this.current(target, expected, signal)
      if (!fresh.ok) return fresh
      if (!sameVersion(stat, await lstat(temp, { bigint: true }))) return failure("待提交的临时文件已变化", 409)
      signal.throwIfAborted()
      if (expected === null) {
        // link is no-clobber even when another application creates the destination concurrently.
        await link(temp, target.file)
      } else {
        await rename(temp, target.file)
        removeTemp = false
      }
      return success({ revision: revision(target.file, stat, bytes) })
    }, async () => {
      if (removeTemp) {
        if (!original) throw new Error("无法确认临时文件身份")
        await unlinkOwned(temp, original, target)
      }
    }, error => ioFailure(error, signal))
  }
}
