import { z } from "zod"
import { Catalog } from "../kernel/storage/catalog.js"
import type { IStorage } from "../interfaces/storage.js"
import { storedProjectSchema, type ProjectStore, type StoredProject } from "../interfaces/project.js"
import { storageOwner } from "../kernel/storage/coordination.js"

// Older catalogs already required the default to be first. Preserve all binding IDs and grant versions.
const projectRecord = z.preprocess(value => {
  if (!value || typeof value !== "object" || "workspaces" in value || !("roots" in value) || !("primaryRootId" in value)) return value
  const { roots, primaryRootId, ...project } = value
  if (!Array.isArray(roots) || typeof primaryRootId !== "string" || roots[0]?.id !== primaryRootId) return value
  return { ...project, workspaces: roots }
}, storedProjectSchema)
const projectsSchema = z.array(projectRecord).refine(items => new Set(items.map(p => p.id)).size === items.length)

/** 在一次存储提交中保存项目信息、工作区绑定和授权版本。 */
export class StoredProjects extends Catalog<StoredProject[]> implements ProjectStore {
  constructor(storage: IStorage, readonly ownership = storageOwner(storage)) {
    super(storage, "smith:projects", projectsSchema, () => [], ownership)
  }
}
