import { failure } from "../kernel/result.js"
import { validateWorkspacePath } from "./files.js"
import type { Result } from "../interfaces/result.js"

const privateNames = new Set([".git", ".hg", ".svn", ".ssh", ".aws", ".gnupg", ".codex",
  ".npmrc", ".netrc", "_netrc", ".pypirc", ".git-credentials", ".env"])

/** Shared native-host protections for credentials, metadata, internal files and DOS short aliases. */
export function validateNativeWorkspacePath(path: string): Result<string> {
  const parsed = validateWorkspacePath(path)
  if (!parsed.ok) return parsed
  for (const part of path.split("/")) {
    const name = part.toLowerCase()
    if (privateNames.has(name) || name.startsWith(".env.") || name.startsWith(".smith-workspace") ||
        /\.(pem|key|p12|pfx)$/.test(name) || /~[0-9]/.test(name)) return failure("该路径受工作区保护", 403)
  }
  return parsed
}

/** Cleanup cannot reverse an already published write. Preserve its receipt if an artifact remains. */
export async function withWorkspaceCleanup<T>(name: string, run: () => Promise<Result<T>>,
  release: () => Promise<void>, onError: (error: unknown) => Result<never>): Promise<Result<T>> {
  let result: Result<T>
  try { result = await run() } catch (error) { result = onError(error) }
  try { await release() } catch {
    const message = result.msg || (result.ok ? "文件写入已提交" : "工作区操作失败")
    return { ...result, msg: message + "。请在写入进程退出后检查遗留的 " + name }
  }
  return result
}
