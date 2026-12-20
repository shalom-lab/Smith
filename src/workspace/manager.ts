import { describe, failure, success } from "../kernel/result.js"
import type { Result } from "../interfaces/result.js"
import type { WorkspaceManager as Manager, WorkspaceRecord, WorkspaceStore } from "../interfaces/workspace.js"

/** 管理工作区记录，宿主根据记录中的 binding 访问目录。 */
export class WorkspaceManager<Binding> implements Manager<Binding> {
  constructor(private readonly store: WorkspaceStore<Binding>) {}

  add(record: WorkspaceRecord<Binding>): Promise<Result<void>> {
    if (!record.id?.trim() || !record.name?.trim()) return Promise.resolve(failure("工作区需要 ID 和名称", 400))
    return this.store.add({ ...record, name: record.name.trim() })
  }

  update(workspaceId: string, { name }: { name: string }): Promise<Result<void>> {
    if (!name?.trim()) return Promise.resolve(failure("工作区名称不能为空", 400))
    return this.store.update(workspaceId, { name: name.trim() })
  }

  /** Only pass freshly allocated resources. The store must guard deletion of referenced workspaces. */
  async createLinked<W extends { id: string }, T>(create: () => Promise<Result<W>>,
    link: (workspace: W) => Promise<Result<T>>): Promise<Result<T>> {
    const created = await create().catch(error => failure(describe(error)))
    if (!created.ok) return created
    const workspaceId = created.data.id
    const linked = await Promise.resolve().then(() => link(created.data)).catch(error => failure(describe(error)))
    if (linked.ok) return linked
    const cleanup = await this.delete(workspaceId).catch(error => failure(describe(error)))
    return cleanup.ok ? linked : failure(linked.msg + "。待清理工作区 " + workspaceId + "：" + cleanup.msg, linked.code)
  }

  delete(workspaceId: string) { return this.store.delete(workspaceId) }

  get(workspaceId: string) { return this.store.get(workspaceId) }
  async list() {
    const records = await this.store.list()
    return records.ok ? success(records.data.map(({ id, name }) => ({ id, name }))) : records
  }
}
