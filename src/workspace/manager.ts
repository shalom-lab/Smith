import { failure, success } from "../kernel/result.js"
import type { Result } from "../interfaces/result.js"
import type { WorkspaceManager as Manager, WorkspaceRecord, WorkspaceStore } from "../interfaces/workspace.js"

/** 管理工作区记录，宿主根据记录中的 binding 访问目录。 */
export class WorkspaceManager<Binding> implements Manager<Binding> {
  constructor(private readonly store: WorkspaceStore<Binding>) {}

  add(record: WorkspaceRecord<Binding>): Promise<Result<void>> {
    if (!record.id?.trim() || !record.name?.trim()) return Promise.resolve(failure("工作区需要 ID 和名称", 400))
    return this.store.add({ ...record, name: record.name.trim() })
  }

  update(id: string, { name }: { name: string }): Promise<Result<void>> {
    if (!name?.trim()) return Promise.resolve(failure("工作区名称不能为空", 400))
    return this.store.update(id, { name: name.trim() })
  }

  delete(id: string) { return this.store.delete(id) }

  get(id: string) { return this.store.get(id) }
  async list() {
    const records = await this.store.list()
    return records.ok ? success(records.data.map(({ id, name }) => ({ id, name }))) : records
  }
}
