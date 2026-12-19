import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import process from "node:process"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SlashCommandRegistry, type SlashCommand } from "../examples/cli-slash.js"
import { success } from "../src/core/result.js"

const cli = fileURLToPath(new URL("../examples/smith.js", import.meta.url))

test("slash commands dispatch locally, keep literal input and report registration and handler errors", async () => {
  const registry = new SlashCommandRegistry()
  const command = { name: "echo", description: "显示", run: (text: string) => success({ kind: "display" as const, text }) }
  assert.equal(registry.register(command).ok, true)
  assert.equal(registry.register(command).ok, false)
  assert.equal(registry.register({ ...command, name: "invalid name" }).ok, false)
  assert.deepEqual((await registry.dispatch("  /echo a\n  b  ")).data, { kind: "display", text: "a\n  b" })
  assert.deepEqual((await registry.dispatch("  //echo ")).data, { kind: "send", text: "  /echo " })
  assert.deepEqual((await registry.dispatch("  plain ")).data, { kind: "send", text: "  plain " })
  assert.equal((await registry.dispatch("/typo")).ok, false)
  assert.equal((await registry.dispatch(null as unknown as string)).ok, false)
  registry.register({ ...command, name: "broken", run: () => { throw new Error("handler failed") } })
  assert.equal((await registry.dispatch("/broken")).msg, "handler failed")
  registry.register({ ...command, name: "invalid", run: () => null } as unknown as SlashCommand)
  assert.equal((await registry.dispatch("/invalid")).ok, false)
  class HostCommand {
    name = "hello"
    description = "显示问候"
    #greeting = "你好"
    run() { return success({ kind: "display" as const, text: this.#greeting }) }
  }
  assert.ok(registry.register(new HostCommand()).ok)
  assert.deepEqual((await registry.dispatch("/hello")).data, { kind: "display", text: "你好" })
})

/** A preload in the child captures the actual adapter's outgoing messages without opening a socket. */
function installModelStub() {
  let requests = 0
  globalThis.fetch = async (_url, init) => {
    const messages = JSON.parse(String(init?.body)).messages
    console.log("REQUEST " + JSON.stringify(messages))
    const ask = messages.at(-1)?.content === "ask for a command"
    const delta = ask ? { tool_calls: [{ index: 0, id: "q", type: "function", function: {
      name: "ask_user", arguments: JSON.stringify({ questions: [{ id: "cmd", kind: "text", prompt: "输入一条命令" }] })
    } }] } : { content: "reply-" + ++requests }
    const chunk = { choices: [{ index: 0, delta, finish_reason: ask ? "tool_calls" : "stop" }] }
    return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", {
      headers: { "Content-Type": "text/event-stream" }
    })
  }
}

function runChat(args: string[], input: string, endInput: boolean, mockProvider: boolean | (() => void) = false,
  presets = ":memory:", modelEnv: Record<string, string> = {}): Promise<string> {
  // Run the built entry point directly, without loading the host's .env or API credentials.
  const env = {
    SystemRoot: process.env.SystemRoot,
    SMITH_MODEL_MODE: mockProvider ? "openai-compatible" : "offline",
    SMITH_BASE_URL: "https://smith.invalid", SMITH_MODEL_NAME: "fixture", SMITH_PRESETS_DB: presets, ...modelEnv
  }
  const stub = typeof mockProvider === "function" ? mockProvider : installModelStub
  const preload = mockProvider ? ["--import", "data:text/javascript," + encodeURIComponent("(" + stub.toString() + ")()")] : []
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [...preload, cli, ...args], { env, encoding: "utf8", windowsHide: true, timeout: 30000 },
      (error, stdout) => error ? reject(error) : resolve(stdout))
    if (endInput) child.stdin!.end(input)
    else child.stdin!.write(input)
  })
}

test("CLI uses Responses on the official API root and honors an explicit protocol on a proxy", async () => {
  function stubResponses() {
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body))
      console.log("ENDPOINT " + String(url))
      return Response.json({ status: "completed", output: [{ type: "message", role: "assistant", content: [
        { type: "output_text", text: "echo " + body.input.at(-1).content }
      ] }] })
    }
  }
  const fixtures: Record<string, string>[] = [
    { SMITH_BASE_URL: "https://api.openai.com/v1", SMITH_API_KEY: "fixture" },
    { SMITH_BASE_URL: "https://smith.invalid/v1", SMITH_API_PROTOCOL: "responses" }
  ]
  for (const env of fixtures) {
    const out = await runChat(["hello"], "/exit\n", true, stubResponses, ":memory:", env)
    assert.ok(out.includes("ENDPOINT " + env.SMITH_BASE_URL + "/responses"))
    assert.match(out, /echo hello/)
  }
})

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

