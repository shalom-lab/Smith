import { failure, success, type Result } from "../core/result.js"

export interface WorkspaceText { text: string; revision: string }
export interface WorkspaceWrite { revision: string }
export interface WorkspaceEntry { path: string; kind: "file" | "directory" }
export interface WorkspaceDirectoryListing {
  /** Direct children only. An empty path is the root. Returned paths are relative to the workspace. */
  listDirectory(directory: string, signal: AbortSignal): Promise<Result<WorkspaceEntry[]>>
}

/** A host binds this capability to one workspace before installing its tools. */
export interface WorkspaceFiles extends Partial<WorkspaceDirectoryListing> {
  /** A missing file returns 404. Revisions are opaque and scoped to the bound workspace and path. */
  readText(path: string, signal: AbortSignal): Promise<Result<WorkspaceText>>
  /** null means create-only. A changed target returns 409 without applying the requested text. */
  writeText(path: string, text: string, expectedRevision: string | null, signal: AbortSignal): Promise<Result<WorkspaceWrite>>
}

export const MAX_WORKSPACE_BYTES = 1024 * 1024
const encoder = new TextEncoder()
const invalidPathChar = /[\\<>:"|?*\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u
const device = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/i

/** Accept one portable spelling. Never rewrite a rejected input into another file's name. */
export function validateWorkspacePath(path: string): Result<string> {
  if (typeof path !== "string" || !path || path.length > 4096 || invalidPathChar.test(path) ||
      encoder.encode(path).length > 4096) return failure("需要工作区内以 / 分隔的相对文件路径", 400)
  for (const part of path.split("/")) {
    if (!part || part.endsWith(".") || part.endsWith(" ") || device.test(part.split(".")[0].trimEnd()) ||
        encoder.encode(part).length > 255) return failure("文件路径含有无效或保留的路径段", 400)
  }
  return success(path)
}

export function validateWorkspaceText(text: string): Result<void> {
  if (typeof text !== "string") return failure("需要文本文件内容", 400)
  if (text.length > MAX_WORKSPACE_BYTES || encoder.encode(text).length > MAX_WORKSPACE_BYTES)
    return failure("工作区文本文件超过 1 MiB", 413)
  if (/[\0\ud800-\udfff]/u.test(text)) return failure("工作区文件需要有效的 Unicode 文本且不能包含 NUL", 400)
  return success(undefined)
}
