import test from "node:test"
import assert from "node:assert/strict"
import * as core from "../src/core.js"
import * as root from "../src/index.js"
import * as mcp from "../src/mcp.js"
import * as orchestration from "../src/orchestration.js"
import * as host from "../src/host.js"
import { readFileSync } from "node:fs"

test("optional entry points are independent of core and available through the compatibility entry", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
  const entrypoint = await import(pkg.name)
  assert.equal(entrypoint.SMITH_VERSION, pkg.version)
  assert.equal(entrypoint.getProviderPresets, root.getProviderPresets)
  assert.equal(entrypoint.classifyModelError, root.classifyModelError)
  for (const [name, api] of Object.entries({ core, mcp, orchestration, host })) {
    const entry = await import(pkg.name + "/" + name)
    assert.equal(entry, api)
    for (const [key, value] of Object.entries(api)) {
      assert.equal(Reflect.get(root, key), value, key)
      if (name !== "core") assert.ok(!(key in core), key)
    }
  }
  for (const key of ["OpenAICompatibleAdapter", "SQLiteStorage", "IndexedDBStorage", "TauriWorkspaceFiles"]) {
    assert.ok(key in root && !(key in core), key)
  }
})
