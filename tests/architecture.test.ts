import assert from "node:assert/strict"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const src = resolve(dirname(fileURLToPath(import.meta.url)), "../../src")

/** Each module may import itself and the modules listed here. Anything else is an inverted dependency. */
const allowed: Record<string, readonly string[]> = {
  interfaces: [],
  kernel: ["interfaces"],
  workspace: ["interfaces", "kernel"],
  project: ["interfaces", "kernel", "workspace"],
  session: ["interfaces", "kernel", "workspace", "project"],
  adapters: ["interfaces", "kernel", "workspace", "session"],
  "smith.ts": ["interfaces", "kernel", "session"],
  host: ["interfaces", "kernel", "workspace", "project", "session", "adapters", "smith.ts"],
  "core.ts": ["interfaces", "kernel", "workspace", "project", "session", "smith.ts"],
  "mcp.ts": ["adapters", "host"],
  "orchestration.ts": ["host"],
  "host.ts": ["host"],
  "index.ts": ["core.ts", "mcp.ts", "host.ts", "orchestration.ts", "interfaces", "kernel", "workspace", "project", "session", "adapters", "host", "smith.ts"]
}
const platformNeutral = new Set(["interfaces", "kernel", "workspace", "project", "session"])

function files(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : []
  })
}

const moduleOf = (path: string) => relative(src, path).split(sep)[0].replace(/\.js$/, ".ts")
const imports = (text: string) => [...text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map(match => match[1])

test("source modules only depend inward on the modules their layer allows", () => {
  const violations: string[] = []
  for (const file of files(src)) {
    const owner = moduleOf(file)
    const rules = allowed[owner]
    if (!rules) { violations.push(relative(src, file) + ": not assigned to a module"); continue }
    for (const specifier of imports(readFileSync(file, "utf8"))) {
      if (specifier.startsWith(".")) {
        const target = moduleOf(resolve(dirname(file), specifier))
        if (target !== owner && !rules.includes(target)) violations.push(relative(src, file) + " -> " + specifier)
      } else if (owner === "interfaces" && specifier !== "zod") {
        violations.push(relative(src, file) + " -> " + specifier)
      } else if (platformNeutral.has(owner) && specifier.startsWith("node:")) {
        violations.push(relative(src, file) + " -> " + specifier)
      }
    }
  }
  assert.deepEqual(violations, [])
})

test("contracts declare types and data schemas without implementation classes", () => {
  const classes = files(join(src, "interfaces")).filter(file => /^export (abstract )?class /m.test(readFileSync(file, "utf8")))
  assert.deepEqual(classes.map(file => relative(src, file)), [])
})

test("the root entry loads in a browser: nothing it reaches imports a node: module", () => {
  const seen = new Set<string>()
  const reached: string[] = []
  const visit = (file: string) => {
    if (seen.has(file)) return
    seen.add(file)
    for (const specifier of imports(readFileSync(file, "utf8"))) {
      if (specifier.startsWith("node:")) reached.push(relative(src, file) + " -> " + specifier)
      else if (specifier.startsWith(".")) visit(resolve(dirname(file), specifier).replace(/\.js$/, ".ts"))
    }
  }
  visit(join(src, "index.ts"))
  assert.deepEqual(reached, [])
})
