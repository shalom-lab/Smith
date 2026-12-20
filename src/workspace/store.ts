import { z } from "zod"
import { Catalog } from "../kernel/storage/catalog.js"
import { failure, success } from "../kernel/result.js"
import type { SessionLock } from "../interfaces/persistence.js"
import type { IStorage, JsonValue } from "../interfaces/storage.js"
import type { WorkspaceRecord, WorkspaceStore } from "../interfaces/workspace.js"

/** 使用 JSON 定位信息的工作区登记表。原生目录句柄可由宿主实现同一接口。 */
export class StoredWorkspaces implements WorkspaceStore<JsonValue> {
  private readonly catalog: Catalog<WorkspaceRecord<JsonValue>[]>

  constructor(storage: IStorage, owner?: SessionLock) {
    const record = z.object({ id: z.string().min(1), name: z.string().min(1), binding: z.json() })
    this.catalog = new Catalog<WorkspaceRecord<JsonValue>[]>(storage, "smith:workspaces", z.array(record), () => [], owner)
  }

  list() { return this.catalog.read() }

  async get(workspaceId: string) {
    const rows = await this.list()
    return rows.ok ? success(rows.data.find(row => row.id === workspaceId) ?? null) : rows
  }

  add(record: WorkspaceRecord<JsonValue>) {
    return this.catalog.edit(rows => {
      if (rows.some(row => row.id === record.id)) return failure("工作区 ID 已登记", 409)
      rows.push(record)
      return success(undefined)
    })
  }

  update(workspaceId: string, { name }: { name: string }) {
    return this.catalog.edit(rows => {
      const record = rows.find(row => row.id === workspaceId)
      if (!record) return failure("工作区尚未登记", 404)
      record.name = name
      return success(undefined)
    })
  }

  delete(workspaceId: string) {
    return this.catalog.edit(rows => {
      const index = rows.findIndex(row => row.id === workspaceId)
      if (index === -1) return failure("工作区尚未登记", 404)
      rows.splice(index, 1)
      return success(undefined)
    })
  }
}
