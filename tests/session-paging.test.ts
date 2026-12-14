import test from "node:test"
import assert from "node:assert/strict"
import { MemorySessions, sessionPaging, success, type Session, type SessionStore } from "../src/core.js"
import { readRecent, saveSession } from "../src/runtime/session-io.js"

const idle: Session = { prompt: "", history: [], expanded: [], remaining: [], pending: null, active: false, rounds: 0 }

test("runtime accepts complete paging or full snapshots and diagnoses every partial combination before IO", async () => {
  const store = new MemorySessions()
  const keys = ["loadRecent", "saveRecent", "prependHistory", "archivedCallIds"] as const
  assert.equal(sessionPaging(store).data, store)
  let reads = 0, writes = 0
  const full = {
    async load() { reads++; return success(idle) },
    async save() { writes++; return success(undefined) }
  }
  for (let mask = 1; mask < 15; mask++) {
    const sessions: SessionStore = { ...full }
    keys.forEach((key, i) => { if (mask & (1 << i)) Object.assign(sessions, { [key]: store[key].bind(store) }) })
    const options = { sessions, sessionId: "s" }
    for (const result of [await readRecent(options), await saveSession(options, idle)]) {
      assert.equal(result.code, 400)
      for (const key of keys) assert.equal(result.msg.includes(key), !sessions[key])
    }
  }
  assert.deepEqual([reads, writes], [0, 0])
  const options = { sessions: full, sessionId: "s" }
  assert.equal((await readRecent(options)).data, idle)
  assert.ok((await saveSession(options, idle)).ok)
  assert.equal((await saveSession(options, { ...idle, historyOffset: 10 })).code, 409)
  assert.deepEqual([reads, writes], [1, 1])
})
