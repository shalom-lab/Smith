import type { SessionLock } from "../interfaces/persistence.js"
import { failure } from "../kernel/result.js"
import type { ProjectManager } from "../interfaces/project.js"
import type { Result } from "../interfaces/result.js"
import type { SessionDirectoryStore } from "../interfaces/session.js"
import type { WorkspaceMount } from "../interfaces/workspace.js"

type Link = Pick<WorkspaceMount, "workspaceId" | "builtIn">

/** Serialize competing claims before entering project/session locks. Inheritance creates no link. */
export async function withWorkspaceLinks<T>(owner: SessionLock | undefined,
  sessions: Pick<SessionDirectoryStore, "read"> | undefined, projects: Pick<ProjectManager, "list"> | undefined,
  inputs: readonly Link[], work: () => Promise<Result<T>>): Promise<Result<T>> {
  if (!inputs.length) return work()
  if (!owner) return failure("关联工作区需要共享锁")
  const claims = new Map(inputs.map(m => [m.workspaceId, !!m.builtIn]))
  const ids = [...claims.keys()].sort()
  async function locked(i: number): Promise<Result<T>> {
    if (i < ids.length) return owner!.run(JSON.stringify(["smith:workspace-link", ids[i]]), () => locked(i + 1))
    const rows = await sessions?.read()
    if (rows && !rows.ok) return rows
    const catalog = await projects?.list(true)
    if (catalog && !catalog.ok) return catalog
    for (const row of [...(rows?.data ?? []), ...(catalog?.data ?? [])]) {
      for (const m of row.workspaces) {
        if (claims.has(m.workspaceId) && (m.builtIn || claims.get(m.workspaceId)))
          return failure("自带工作区不能共享，请先转为独立工作区", 409)
      }
    }
    return work()
  }
  return locked(0)
}
