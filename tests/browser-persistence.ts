import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:http"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

// Set SMITH_TEST_CHROMIUM to a Chrome/Edge executable to include this real two-tab test.
test("real browser tabs restore a question under a shared Web Lock, finish it on its bound model and apply the saved selection to the next task", {
  skip: !process.env.SMITH_TEST_CHROMIUM
}, async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url))
  const parent = resolve(tmpdir())
  const profile = await mkdtemp(join(parent, "smith-browser-"))
  let finish!: (result: string) => void
  const finished = new Promise<string>(resolve => { finish = resolve })
  const host = createServer(async (req, res) => {
    try {
      const path = new URL(req.url!, "http://localhost").pathname
      if (path === "/result" && req.method === "POST") {
        let body = ""
        for await (const chunk of req) body += chunk
        res.end()
        finish(body)
      } else if (path === "/") {
        res.setHeader("Content-Type", "text/html; charset=utf-8")
        res.end(await readFile(join(root, "tests/fixtures/browser-storage.html")))
      } else if (/^\/(dist\/src|node_modules\/zod)\/[\w./-]+\.js$/.test(path)) {
        res.setHeader("Content-Type", "text/javascript")
        res.end(await readFile(join(root, path)))
      } else res.writeHead(404).end()
    } catch { res.writeHead(500).end() }
  })
  try {
    host.listen(0, "127.0.0.1")
    await once(host, "listening")
    const address = host.address()
    assert.ok(address && typeof address !== "string")
    const browser = spawn(process.env.SMITH_TEST_CHROMIUM!, ["--headless=new", "--disable-gpu",
      "--disable-background-networking", "--disable-popup-blocking", "--no-first-run",
      "--user-data-dir=" + profile, "http://127.0.0.1:" + address.port], { windowsHide: true, stdio: "ignore" })
    const closed = once(browser, "close")
    const timer = setTimeout(() => finish("Browser did not finish in 45 seconds"), 45000)
    try {
      const result = await Promise.race([finished, closed.then(([code]) => "Browser exited: " + code)])
      assert.equal(result, "passed")
    } finally {
      clearTimeout(timer)
      browser.kill()
      await closed.catch(() => {})
    }
  } finally {
    host.closeAllConnections()
    host.close()
    if (dirname(resolve(profile)) === parent)
      await rm(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})