test("CLI discovers notebook tools, approves an append, reads the same note and prints progress", async () => {
  function installNotebookModel() {
    let turn = 0
    globalThis.fetch = async (_url, init) => {
      const { messages, tools } = JSON.parse(String(init?.body))
      const last = messages.at(-1)
      const result = last.role === "tool" ? JSON.parse(last.content) : undefined
      const visible = tools.map((spec: { function: { name: string } }) => spec.function.name)
      console.log("NOTEBOOK " + JSON.stringify({ visible, result }))
      const call = (name: string, args: object) => ({ name, arguments: JSON.stringify(args) })
      const calls = [
        [call("search_tools", { limit: 32 })],
        ["list_notes", "read_note", "report_status"].map(name => call("expand_tool", { name })),
        [call("append_note", { note: "批准保存的正文" })],
        [call("list_notes", {})],
        [call("read_note", { id: result?.data?.items?.[0]?.id })],
        [call("report_status", { text: "笔记核对完毕" })]
      ][turn++]
      const delta = calls ? { tool_calls: calls.map((fn, index) => ({
        index, id: "call-" + turn + "-" + index, type: "function", function: fn
      })) } : { content: "验收完成" }
      const frame = { choices: [{ index: 0, delta, finish_reason: calls ? "tool_calls" : "stop" }] }
      return new Response("data: " + JSON.stringify(frame) + "\n\ndata: [DONE]\n\n", {
        headers: { "Content-Type": "text/event-stream" }
      })
    }
  }
  const output = await runChat([], "/tools\n核对笔记\ny\n/exit\n", true, installNotebookModel)
  const lines = output.split(/\r?\n/)
  const steps = lines.filter(line => line.startsWith("NOTEBOOK ")).map(line => JSON.parse(line.slice(9)))
  assert.equal(steps.length, 7)
  const [first, searched, expanded, appended, listed, read, reported] = steps
  for (const name of ["list_notes", "read_note", "report_status"]) {
    assert.ok(lines.some(line => line.startsWith(name + " [builtin]")))
    assert.ok(!first.visible.includes(name) && !searched.visible.includes(name))
    assert.ok(searched.result.data.items.some((item: { name: string }) => item.name === name))
    assert.ok(expanded.visible.includes(name))
  }
  assert.ok(lines.includes("将以下内容存入本次运行的笔记本：批准保存的正文"))
  assert.match(appended.result.data, /第 1 条/)
  const [note] = listed.result.data.items
  assert.equal(listed.result.data.items.length, 1)
  assert.deepEqual(read.result.data, { ...note, body: "批准保存的正文" })
  assert.ok(reported.result.ok)
  assert.ok(lines.includes("笔记核对完毕") && lines.includes("验收完成"))
})

test("a pending question or approval can end the chat normally", async () => {
  const duringQuestion = await runChat(["Smith"], "/exit\n", false)
  assert.match(duringQuestion, /想统计哪一项/)
  const duringApproval = await runChat(["Smith"], "1\n", true)
  assert.match(duringApproval, /将以下内容存入本次运行的笔记本/)
  assert.doesNotMatch(duringApproval, /已写入本次运行的笔记本/)
})

