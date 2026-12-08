import assert from "node:assert/strict"
import test from "node:test"
import type { Result } from "../src/kernel/result.js"
import { MemoryOwnership } from "../src/kernel/session/ownership.js"
import { BrowserDirectoryWorkspaceFiles } from "../src/adapters/browser/directory.js"
import { MAX_WORKSPACE_BYTES } from "../src/workspace/files.js"

const signal = new AbortController().signal
const encoder = new TextEncoder()
function value<T>(result: Result<T>): T { assert.ok(result.ok, result.msg); return result.data }

class TextHandle {
  readonly kind = "file"
  bytes: Uint8Array<ArrayBuffer>
  staged?: () => void
  aborted = 0
  loseAcknowledgement = false
  constructor(readonly name: string, text = "") { this.bytes = encoder.encode(text) }
  async getFile() { return new File([this.bytes], this.name) }
  async isSameEntry(other: TextHandle) { return other === this }
  async createWritable() {
    let next = this.bytes
    return {
      write: async (bytes: Uint8Array<ArrayBuffer>) => { next = bytes; this.staged?.() },
      close: async () => {
        this.bytes = next
        if (this.loseAcknowledgement) throw Error("close acknowledgement lost")
      },
      abort: async () => { this.aborted++ }
    }
  }
}
class Directory {
  readonly kind = "directory"
  entries = new Map<string, TextHandle | Directory>()
  enumerations = 0
  permission: PermissionState = "granted"
  createText = ""
  constructor(readonly name: string) {}
  async queryPermission() { return this.permission }
  async *values() { this.enumerations++; yield* this.entries.values() }
  async getDirectoryHandle(name: string) {
    const entry = this.entries.get(name)
    if (!entry) throw new DOMException("Missing", "NotFoundError")
    if (entry.kind !== "directory") throw new DOMException("File", "TypeMismatchError")
    return entry
  }
  async getFileHandle(name: string, options?: { create: boolean }) {
    let entry = this.entries.get(name)
    if (!entry && options?.create) { entry = new TextHandle(name, this.createText); this.entries.set(name, entry) }
    if (!entry) throw new DOMException("Missing", "NotFoundError")
    if (entry.kind !== "file") throw new DOMException("Directory", "TypeMismatchError")
    return entry
  }
}
function mount(dir: Directory, owner = new MemoryOwnership(), id = "project-A") {
  return new BrowserDirectoryWorkspaceFiles(dir as unknown as FileSystemDirectoryHandle, id, owner)
}

test("a browser mount lists just direct children, skips native protected paths and checks permission before accessing the handle", async () => {
  const root = new Directory("project"), nested = new Directory("notes")
  root.entries.set(".git", new Directory(".git"))
  nested.entries.set(".env", new TextHandle(".env", "hidden"))
  nested.entries.set("draft.md", new TextHandle("draft.md", "hello"))
  root.entries.set("notes", nested)
  const files = mount(root)
  assert.deepEqual(value(await files.listDirectory("", signal)), [{ kind: "directory", path: "notes" }])
  assert.equal(nested.enumerations, 0)
  assert.deepEqual(value(await files.listDirectory("notes", signal)), [{ kind: "file", path: "notes/draft.md" }])
  assert.equal((await files.listDirectory(".git", signal)).code, 403)
  assert.equal((await files.readText("notes/.env", signal)).code, 403)
  assert.equal((await files.writeText("../outside", "x", null, signal)).code, 400)
  assert.equal((await files.writeText("missing/file", "x", null, signal)).code, 422)
  root.permission = "prompt"
  assert.equal((await files.listDirectory("", signal)).code, 403)
  assert.equal((await files.readText("notes/draft.md", signal)).code, 403)
  assert.equal((await files.writeText("new", "x", null, signal)).code, 403)
  assert.ok(!root.entries.has("new"))
})

