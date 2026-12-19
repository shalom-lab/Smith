import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { PromptManager } from "../src/host/config/prompts.js"
import { type EventBus } from "../src/kernel/events.js"
import { type Result } from "../src/kernel/result.js"
import { MemoryLock } from "../src/kernel/session/lock.js"
import type { SessionLock } from "../src/interfaces/persistence.js"
import { SQLiteStorage } from "../src/adapters/sqlite.js"

/** Presets persist across CLI runs. BEGIN IMMEDIATE serializes catalog edits across processes. */
export function openCliPresets(events: EventBus, file = process.env.SMITH_PRESETS_DB ?? join(homedir(), ".smith", "presets.sqlite")) {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const database = new DatabaseSync(file)
  try {
    database.exec("PRAGMA busy_timeout = 5000")
    const opened = SQLiteStorage.open(database)
    if (!opened.ok) throw new Error(opened.msg)
    const serial = new MemoryLock()
    const inTransaction = <T>(work: () => Promise<Result<T>>) => async () => {
      database.exec("BEGIN IMMEDIATE")
      try {
        const result = await work()
        database.exec(result.ok ? "COMMIT" : "ROLLBACK")
        return result
      } catch (error) {
        database.exec("ROLLBACK")
        throw error
      }
    }
    const owner: SessionLock = {
      run: (_catalog, work) => serial.run("presets", inTransaction(work)),
      tryRun: (_catalog, work) => serial.tryRun("presets", inTransaction(work)),
      isHeld: () => serial.isHeld("presets")
    }
    return {
      system: new PromptManager(opened.data, owner, events),
      user: new PromptManager(opened.data, owner, events, "user"),
      close: () => database.close()
    }
  } catch (error) {
    database.close()
    throw error
  }
}