test("CLI workspace files require an explicit root, can be discovered, and edit the disk only upon approval", async () => {
  function workspaceModel() {
    let turn = 0
    globalThis.fetch = async (_url, init) => {
      const { messages, tools } = JSON.parse(String(init?.body))
      const last = messages.at(-1)
      const result = last.role === "tool" ? JSON.parse(last.content) : null
      const visible = tools.map((spec: { function: { name: string } }) => spec.function.name)
      console.log("WORKSPACE " + JSON.stringify({ visible, result }))
      const call = (name: string, args: object) => ({ name, arguments: JSON.stringify(args) })
      const calls = [
        [call("search_tools", { query: "_file", limit: 8 })],
        ["read_file", "write_file", "edit_file"].map(name => call("expand_tool", { name })),
        [call("read_file", { path: "README.md" })],
        [call("write_file", { path: "README.md", text: "updated by Smith", expectedRevision: result?.data?.revision })]
      ][turn++]
      const delta = calls ? { tool_calls: calls.map((fn, index) => ({
        index, id: "workspace-" + turn + "-" + index, type: "function", function: fn
      })) } : { content: "finished" }
      return new Response("data: " + JSON.stringify({ choices: [{ index: 0, delta,
        finish_reason: calls ? "tool_calls" : "stop" }] }) + "\n\ndata: [DONE]\n\n", {
        headers: { "Content-Type": "text/event-stream" }
      })
    }
  }
  const unbound = await runChat([], "/tools\n/exit\n", true)
  assert.doesNotMatch(unbound, /^(read_file|write_file|edit_file) \[/m)
  const folder = await mkdtemp(join(tmpdir(), "smith-cli-workspace-"))
  const file = join(folder, "README.md")
  try {
    await writeFile(file, "original text")
    for (const decision of ["n", "y"]) {
      const output = await runChat(["--workspace", folder], "/tools\nedit README\n" + decision + "\n/exit\n", true, workspaceModel)
      const lines = output.split(/\r?\n/)
      const steps = lines.filter(line => line.startsWith("WORKSPACE ")).map(line => JSON.parse(line.slice(10)))
      assert.equal(steps.length, 5, output)
      const [first, search, expanded, read, write] = steps
      for (const name of ["read_file", "write_file", "edit_file"]) {
        assert.ok(lines.some(line => line.startsWith(name + " [builtin]")), name)
        assert.ok(!first.visible.includes(name) && expanded.visible.includes(name))
        assert.ok(search.result.data.items.some((item: { name: string }) => item.name === name))
      }
      assert.equal(read.result.data.text, "original text")
      assert.ok(read.result.data.revision)
      assert.match(output, /替换工作区文件 "README.md"/)
      assert.ok(lines.includes('新文 "updated by Smith"'))
      assert.equal(write.result.ok, decision === "y", write.result.msg)
      if (write.result.ok) assert.notEqual(write.result.data.revision, read.result.data.revision)
      else assert.match(write.result.msg, /拒绝/)
      assert.equal(await readFile(file, "utf8"), decision === "y" ? "updated by Smith" : "original text")
    }
  } finally { await rm(folder, { recursive: true, force: true }) }
})

test("a literal exit command can be submitted as the answer to a model question", async () => {
  const output = await runChat(["ask for a command"], "//exit\n/exit\n", true, true)
  const last = output.split(/\r?\n/).filter(line => line.startsWith("REQUEST ")).at(-1)!
  const answer = JSON.parse(last.slice(8)).at(-1)
  assert.equal(answer.role, "tool")
  assert.deepEqual(JSON.parse(answer.content).data, [{ questionId: "cmd", text: "/exit" }])
})

test("a failed slash command exits with an error for scripted input", async () => {
  await assert.rejects(runChat(["/prompt use missing-template"], "", true),
    (error: NodeJS.ErrnoException) => Number(error.code) === 1 && error.message.includes("预设不存在"))
})

test("a preset with spaces can be edited, renamed and sent under its original default selection", async () => {
  const output = await runChat([], ['/prompt save "Review code" first', '/prompt default "Review code"',
    '/prompt edit "Review code" updated', '/prompt rename "Review code" "Code review"', '/prompt use',
    '/prompt use "Code review" with extra', '/prompt delete "Code review"', "/prompt list", "/exit"].join("\n"),
    true, true)
  const messages = output.split(/\r?\n/).filter(line => line.startsWith("REQUEST "))
    .map(line => JSON.parse(line.slice(8)).at(-1))
  assert.deepEqual(messages, [{ role: "user", content: "updated" }, { role: "user", content: "updated\nwith extra" }])
  assert.match(output, /还没有预设/)
})

test("saved slash presets survive restart, preserve the current system snapshot and expand once as user input", async () => {
  const folder = await mkdtemp(join(tmpdir(), "smith-cli-"))
  const file = join(folder, "presets.sqlite")
  try {
    const created = await runChat([], ["/preset save reviewer Review carefully.", "/preset default reviewer",
      "/prompt save review /exit", "/prompt default review", "/help", "/tools", "hello",
      "/preset apply reviewer", "/prompt use review details", "/exit", ""].join("\n"), true, true, file)
    const messages = (output: string) => output.split(/\r?\n/).filter(line => line.startsWith("REQUEST "))
      .map(line => JSON.parse(line.slice(8)) as { role: string; content: string }[])
    const first = messages(created)
    assert.match(created, /text_stats \[local\]/)
    assert.match(created, /ask_user \[builtin\]/)
    assert.doesNotMatch(created, /spawn_agent \[builtin\]/)
    assert.equal(first.length, 2)
    assert.notEqual(first[0][0].content, "Review carefully.")
    assert.equal(first[1][0].content, "Review carefully.")
    assert.deepEqual(first[1].at(-1), { role: "user", content: "/exit\ndetails" })
    const second = messages(await runChat([], "/prompt use\n//literal\n/prompt edit review revised\n/prompt use review\n/prompt delete review\n/exit\n", true, true, file))
    assert.equal(second[0][0].content, "Review carefully.")
    assert.deepEqual(second.map(turn => turn.at(-1)?.content), ["/exit", "/literal", "revised"])
  } finally { await rm(folder, { recursive: true, force: true }) }
})

test("concurrent CLI processes keep every preset and exactly one default", async () => {
  const folder = await mkdtemp(join(tmpdir(), "smith-cli-concurrent-"))
  const file = join(folder, "presets.sqlite")
  const names = ["alpha", "bravo", "charlie", "delta"]
  try {
    await Promise.all(names.map(name => runChat([], [
      "/prompt save " + name + " saved-" + name, "/prompt default " + name, "/exit"
    ].join("\n"), true, false, file)))
    const listing = await runChat([], "/prompt list\n/prompt use\n/exit\n", true, true, file)
    const rows = [...listing.matchAll(/^(★ |  )(\w+)  [a-f\d-]+$/gm)]
    assert.deepEqual(rows.map(row => row[2]).sort(), names)
    const defaults = rows.filter(row => row[1] === "★ ")
    assert.equal(defaults.length, 1)
    const request = listing.split(/\r?\n/).find(line => line.startsWith("REQUEST "))!
    assert.equal(JSON.parse(request.slice(8)).at(-1).content, "saved-" + defaults[0][2])
  } finally { await rm(folder, { recursive: true, force: true }) }
})
