import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { INVALID_COMMAND, MemoryLock, SQLiteStorage, Smith, StoredSessions, success, type ModelBinding } from "../src/index.js"

const crashExit = 73

async function runPhase(mode: string, file: string) {
  const db = new DatabaseSync(file)
  try {
    const opened = SQLiteStorage.open(db)
    assert.ok(opened.ok, opened.msg)
    const sessions = new StoredSessions(opened.data, undefined, new MemoryLock())
    const read = async () => {
      const record = await sessions.read("s")
      assert.ok(record.ok && record.data, "会话快照缺失")
      return record.data
    }
    const transcript = async () => (await read()).snapshot.conversation.messages
      .map(message => [message.role, message.role === "tool" ? message.callId : message.content])
    const binding: ModelBinding = {
      model: { providerId: "test", modelId: "fixture" }, capabilities: { tools: true, vision: false },
      budget: { window: 16000, reserve: 256, monotonic: true, count: r => JSON.stringify(r).length },
      adapter: { async generate(request) {
        if (mode.startsWith("crash-")) {
          const task = (await read()).snapshot.task
          assert.ok(task && task.suspension === null)
          if (mode === "crash-queue") assert.ok((await sessions.commit("s", { enqueue: [
            { id: "late", text: "queued after interruption", taskId: task.taskId, createdAt: Date.now() }] })).ok)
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
    const runtime = new Smith({ sessions, currentModel: () => binding }).open({ sessionId: "s", systemPrompt: "test" })
    if (mode === "write") {
      const earlier = Array.from({ length: 160 }, (_, index) => ({ id: "m" + index, role: "user" as const, content: "message " + index }))
      assert.ok((await sessions.replace("s", { conversation: { prompt: "test", messages: earlier, offset: 0 },
        task: null, unverified: [], approvalRules: [] })).ok)
      const first = await runtime.send("ask")
      assert.ok(first.ok && first.data.status === "suspended" && first.data.suspension.reason === "question")
    } else if (mode === "resume") {
      const before = await read()
      const suspension = before.snapshot.task?.suspension
      assert.ok(suspension?.reason === "question")
      assert.ok(before.snapshot.conversation.offset > 0, "长历史应只把尾部载入快照")
      const page = await sessions.readHistory("s", 1, 1)
      assert.ok(page.ok && page.data.messages[0]?.role === "user" && page.data.messages[0].content === "message 0")
      const reply = await runtime.command({ kind: "answer", callId: suspension.callId, answers: [{ questionId: "q", text: "yes" }] })
      assert.ok(reply.ok && reply.data.status === "done")
      assert.equal((await read()).snapshot.task, null)
    } else if (mode.startsWith("crash-")) {
      await runtime.send("interrupted request")
      assert.fail("the interrupted adapter unexpectedly returned")
    } else if (mode === "resume-task") {
      assert.equal((await runtime.state()).data?.status, "stalled")
      const before = await transcript()
      const origin = (await read()).snapshot.task?.origin
      const recovered = await runtime.command({ kind: "resume" })
      assert.deepEqual(recovered.data, { status: "done", text: "finished" })
      assert.equal((await read()).snapshot.task, null)
      assert.ok(origin)
      assert.deepEqual(await transcript(), [...before, ["assistant", "finished"]])
    } else if (mode === "send") {
      const text = "new input after restart"
      assert.equal((await runtime.send(text)).code, INVALID_COMMAND, "失联的任务不能被新消息悄悄接手")
      assert.equal((await runtime.command({ kind: "stop" })).data?.status, "stopped")
      assert.deepEqual((await runtime.send(text)).data, { status: "done", text })
      assert.deepEqual(await transcript(), [["user", "interrupted request"], ["user", text], ["assistant", text]])
      assert.deepEqual((await read()).queue, [])
    } else {
      assert.equal((await runtime.state()).data?.status, "stalled")
      const text = "queued after interruption"
      assert.deepEqual((await runtime.command({ kind: "resume" })).data, { status: "done", text })
      assert.deepEqual(await transcript(), [["user", "interrupted request"], ["user", text], ["assistant", text]])
      assert.deepEqual((await read()).queue, [])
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
