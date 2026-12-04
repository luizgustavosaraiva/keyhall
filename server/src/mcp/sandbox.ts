import { readFile } from "node:fs/promises"
import { createRequire, stripTypeScriptTypes } from "node:module"
import releaseSyncModule from "@jitl/quickjs-wasmfile-release-sync"
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSDeferredPromise,
  type QuickJSSyncVariant,
  shouldInterruptAfterDeadline,
} from "quickjs-emscripten-core"

// Runs code written by an agent in QuickJS (WebAssembly): no network, no files, no process,
// no timers. Its only ways out are call(name, args), which the host answers with the same
// checks as a direct tool call, and tools(), which reads the catalog the token reaches. Values
// cross the boundary as JSON.

export type ToolCaller = (name: string, args: unknown) => Promise<unknown>
export type ToolLister = () => Promise<unknown>

export type RunResult =
  | { ok: true; result: unknown; logs: string[] }
  | { ok: false; error: string; logs: string[] }

export const LIMITS = {
  timeoutMs: 60_000,
  // A hard ceiling: QuickJS's own memory limit doesn't count every allocation (large strings
  // got past it in tests), so each run gets a WebAssembly memory that cannot grow beyond this.
  memoryBytes: 256 * 1024 * 1024,
  // QuickJS heap limit kept below the WASM ceiling so GC runs proactively and OOM surfaces
  // as a catchable JS error instead of an unrecoverable WASM allocation abort.
  quickjsMemoryBytes: 192 * 1024 * 1024,
  // Maximum JSON payload returned by a single host call() / http() / tools() into the VM.
  maxResponseBytes: 8 * 1024 * 1024,
  stackBytes: 1024 * 1024,
  calls: 100,
  httpCalls: 20,
  logLines: 100,
  // Runs at the same time; the rest wait their turn.
  concurrent: 4,
}

// The package's types describe it as CommonJS; at run time its ESM default is the variant.
const releaseSync = releaseSyncModule as unknown as QuickJSSyncVariant

const PAGE = 64 * 1024
// The QuickJS build starts with 16 MB.
const INITIAL_PAGES = 256

// Compiled once; each run instantiates it with a memory of its own, released when the run ends.
let compiled: Promise<WebAssembly.Module> | undefined
const wasmModule = () =>
  (compiled ??= readFile(
    createRequire(import.meta.url).resolve(
      "@jitl/quickjs-wasmfile-release-sync/wasm"
    )
  ).then((bytes) => WebAssembly.compile(bytes)))

const freshQuickJS = async () =>
  newQuickJSWASMModuleFromVariant(
    newVariant(releaseSync, {
      wasmModule: await wasmModule(),
      wasmMemory: new WebAssembly.Memory({
        initial: INITIAL_PAGES,
        maximum: Math.max(INITIAL_PAGES, LIMITS.memoryBytes / PAGE),
      }),
    })
  )

function slots(capacity: number) {
  let running = 0
  const queue: (() => void)[] = []
  return async () => {
    if (running >= capacity)
      await new Promise<void>((resolve) => queue.push(resolve))
    else running++
    return () => {
      const next = queue.shift()
      if (next) next()
      else running--
    }
  }
}
const codeSlot = slots(LIMITS.concurrent)
// Code Mode can invoke a script while holding its own slot.
const scriptSlot = slots(2)

type ScriptContext = {
  args: Record<string, unknown>
  http: (url: string, init: unknown, signal: AbortSignal) => Promise<unknown>
}

const CODE_PRELUDE = `
globalThis.call = async (name, args) =>
  JSON.parse(await __call(String(name), JSON.stringify(args ?? {}) ?? "{}"))
globalThis.tools = async (prefix) => {
  const all = JSON.parse(await __tools())
  return prefix ? all.filter((t) => t.name.startsWith(String(prefix))) : all
}
`

const SCRIPT_PRELUDE = `
globalThis.http = async (url, init) =>
  JSON.parse(await __http(String(url), JSON.stringify(init) ?? "null"))
`

