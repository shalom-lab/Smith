import assert from "node:assert/strict"
import fs from "node:fs"
import { chmod, link, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import test, { type TestContext } from "node:test"
import { NodeWorkspaceFiles } from "../src/adapters/node/workspace.js"
import { MAX_WORKSPACE_BYTES } from "../src/workspace/files.js"

const signal = new AbortController().signal
async function fixture(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), "smith-workspace-test-"))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const root = join(folder, "project")
  await mkdir(root)
  return { root, folder, files: new NodeWorkspaceFiles(root) }
}

test("list only direct children of the bound project, filtering private paths", async t => {
  const { root, files } = await fixture(t)
  await mkdir(join(root, "docs"))
  await writeFile(join(root, "docs", "draft.md"), "draft")
  await writeFile(join(root, ".env"), "fixture")
  assert.deepEqual((await files.listDirectory("", signal)).data, [{ path: "docs", kind: "directory" }])
  assert.deepEqual((await files.listDirectory("docs", signal)).data, [{ path: "docs/draft.md", kind: "file" }])
  assert.equal((await files.listDirectory("../", signal)).ok, false)
})

test("native workspace creates and updates actual text; revisions and unicode survive reopening", async t => {
  const { root, files } = await fixture(t)
  await mkdir(join(root, "docs"))
  const path = "docs/guide.md"
  const text = "\uFEFF初版 👋\r\n"
  const created = await files.writeText(path, text, null, signal)
  assert.ok(created.ok, created.msg)
  assert.equal(await readFile(join(root, path), "utf8"), text)
  const other = new NodeWorkspaceFiles(root)
  const opened = await other.readText(path, signal)
  assert.ok(opened.ok, opened.msg)
  assert.equal(opened.data.text, text)
  assert.equal(opened.data.revision, created.data.revision)
  assert.equal((await other.writeText(path, "duplicate", null, signal)).code, 409)
  if (process.platform !== "win32") await chmod(join(root, path), 0o640)
  const current = await files.readText(path, signal)
  assert.ok(current.ok)
  const updated = await other.writeText(path, "新版", current.data.revision, signal)
  assert.ok(updated.ok, updated.msg)
  const again = await files.readText(path, signal)
  assert.equal(again.data?.revision, updated.data.revision)
  assert.equal(again.data?.text, "新版")
  if (process.platform !== "win32") assert.equal((await stat(join(root, path))).mode & 0o777, 0o640)
  assert.deepEqual(await readdir(join(root, "docs")), ["guide.md"])
})

test("native condition checks detect edits, deletions, duplicate concurrent writers and a retained lease", async t => {
  const { root, files } = await fixture(t)
  const made = await files.writeText("file", "first", null, signal)
  assert.ok(made.ok, made.msg)
  const other = new NodeWorkspaceFiles(root)
  const raced = await Promise.all([files, other].map((writer, i) =>
    writer.writeText("file", "writer " + i, made.data.revision, signal)))
  assert.deepEqual(raced.map(result => result.code).sort((a, b) => a - b), [0, 409])
  const stored = await files.readText("file", signal)
  assert.ok(stored.ok)
  await writeFile(join(root, "file"), "external")
  assert.equal((await files.writeText("file", "overwrite", stored.data.revision, signal)).code, 409)
  assert.equal(await readFile(join(root, "file"), "utf8"), "external")
  await rm(join(root, "file"))
  assert.equal((await files.writeText("file", "revive", stored.data.revision, signal)).code, 409)
  assert.equal((await files.readText("file", signal)).code, 404)
  await writeFile(join(root, ".smith-workspace.lock"), "held elsewhere")
  const locked = await other.writeText("new", "hello", null, signal)
  assert.equal(locked.code, 423)
  assert.equal(await readFile(join(root, ".smith-workspace.lock"), "utf8"), "held elsewhere")
  assert.deepEqual(await readdir(root), [".smith-workspace.lock"])
})

test("native paths exclude credentials, repository metadata, hard links and linked directories", async t => {
  const { root, folder, files } = await fixture(t)
  for (const path of [".env", ".ENV.local", ".git/config", ".ssh/identity", ".smith-workspace.lock", "secrets.key",
    "../outside", "nested/../outside", "nested\\file", "/absolute", "C:drive", "file:stream", "NUL.txt"]) {
    assert.equal((await files.readText(path, signal)).ok, false, path)
    assert.equal((await files.writeText(path, "unsafe", null, signal)).ok, false, path)
  }
  const outside = join(folder, "outside")
  await mkdir(outside)
  await writeFile(join(outside, "secret"), "untouched")
  await link(join(outside, "secret"), join(root, "hard"))
  assert.equal((await files.readText("hard", signal)).code, 403)
  assert.equal((await files.writeText("hard", "unsafe", "version", signal)).ok, false)
  await symlink(outside, join(root, "jump"), process.platform === "win32" ? "junction" : "dir")
  assert.equal((await files.readText("jump/secret", signal)).code, 403)
  assert.equal((await files.writeText("jump/new", "outside", null, signal)).code, 403)
  assert.deepEqual(await readdir(outside), ["secret"])
  assert.equal(await readFile(join(outside, "secret"), "utf8"), "untouched")
})

test("native text checks bound reads, reject binary and handle cancellation before writes", async t => {
  const { root, files } = await fixture(t)
  await writeFile(join(root, "binary"), Buffer.from([0xff]))
  await writeFile(join(root, "nul"), Buffer.from([0]))
  await writeFile(join(root, "large"), Buffer.alloc(MAX_WORKSPACE_BYTES + 1))
  assert.equal((await files.readText("binary", signal)).code, 415)
  assert.equal((await files.readText("nul", signal)).ok, false)
  assert.equal((await files.readText("large", signal)).code, 413)
  assert.equal((await files.writeText("new", "a".repeat(MAX_WORKSPACE_BYTES + 1), null, signal)).code, 413)
  assert.equal((await files.writeText("new", "", null, AbortSignal.abort())).code, 499)
  assert.equal((await files.readText("missing/new", signal)).code, 422)
  assert.equal((await files.writeText("missing/new", "", null, signal)).code, 422)
  assert.deepEqual((await readdir(root)).sort(), ["binary", "large", "nul"])
})

test("cleanup failure after a successful publish preserves the write receipt", async t => {
  const { files } = await fixture(t)
  const originalUnlink = fs.promises.unlink
  const interception = t.mock.method(fs.promises, "unlink", async (path: Parameters<typeof originalUnlink>[0]) => {
    if (typeof path === "string" && basename(path) === ".smith-workspace.lock") throw new Error("simulated lock cleanup failure")
    return originalUnlink(path)
  })
  syncBuiltinESMExports()
  try {
    const result = await files.writeText("kept", "published", null, signal)
    assert.ok(result.ok, result.msg)
    assert.match(result.msg, /\.smith-workspace\.lock/)
    const saved = await files.readText("kept", signal)
    assert.ok(saved.ok && saved.data.revision === result.data.revision && saved.data.text === "published")
  } finally {
    interception.mock.restore()
    syncBuiltinESMExports()
  }
})
