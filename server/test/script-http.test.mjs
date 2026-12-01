import assert from "node:assert/strict"
import dns from "node:dns"
import { syncBuiltinESMExports } from "node:module"
import { test } from "node:test"

process.env.DATABASE_PATH = ":memory:"
delete process.env.KEYHALL_ALLOW_LOCAL_HTTP
const { scriptHttp } = await import("../dist/scripts-tools/http.js")

test("script HTTP blocks private addresses even when allowlisted", async () => {
  for (const host of [
    "localhost",
    "127.0.0.1",
    "10.1.1.1",
    "169.254.169.254",
    "172.16.0.1",
    "192.168.1.1",
    "[::1]",
    "[::ffff:7f00:1]",
  ]) {
    const http = scriptHttp([host], "", {}, "unused")
    await assert.rejects(
      http(`http://${host}`, undefined, AbortSignal.timeout(100)),
      /Private HTTP address is blocked/
    )
  }
})

test("script HTTP rejects malformed and scoped resolver addresses", async (t) => {
  for (const address of ["invalid-ip", "fe80::1%eth0"]) {
    const resolver = t.mock.method(dns, "lookup", (_host, _options, done) => {
      queueMicrotask(() => done(null, [{ address, family: 6 }]))
    })
    syncBuiltinESMExports()
    try {
      const http = scriptHttp(["fixture.invalid"], "", {}, "unused")
      await assert.rejects(
        http("http://fixture.invalid", undefined, AbortSignal.timeout(1000)),
        /Private HTTP address is blocked/
      )
      assert.equal(resolver.mock.callCount(), 1)
    } finally {
      resolver.mock.restore()
      syncBuiltinESMExports()
    }
  }
})