const CONSOLE_PRELUDE = `
const __fmt = (a) => a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")
globalThis.console = Object.freeze({
  log: (...a) => __log(__fmt(a)),
  info: (...a) => __log(__fmt(a)),
  warn: (...a) => __log(__fmt(a)),
  error: (...a) => __log(__fmt(a)),
})
`

// The code is the body of an async function. A bare async function (as some models write it)
// is called instead.
function wrap(code: string) {
  const body = /^\s*async\s*(\(|function\b)/.test(code)
    ? `return await (${code.trim().replace(/;\s*$/, "")})()`
    : code
  const source = `(async () => {
  const __r = await (async () => {
${body}
  })()
  return __r === undefined ? "null" : JSON.stringify(__r)
})()`
  try {
    return stripTypeScriptTypes(source, { mode: "strip" })
  } catch (error) {
    // Keep QuickJS as the parser for JavaScript syntax Node's type stripper rejects.
    if (
      (error as NodeJS.ErrnoException).code === "ERR_INVALID_TYPESCRIPT_SYNTAX"
    )
      return source
    throw error
  }
}

export async function runCode(
  code: string,
  callTool: ToolCaller,
  listTools: ToolLister = async () => []
): Promise<RunResult> {
  const release = await codeSlot()
  try {
    return await run(code, { callTool, listTools })
  } finally {
    release()
  }
}

export async function runScript(
  code: string,
  script: ScriptContext
): Promise<RunResult> {
  const release = await scriptSlot()
  try {
    return await run(code, script)
  } finally {
    release()
  }
}

async function run(
  code: string,
  host: { callTool: ToolCaller; listTools: ToolLister } | ScriptContext
): Promise<RunResult> {
  const runtime = (await freshQuickJS()).newRuntime()
  runtime.setMemoryLimit(LIMITS.quickjsMemoryBytes)
  runtime.setMaxStackSize(LIMITS.stackBytes)
  const deadline = Date.now() + LIMITS.timeoutMs
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline))
  const vm = runtime.newContext()

  const stop = new AbortController()
  const logs: string[] = []
  const pending = new Set<QuickJSDeferredPromise>()
  let calls = 0
  let closed = false
  let rejectFatal: ((error: Error) => void) | undefined
  const fatal = new Promise<never>((_, reject) => {
    rejectFatal = reject
  })
  // Prevent Node from treating an early fatal rejection as unhandled before Promise.race attaches.
  fatal.catch(() => {})

  const formatMb = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1)

  const pump = () => {
    if (!closed) runtime.executePendingJobs()
  }

  const logFn = vm.newFunction("__log", (line) => {
    if (logs.length < LIMITS.logLines) logs.push(vm.getString(line))
    else if (logs.length === LIMITS.logLines) logs.push("… more lines dropped")
  })
  // A promise inside the VM that settles with the host's answer, as a JSON string.
  const answer = (work: () => Promise<unknown>) => {
    const deferred = vm.newPromise()
    pending.add(deferred)
    const settle = (fn: () => void) => {
      if (closed) return
      pending.delete(deferred)
      try {
        fn()
      } catch (err) {
        rejectFatal?.(err instanceof Error ? err : new Error(String(err)))
        return
      } finally {
        try {
          deferred.dispose()
        } catch {}
      }
      try {
        pump()
      } catch (err) {
        rejectFatal?.(err instanceof Error ? err : new Error(String(err)))
      }
    }
    const rejectInVm = (message: string) =>
      settle(() => {
        const err = vm.newError(message)
        try {
          deferred.reject(err)
        } finally {
          err.dispose()
        }
      })
    Promise.resolve()
      .then(work)
      .then(
        (value) => {
          const serialized = JSON.stringify(value ?? null)
          const bytes = Buffer.byteLength(serialized, "utf8")
          if (bytes > LIMITS.maxResponseBytes) {
            rejectInVm(
              `Response too large (${formatMb(bytes)} MB; limit is ${formatMb(LIMITS.maxResponseBytes)} MB). Narrow your filters or paginate.`
            )
            return
          }
          settle(() => {
            const s = vm.newString(serialized)
            try {
              deferred.resolve(s)
            } finally {
              s.dispose()
            }
          })
        },
        (error: unknown) =>
          rejectInVm(error instanceof Error ? error.message : String(error))
      )
    return deferred.handle
  }
  const addFunction = (
    name: string,
    handle: ReturnType<typeof vm.newFunction>
  ) => {
    vm.setProp(vm.global, name, handle)
    handle.dispose()
  }
  addFunction("__log", logFn)
  const script = "http" in host
  if (script) {
    addFunction(
      "__http",
      vm.newFunction("__http", (urlH, initH) => {
        const url = vm.getString(urlH)
        const init = JSON.parse(vm.getString(initH)) ?? undefined
        return answer(async () => {
          if (++calls > LIMITS.httpCalls)
            throw new Error(
              `More than ${LIMITS.httpCalls} HTTP requests in one run`
            )
          stop.signal.throwIfAborted()
          return host.http(url, init, stop.signal)
        })
      })
    )
  } else {
    addFunction(
      "__call",
      vm.newFunction("__call", (nameH, argsH) => {
        const name = vm.getString(nameH)
        const args = JSON.parse(vm.getString(argsH)) as unknown
        if (++calls > LIMITS.calls)
          return answer(async () => {
            throw new Error(`More than ${LIMITS.calls} calls in one run`)
          })
        return answer(() => host.callTool(name, args))
      })
    )
    // The catalog doesn't count as a call; it is read once per run.
    let catalog: Promise<unknown> | undefined
    addFunction(
      "__tools",
      vm.newFunction("__tools", () =>
        answer(() => (catalog ??= host.listTools()))
      )
    )
  }

  const fail = (error: string): RunResult => ({ ok: false, error, logs })
  let timer: NodeJS.Timeout | undefined
  try {
    const prelude = script
      ? `${CONSOLE_PRELUDE}${SCRIPT_PRELUDE}\nglobalThis.args = JSON.parse(${JSON.stringify(JSON.stringify(host.args))})`
      : CONSOLE_PRELUDE + CODE_PRELUDE
    vm.unwrapResult(vm.evalCode(prelude, "prelude.js")).dispose()
    const started = vm.evalCode(wrap(code), "agent.js")
    if (started.error) {
      const error = vm.dump(started.error)
      started.error.dispose()
      return fail(describe(error))
    }
    const settled = vm.resolvePromise(started.value)
    started.value.dispose()
    pump()
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(
        () => resolve("timeout"),
        Math.max(0, deadline - Date.now())
      )
    })
    const outcome = await Promise.race([settled, timeout, fatal])
    if (outcome === "timeout")
      return fail(`Timed out after ${LIMITS.timeoutMs / 1000} s`)
    if (outcome.error) {
      const error = vm.dump(outcome.error)
      outcome.error.dispose()
      return fail(describe(error))
    }
    const json = vm.getString(outcome.value)
    outcome.value.dispose()
    return { ok: true, result: JSON.parse(json), logs }
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  } finally {
    clearTimeout(timer)
    closed = true
    stop.abort()
    for (const d of pending) {
      try {
        d.dispose()
      } catch {}
    }
    // If QuickJS aborted on OOM, JS_FreeRuntime can fail its leak assertion; the whole
    // WebAssembly instance + memory is discarded right after this function returns.
    try {
      vm.dispose()
    } catch {}
    try {
      runtime.dispose()
    } catch {}
  }
}

function describe(error: unknown) {
  if (error && typeof error === "object" && "message" in error) {
    const { name, message } = error as { name?: string; message: string }
    if (name === "InternalError" && message === "interrupted")
      return `Timed out after ${LIMITS.timeoutMs / 1000} s`
    return name && name !== "Error" ? `${name}: ${message}` : message
  }
  // Running out of memory leaves no error object.
  return error ? String(error) : "Out of memory"
}