test("directory writes preserve bytes, serialize other Smith writers, and reject an intervening external edit, replacement or cancellation", async () => {
  const root = new Directory("project"), owner = new MemoryOwnership()
  const a = mount(root, owner), b = mount(root, owner), path = "文稿.md"
  const text = "\ufeff第一行 🎄\r\n"
  const created = value(await a.writeText(path, text, null, signal))
  assert.deepEqual(value(await b.readText(path, signal)), { text, revision: created.revision })
  assert.equal((await b.writeText(path, "again", null, signal)).code, 409)
  const edits = await Promise.all([a.writeText(path, "a", created.revision, signal), b.writeText(path, "b", created.revision, signal)])
  assert.deepEqual(edits.map(row => row.code).sort(), [0, 409])
  const handle = await root.getFileHandle(path)
  handle.staged = () => { handle.bytes = encoder.encode("external") }
  assert.equal((await a.writeText(path, "staged", value(await a.readText(path, signal)).revision, signal)).code, 409)
  assert.equal(value(await a.readText(path, signal)).text, "external")
  handle.staged = () => { root.entries.set(path, new TextHandle(path, "another file")) }
  assert.equal((await a.writeText(path, "staged", value(await a.readText(path, signal)).revision, signal)).code, 409)
  assert.equal(handle.aborted, 2)
  const replacement = await root.getFileHandle(path), abort = new AbortController()
  replacement.staged = () => abort.abort()
  assert.equal((await b.writeText(path, "discard", value(await b.readText(path, signal)).revision, abort.signal)).code, 499)
  assert.equal(value(await b.readText(path, signal)).text, "another file")
  replacement.staged = undefined
  replacement.loseAcknowledgement = true
  const published = value(await b.writeText(path, "saved despite acknowledgement loss", value(await b.readText(path, signal)).revision, signal))
  assert.equal(published.revision, value(await a.readText(path, signal)).revision)
  root.createText = "independently created just before getFileHandle(create:true)"
  assert.equal((await a.writeText("raced.md", "mine", null, signal)).code, 409)
  assert.equal(value(await a.readText("raced.md", signal)).text, root.createText)
})

test("a mounted directory rejects excess listings, oversized files and binary data", async () => {
  const root = new Directory("project"), files = mount(root)
  const handle = new TextHandle("data")
  root.entries.set("data", handle)
  handle.bytes = Uint8Array.of(255)
  assert.equal((await files.readText("data", signal)).code, 415)
  handle.bytes = new Uint8Array(MAX_WORKSPACE_BYTES + 1)
  assert.equal((await files.readText("data", signal)).code, 413)
  for (let i = 0; i < 4096; i++) root.entries.set(String(i), new TextHandle(String(i)))
  assert.equal((await files.listDirectory("", signal)).code, 413)
})

test("an invalidated browser File snapshot is a conflict while the path still exists", async () => {
  const root = new Directory("project"), files = mount(root), handle = new TextHandle("draft.md", "saved")
  root.entries.set(handle.name, handle)
  const original = handle.getFile.bind(handle)
  handle.getFile = async () => {
    const file = await original()
    file.arrayBuffer = async () => { throw new DOMException("Snapshot invalidated by external edit", "NotFoundError") }
    return file
  }
  assert.equal((await files.readText(handle.name, signal)).code, 409)
  assert.ok(root.entries.has(handle.name))
  const invalidationAbort = new AbortController(), lookup = root.getFileHandle.bind(root)
  let lookups = 0
  root.getFileHandle = async (name, options) => {
    const found = await lookup(name, options)
    if (++lookups === 2) invalidationAbort.abort()
    return found
  }
  assert.equal((await files.readText(handle.name, invalidationAbort.signal)).code, 499)
  root.getFileHandle = lookup
  handle.getFile = async () => {
    root.entries.delete(handle.name)
    throw new DOMException("Deleted", "NotFoundError")
  }
  assert.equal((await files.readText(handle.name, signal)).code, 404)
  const abort = new AbortController()
  abort.abort()
  assert.equal((await files.readText(handle.name, abort.signal)).code, 499)
})
