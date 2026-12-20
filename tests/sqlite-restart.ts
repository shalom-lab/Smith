import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { MemoryOwnership, SQLiteStorage, Smith, StoredSessions, success, type AgentRuntime, type ModelBinding } from "../src/index.js"

const crashExit = 73

async function runPhase(mode: string, file: string) {
  const db = new DatabaseSync(file)
  try {
    const opened = SQLiteStorage.open(db)
    assert.ok(opened.ok, opened.msg)
    const sessions = new StoredSessions(opened.data, undefined, new MemoryOwnership())
    let runtime: AgentRuntime
    const binding: ModelBinding = {
      model: { providerId: "test", modelId: "fixture" }, capabilities: { tools: true, vision: false },
      budget: { window: 16000, reserve: 256, monotonic: true, count: r => JSON.stringify(r).length },
      adapter: { async generate(request) {
        if (mode.startsWith("crash-")) {
          const snapshot = await sessions.load("s")
          assert.ok(snapshot.ok && snapshot.data?.active && !snapshot.data.pending && !snapshot.data.approval)
          if (mode === "crash-queue") assert.ok((await runtime.inputQueue.add("queued after interruption")).ok)
          // Exit from inside the adapter; no reply, finally block, or runtime stop can commit.
          process.exit(crashExit)
        }
        if (mode === "send" || mode === "drain") {
          const latest = request.messages.at(-1)
          assert.ok(latest?.role === "user")
          return success({ role: "assistant", content: latest.content })
        }
        return mode === "write" ? success({ role: "assistant", content: "", calls: [{
          name: "ask_user", id: "question", args: { questions: [{ kind: "text", id: "q", prompt: "Answer?" }] }
        }] }) : success({ role: "assistant", content: "finished" })
      } }
    }
    runtime = new Smith({ sessions, currentModel: () => binding }).open({ sessionId: "s", systemPrompt: "test" })
    if (mode === "write") {
      const earlier = Array.from({ length: 160 }, (_, index) => ({ role: "user" as const, content: "message " + index }))
      assert.ok((await sessions.save("s", { prompt: "test", history: earlier, expanded: [],
        remaining: [], pending: null, active: false, rounds: 0 })).ok)
      const first = await runtime.run("ask")
      assert.ok(first.ok && first.data.status === "waiting_user_reply")
    } else if (mode === "resume") {
      const snapshot = await sessions.load("s")
      assert.ok(snapshot.ok && snapshot.data?.pending)
      assert.deepEqual(snapshot.data.history[0], { role: "user", content: "message 0" })
      assert.ok((await sessions.loadRecent("s")).data?.historyOffset)
      const reply = await runtime.resume(snapshot.data.pending.callId, [{ questionId: "q", text: "yes" }])
      assert.ok(reply.ok && reply.data.status === "done")
      const final = await sessions.load("s")
      assert.ok(final.ok && final.data?.taskId === snapshot.data.taskId && final.data?.active === false)
    } else if (mode.startsWith("crash-")) {
      await runtime.run("interrupted request")
      assert.fail("the interrupted adapter unexpectedly returned")
    } else if (mode === "resume-task") {
      const before = (await sessions.load("s")).data
      assert.ok(before?.active && before.taskId)
      const recovered = await runtime.resumeTask(before.taskId)
      assert.deepEqual(recovered.data, { status: "done", text: "finished" })
      const final = (await sessions.load("s")).data
      assert.ok(final && !final.active)
      assert.equal(final.taskId, before.taskId)
      assert.deepEqual(final.origin, before.origin)
      assert.deepEqual(final.history, [...before.history, { role: "assistant", content: "finished" }])
    } else {
      const prior = (await sessions.load("s")).data
      assert.ok(prior?.active && prior.taskId && !prior.pending && !prior.approval)
      const text = mode === "send" ? "new input after restart" : "queued after interruption"
      if (mode === "send") {
        const reply = await runtime.send(text)
        assert.deepEqual(reply.data, { status: "done", text })
      } else {
        assert.ok((await runtime.inputQueue.drain()).ok)
      }
      const final = (await sessions.load("s")).data
      assert.ok(final && !final.active && final.taskId !== prior.taskId)
      assert.deepEqual(final.history, [
        { role: "user", content: "interrupted request" }, { role: "user", content: text },
        { role: "assistant", content: text }
      ])
      assert.deepEqual((await sessions.inputQueue.read("s")).data, [])
    }
  } finally { db.close() }
}

const [mode, file] = process.argv.slice(2)
if (mode && file) {
  await runPhase(mode, file)
} else {
  const parent = resolve(tmpdir())
  const dir = mkdtempSync(join(parent, "smith-sqlite-"))
  try {
    for (const [first, second] of [["write", "resume"], ["crash-task", "resume-task"], ["crash-send", "send"], ["crash-queue", "drain"]]) {
      for (const phase of [first, second]) {
        const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), phase, join(dir, first + ".sqlite")],
          { windowsHide: true, encoding: "utf8", timeout: 30000 })
        if (child.error) throw child.error
        assert.equal(child.status, phase.startsWith("crash-") ? crashExit : 0, phase + ": " + child.stderr)
      }
    }
  } finally {
    if (dirname(resolve(dir)) === parent) rmSync(dir, { recursive: true, force: true })
  }
}
