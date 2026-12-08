import { z } from "zod"
import { spawnSchema } from "../../interfaces/orchestration.js"

export {
  spawnSchema, type SpawnRequest, type CallerPermissions, type AgentReport, type Delegation
} from "../../interfaces/orchestration.js"

export const spawnToolSchema = spawnSchema.partial().extend({
  tasks: z.array(spawnSchema).min(1).max(32).optional()
}).strict()
