import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import process from "node:process"
import test from "node:test"
import { fileURLToPath } from "node:url"

const cli = fileURLToPath(new URL("../examples/smith.js", import.meta.url))

/** A preload in the child captures the actual adapter's outgoing messages without opening a socket. */
function installModelStub() {
  let requests = 0
  globalThis.fetch = async (_url, init) => {
    console.log("REQUEST " + JSON.stringify(JSON.parse(String(init?.body)).messages))
    const delta = { content: "reply-" + ++requests }
    const chunk = { choices: [{ index: 0, delta, finish_reason: "stop" }] }
    return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", {
      headers: { "Content-Type": "text/event-stream" }
    })
  }
}

function runChat(args: string[], input: string, endInput: boolean, mockProvider = false): Promise<string> {
  // Run the built entry point directly, without loading the host's .env or API credentials.
  const env = {
    SystemRoot: process.env.SystemRoot,
    SMITH_MODEL_MODE: mockProvider ? "openai-compatible" : "offline",
    SMITH_BASE_URL: "https://smith.invalid", SMITH_MODEL_NAME: "fixture"
  }
  const preload = mockProvider ? ["--import", "data:text/javascript," + encodeURIComponent("(" + installModelStub.toString() + ")()")] : []
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [...preload, cli, ...args], { env, encoding: "utf8", windowsHide: true, timeout: 10000 },
      (error, stdout) => error ? reject(error) : resolve(stdout))
    if (endInput) child.stdin!.end(input)
    else child.stdin!.write(input)
  })
}

test("an initial CLI argument and later input share one model history until /exit", async () => {
  // Keep stdin open so reaching /exit, independently of EOF, must terminate the child.
  const output = await runChat(["hello"], "\n   \nfollow up\n/exit\nignored\n", false, true)
  const lines = output.split(/\r?\n/)
  assert.deepEqual(lines.filter(line => line.startsWith("reply-")), ["reply-1", "reply-2"])
  const requests: { role: string; content: string }[][] = lines.filter(line => line.startsWith("REQUEST "))
    .map(line => JSON.parse(line.slice("REQUEST ".length)))
  assert.equal(requests.length, 2)
  const turns = requests.map(messages => messages.filter(row => row.role !== "system"))
  assert.deepEqual(turns[0], [{ role: "user", content: "hello" }])
  assert.deepEqual(turns[1], [
    { role: "user", content: "hello" }, { role: "assistant", content: "reply-1" }, { role: "user", content: "follow up" }
  ])
})

test("stdin supplies the first turn, tool answers, approval, and another turn before EOF", async () => {
  const output = await runChat([], "\nSmith\n1\ny\nHi\n1\ny\n", true)
  assert.match(output, /字符数（Unicode 码点）：5。 已写入本次运行的笔记本，第 1 条/)
  assert.match(output, /字符数（Unicode 码点）：2。 已写入本次运行的笔记本，第 2 条/)
})

test("a pending question or approval can end the chat normally", async () => {
  const duringQuestion = await runChat(["Smith"], "/exit\n", false)
  assert.match(duringQuestion, /想统计哪一项/)
  const duringApproval = await runChat(["Smith"], "1\n", true)
  assert.match(duringApproval, /将以下内容存入本次运行的笔记本/)
  assert.doesNotMatch(duringApproval, /已写入本次运行的笔记本/)
})
