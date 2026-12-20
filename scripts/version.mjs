import { readFileSync, writeFileSync } from "node:fs"
import { strict as assert } from "node:assert"

const root = new URL("../", import.meta.url)
const json = path => JSON.parse(readFileSync(new URL(path, root), "utf8"))
const { name, version } = json("package.json")
const lock = json("package-lock.json")
assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)
for (const source of [lock, lock.packages[""]]) {
  assert.equal(source.name, name)
  assert.equal(source.version, version, "锁文件版本与 package.json 不一致，请更新锁文件")
}

const target = new URL("src/kernel/version.ts", root)
const content = '// Generated from package.json by scripts/version.mjs.\nexport const SMITH_VERSION = "' + version + '" as const\n'
if (process.argv.includes("--write")) writeFileSync(target, content)
else assert.equal(readFileSync(target, "utf8").replaceAll("\r\n", "\n"), content, "请执行 npm run version:sync")
