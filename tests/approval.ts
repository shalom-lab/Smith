import { z } from "zod"
import { success, failure } from "../src/kernel/result.js"
import { MemoryOwnership } from "../src/kernel/session/ownership.js"
import { BrowserOwnership } from "../src/adapters/browser/ownership.js"
import { ToolRegistry, STALE_APPROVAL, type Grant } from "../src/kernel/tools/registry.js"

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

export async function verifyApprovalContracts() {
  const signal = new AbortController().signal
  const registry = new ToolRegistry()
  let content = "old"
  let version = 1
  const grants = new Map<string, Grant>([["replace", { visibility: "resident", permission: "ask" }]])
  const registered = registry.registerGuarded("replace", "replace file contents", z.object({ text: z.string() }), {
    async prepare(args) {
      return success({ preview: content + " → " + args.text, preconditionToken: String(version) })
    },
    async executeApproved(args, expected) {
      if (String(version) !== expected) return failure("文件版本已变", STALE_APPROVAL)
      content = args.text
      version++
      return success(version)
    }
  })
  check(registered.ok, "guarded registration failed")
  const tools = registry.scope(grants)
  const args = { text: "new" }
  const first = await tools.prepare("replace", args, [], signal)
  check(first.ok && first.data.preview.includes("old"), "missing target preview")
  check(!(await tools.execute("replace", args, [], signal)).ok, "unchecked direct execution")
  version++
  const stale = await tools.executeApproved("replace", args, first.data.preconditionToken, [], signal)
  check(!stale.ok && stale.code === STALE_APPROVAL && version === 2, "stale write applied")
  const fresh = await tools.prepare("replace", args, [], signal)
  check(fresh.ok, "missing fresh preview")
  grants.delete("replace")
  check(!tools.has("replace") && tools.permission("replace") === "deny", "revocation did not reach this scope")
  check(!(await tools.executeApproved("replace", args, fresh.data.preconditionToken, [], signal)).ok, "revoked write applied")
  grants.set("replace", { visibility: "resident", permission: "ask" })
  check((await tools.executeApproved("replace", args, fresh.data.preconditionToken, [], signal)).ok, "valid write rejected")
  check(content === "new", "expected write missing")

  // Revalidate the grant after asynchronous preflight, immediately before dispatch.
  for (const guarded of [false, true]) {
    const name = guarded ? "guarded-preflight" : "ordinary-preflight"
    grants.set(name, "resident")
    let entered!: () => void
    let resume!: () => void
    const preflightStarted = new Promise<void>(resolve => { entered = resolve })
    const pause = new Promise<void>(resolve => { resume = resolve })
    let invoked = false
    const handler = async () => { invoked = true; return success(undefined) }
    const schema = z.object({})
    if (guarded) {
      registry.registerGuarded(name, name, schema, {
        prepare: async () => {
          entered()
          await pause
          return success({ preview: "预览", preconditionToken: "v1" })
        },
        executeApproved: handler
      })
    } else {
      registry.register(name, name, schema, handler, async () => {
        entered()
        await pause
        return success(true)
      })
    }
    const execution = tools.execute(name, {}, [], signal)
    await preflightStarted
    grants.set(name, { visibility: "resident", permission: guarded ? "ask" : "deny" })
    resume()
    check(!(await execution).ok && !invoked, "grant changed during preflight but handler still ran")
  }

  // Both consumers try to claim the same stored approval across an await.
  const owner = new MemoryOwnership()
  let consumed = false
  let writes = 0
  const claim = () => owner.runExclusive("session", async () => {
    if (consumed) return failure("already claimed")
    await Promise.resolve()
    consumed = true
    writes++
    return success(undefined)
  })
  const claims = await Promise.all([claim(), claim()])
  check(writes === 1 && claims.filter(result => result.ok).length === 1, "approval was consumed twice")

  let unsafeActionRan = false
  const unavailable = new BrowserOwnership("test", {
    request: async () => { throw new Error("Web Locks unavailable") }
  })
  const missingLock = await unavailable.runExclusive("session", async () => {
    unsafeActionRan = true
    return success(undefined)
  })
  check(!missingLock.ok && !unsafeActionRan, "browser ownership silently downgraded")
}

await verifyApprovalContracts()
