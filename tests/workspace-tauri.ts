import assert from "node:assert/strict"
import type { Stats } from "node:fs"
import { access, link, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, symlink, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import test, { type TestContext } from "node:test"
import { TauriWorkspaceFiles, type TauriWorkspaceFS } from "../src/adapters/tauri/workspace.js"

const signal = new AbortController().signal
type Hooks = {
  unixMetadata?: boolean
  onWrite?(path: string): void | Promise<void>
  beforeRename?(): void | Promise<void>
  afterRename?(): void | Promise<void>
}

// Exercise the v2 plugin's FileInfo, partial read/write and EOF contracts against real disk files.
function plugin(hooks: Hooks) {
  const unix = hooks.unixMetadata ?? process.platform !== "win32"
  function info(s: Stats) {
    return { isDirectory: s.isDirectory(), isFile: s.isFile(), isSymlink: s.isSymbolicLink(), size: s.size,
      mode: unix ? s.mode : null, nlink: unix ? s.nlink : null, mtime: s.mtime, ino: unix ? s.ino : null,
      dev: unix ? s.dev : null, fileAttributes: unix ? null : s.isSymbolicLink() ? 0x400 : 0 }
  }
  let handles = 0
  const fs: TauriWorkspaceFS = {
    async lstat(path) { return info(await lstat(path)) },
    async readDir(path) {
      const entries = await readdir(path, { withFileTypes: true })
      return entries.map(entry => ({ name: entry.name, isFile: entry.isFile(), isDirectory: entry.isDirectory(), isSymlink: entry.isSymbolicLink() }))
    },
    async exists(path) { try { await access(path); return true } catch { return false } },
    async open(path, options: { read?: boolean; write?: boolean; createNew?: boolean; mode?: number }) {
      assert.ok((options.read && !options.write) || (options.createNew && options.write))
      const fd = await open(path, options.createNew ? "wx" : "r", options.mode)
      handles++
      return {
        async stat() { return info(await fd.stat()) },
        async read(buffer: Uint8Array) {
          return (await fd.read(buffer, 0, Math.min(11, buffer.length))).bytesRead || null
        },
        async write(buffer: Uint8Array) {
          const { bytesWritten } = await fd.write(buffer, 0, Math.min(11, buffer.length))
          await hooks.onWrite?.(path)
          return bytesWritten
        },
        async close() { await fd.close(); handles-- }
      }
    },
    async rename(from, to) { await hooks.beforeRename?.(); await rename(from, to); await hooks.afterRename?.() },
    remove: unlink
  }
  return { fs, handles: () => handles }
}

async function fixture(t: TestContext, hooks: Hooks = {}) {
  const dir = await mkdtemp(join(tmpdir(), "smith-tauri-workspace-"))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const root = join(dir, "project")
  await mkdir(root)
  const { fs, handles } = plugin(hooks)
  t.after(() => assert.equal(handles(), 0, "plugin resource remained open"))
  return { dir, root, fs, files: new TauriWorkspaceFiles(root, fs) }
}

test("Tauri lists the authorized directory level and supports hosts without a readDir capability", async t => {
  const { files, fs, root, dir } = await fixture(t, { unixMetadata: true })
  const docs = join(root, "docs"), external = join(dir, "external")
  await mkdir(docs)
  await mkdir(external)
  await writeFile(join(external, "outside"), "private")
  await symlink(external, join(root, "linked"), process.platform === "win32" ? "junction" : "dir")
  await link(join(external, "outside"), join(docs, "hard"))
  await writeFile(join(docs, ".env"), "private")
  await writeFile(join(docs, "a.txt"), "a")
  assert.ok(files.listDirectory)
  assert.deepEqual((await files.listDirectory("", signal)).data, [{ kind: "directory", path: "docs" }])
  assert.deepEqual((await files.listDirectory("docs", signal)).data, [{ kind: "file", path: "docs/a.txt" }])
  assert.equal((await files.listDirectory("linked", signal)).code, 403)
  assert.equal((await files.listDirectory("../external", signal)).code, 400)
  assert.equal((await files.listDirectory("", AbortSignal.abort())).code, 499)
  const large = new TauriWorkspaceFiles(root, { ...fs, async readDir() {
    return Array(4097).fill({ name: "unused", isFile: true, isDirectory: false, isSymlink: false })
  } })
  assert.equal((await large.listDirectory!("", signal)).code, 413)
  const legacy = new TauriWorkspaceFiles(root, { ...fs, readDir: undefined })
  assert.equal(legacy.listDirectory, undefined)
  assert.equal((await legacy.readText("docs/a.txt", signal)).data?.text, "a")
})

test("Tauri plugin contract writes exact UTF-8 bytes and reads across partial chunks", async t => {
  const { files, root } = await fixture(t)
  const path = "说明.md", source = "\uFEFF保留 BOM 和 CRLF。🚀\r\n".repeat(10)
  assert.equal((await files.readText(path, signal)).code, 404)
  const created = await files.writeText(path, source, null, signal)
  assert.ok(created.ok, created.msg)
  assert.ok(!created.data.revision.includes(basename(root)) && !created.data.revision.includes(basename(join(root, ".."))))
  assert.deepEqual(await readFile(join(root, path)), Buffer.from(source))
  const current = await files.readText(path, signal)
  assert.deepEqual(current.data, { text: source, revision: created.data.revision })
  assert.equal((await files.writeText(path, "覆盖", null, signal)).code, 409)
  const edit = await files.writeText(path, "新的正文", created.data.revision, signal)
  assert.ok(edit.ok, edit.msg)
  assert.equal((await files.writeText(path, "过期", created.data.revision, signal)).code, 409)
  assert.deepEqual(await readFile(join(root, path)), Buffer.from("新的正文"))
  assert.deepEqual(await readdir(root), [path])
})

test("Tauri rejects protected paths, linked directories, and reported hard links", async t => {
  const { files, root, dir } = await fixture(t, { unixMetadata: true })
  const outside = join(dir, "external")
  await mkdir(outside)
  await writeFile(join(outside, "data"), "original")
  await symlink(outside, join(root, "link"), process.platform === "win32" ? "junction" : "dir")
  await link(join(outside, "data"), join(root, "hard"))
  for (const path of ["../external/data", ".env", ".git/config", "file:stream", ".smith-workspace.lock", "link/data", "hard"]) {
    assert.equal((await files.readText(path, signal)).ok, false, path)
    assert.equal((await files.writeText(path, "blocked", null, signal)).ok, false, path)
  }
  assert.equal(await readFile(join(outside, "data"), "utf8"), "original")
})

test("Tauri recovers the revision when native rename completes before its reply is lost", async t => {
  const { files, root } = await fixture(t, { afterRename() { throw new Error("lost IPC reply") } })
  const created = await files.writeText("empty.md", "", null, signal)
  assert.ok(created.ok, created.msg)
  assert.equal((await files.readText("empty.md", signal)).data?.revision, created.data.revision)
  const edited = await files.writeText("empty.md", "updated", created.data.revision, signal)
  assert.ok(edited.ok, edited.msg)
  assert.equal(await readFile(join(root, "empty.md"), "utf8"), "updated")
  assert.deepEqual(await readdir(root), ["empty.md"])
})

test("Tauri releases its lock, staging file and handles after a partial write or abort", async t => {
  const hooks: Hooks = {}
  const { files, root } = await fixture(t, hooks)
  const path = "note.md"
  const created = await files.writeText(path, "initial", null, signal)
  assert.ok(created.ok, created.msg)
  for (const action of ["disk-error", "cancel"] as const) {
    const controller = new AbortController()
    hooks.onWrite = staged => {
      if (!staged.endsWith(".tmp")) return
      if (action === "cancel") controller.abort()
      else throw new Error("fixture write error after partial disk write")
    }
    const written = await files.writeText(path, "new text".repeat(4), created.data.revision, controller.signal)
    assert.equal(written.ok, false)
    if (action === "cancel") assert.equal(written.code, 499)
    assert.equal(await readFile(join(root, path), "utf8"), "initial")
    assert.deepEqual(await readdir(root), [path])
  }
  delete hooks.onWrite
  hooks.beforeRename = () => { throw new Error("rename failed") }
  assert.equal((await files.writeText("new.md", "never published", null, signal)).ok, false)
  assert.deepEqual(await readdir(root), [path], "failed create left a placeholder")
})
