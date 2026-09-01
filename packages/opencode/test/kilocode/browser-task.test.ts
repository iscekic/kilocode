import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { Effect, Layer } from "effect"
import { Agent } from "@/agent/agent"
import { KiloSessions } from "@/kilo-sessions/kilo-sessions"
import { KiloToolRegistry } from "@/kilocode/tool/registry"
import { BrowserTaskTool, setBrowserTasksEnabled } from "@/kilocode/tool/browser-task"
import { setFetchTimeoutMs, submit } from "@/kilocode/browser-task-client"
import { MessageID, SessionID } from "@/session/schema"
import * as Truncate from "@/tool/truncate"
import type { Tool } from "@/tool/tool"

const agentInfo = {
  name: "code",
  mode: "primary",
  options: {},
  permission: {},
} as Agent.Info

const agents = Agent.Service.of({
  get: () => Effect.succeed(agentInfo),
  list: () => Effect.succeed([agentInfo]),
  defaultInfo: () => Effect.succeed(agentInfo),
  defaultAgent: () => Effect.succeed("code"),
  generate: () => Effect.succeed({ identifier: "code", whenToUse: "", systemPrompt: "" }),
})

const truncate = Truncate.Service.of({
  cleanup: () => Effect.void,
  write: () => Effect.succeed(""),
  output: (text) => Effect.succeed({ content: text as string, truncated: false }),
  limits: () => Effect.succeed({ maxLines: Truncate.MAX_LINES, maxBytes: Truncate.MAX_BYTES }),
})

const ctx: Tool.Context = {
  sessionID: SessionID.make("ses_test"),
  messageID: MessageID.make("msg_test"),
  callID: "call_test",
  agent: "code",
  abort: new AbortController().signal,
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
}

const TASK_ID = "profile-a:00000000-0000-0000-0000-000000000000"

function taskResponse(overrides: Record<string, unknown> = {}) {
  return {
    taskId: TASK_ID,
    browserProfileId: "profile-a",
    provider: "chrome",
    goal: "open the inbox",
    invocationId: "00000000-0000-0000-0000-000000000000",
    status: "queued",
    summary: null,
    evidence: null,
    terminalStatus: null,
    boundTabId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  }
}

type Req = { method: string; path: string; body?: unknown }
let requests: Req[] = []
let fetchSpy: ReturnType<typeof spyOn> | undefined

function installFetch(respond: (req: Req) => Response | Promise<Response>) {
  const impl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const req = new Request(input, init)
    const path = new URL(url).pathname
    const body = req.method === "POST" ? await req.json().catch(() => undefined) : undefined
    const record = { method: req.method, path, body }
    requests.push(record)
    return respond(record)
  }
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(impl as unknown as typeof fetch)
}

function installHangingFetch() {
  const impl = () => new Promise<Response>(() => {})
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(impl as unknown as typeof fetch)
}

const status = spyOn(KiloSessions, "remoteStatus")

beforeEach(() => {
  status.mockReturnValue({ enabled: true, connected: true })
  setBrowserTasksEnabled(true)
  process.env["KILO_API_KEY"] = "test-token"
  requests = []
})

afterEach(() => {
  status.mockReset()
  setBrowserTasksEnabled(false)
  setFetchTimeoutMs(15_000)
  delete process.env["KILO_API_KEY"]
  fetchSpy?.mockRestore()
  fetchSpy = undefined
})

function runBrowserTask(params: { goal: string; provider?: string; taskId?: string }) {
  const layer = Layer.mergeAll(
    KiloSessions.testLayer,
    Layer.succeed(Agent.Service, agents),
    Layer.succeed(Truncate.Service, truncate),
  )
  return Effect.runPromise(
    Effect.gen(function* () {
      const result = yield* BrowserTaskTool
      const tool = yield* result.init()
      return yield* tool.execute(params as never, ctx)
    }).pipe(Effect.provide(layer)),
  )
}

describe("browser_task tool", () => {
  test("is only available while enabled and remote is connected", () => {
    const tool = { id: "browser_task" } as Tool.Def

    setBrowserTasksEnabled(false)
    status.mockReturnValue({ enabled: true, connected: true })
    expect(KiloToolRegistry.available(tool, agentInfo)).toBe(false)

    setBrowserTasksEnabled(true)
    status.mockReturnValue({ enabled: false, connected: false })
    expect(KiloToolRegistry.available(tool, agentInfo)).toBe(false)

    setBrowserTasksEnabled(true)
    status.mockReturnValue({ enabled: true, connected: false })
    expect(KiloToolRegistry.available(tool, agentInfo)).toBe(true)
  })

  test("registers with id and description", async () => {
    const layer = Layer.mergeAll(
      KiloSessions.testLayer,
      Layer.succeed(Agent.Service, agents),
      Layer.succeed(Truncate.Service, truncate),
    )
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const info = yield* BrowserTaskTool
        const tool = yield* info.init()
        return { id: info.id, description: tool.description }
      }).pipe(Effect.provide(layer)),
    )

    expect(result.id).toBe("browser_task")
    expect(result.description).toContain("browser")
    expect(result.description).toContain("provider")
  })

  test("fails closed with a clear message when disabled", async () => {
    setBrowserTasksEnabled(false)
    installFetch(() => Response.json(taskResponse()))

    const result = await runBrowserTask({ goal: "open the inbox", provider: "chrome" })

    expect(result.metadata.taskId).toBeUndefined()
    expect(result.output).toContain("browser_tasks.enabled")
    expect(requests).toHaveLength(0)
  })

  test("fails closed when not connected", async () => {
    status.mockReturnValue({ enabled: false, connected: false })
    installFetch(() => Response.json(taskResponse()))

    const result = await runBrowserTask({ goal: "open the inbox", provider: "chrome" })

    expect(result.metadata.taskId).toBeUndefined()
    expect(result.output).toContain("not connected to Kilo cloud")
    expect(requests).toHaveLength(0)
  })

  test("rejects a missing provider", async () => {
    installFetch(() => Response.json(taskResponse()))
    await expect(runBrowserTask({ goal: "open the inbox" })).rejects.toBeDefined()
    expect(requests).toHaveLength(0)
  })

  test("rejects an unknown provider without fallback", async () => {
    installFetch((req) => {
      if (req.method === "POST" && req.path === "/api/browser-task") {
        return Response.json({ success: false, error: "browser_profile_not_connected" }, { status: 404 })
      }
      return Response.json(taskResponse())
    })

    const result = await runBrowserTask({ goal: "open the inbox", provider: "unknown-profile" })

    expect(result.metadata.taskId).toBeUndefined()
    expect(result.output).toContain("unknown-profile")
    expect(result.output).toContain("never falls back")
    // Exactly one POST: the tool never retries against a different provider.
    expect(requests.filter((r) => r.method === "POST")).toHaveLength(1)
  })

  test("continuing a taskId polls and does not resend the transcript", async () => {
    installFetch((req) => {
      if (req.method === "GET" && req.path.startsWith("/api/browser-task/")) {
        return Response.json(taskResponse({ status: "completed", terminalStatus: "completed", summary: "done" }))
      }
      return Response.json(taskResponse())
    })

    const result = await runBrowserTask({ goal: "open the inbox", provider: "chrome", taskId: "abc123" })

    expect(requests).toHaveLength(1)
    expect(requests[0].method).toBe("GET")
    expect(requests[0].body).toBeUndefined()
    expect(result.metadata.taskId).toBe(TASK_ID)
    expect(result.metadata.terminalStatus).toBe("completed")
    expect(result.output).toContain("done")
  })

  test("a long task returns an accepted job with a continue hint", async () => {
    installFetch(() => Response.json(taskResponse({ status: "queued", terminalStatus: null })))

    const result = await runBrowserTask({ goal: "open the inbox", provider: "chrome" })

    expect(result.metadata.taskId).toBe(TASK_ID)
    expect(result.metadata.terminalStatus).toBe("queued")
    expect(result.output).toContain("accepted")
    expect(result.output).toContain("check progress")
    expect(requests).toHaveLength(1)
    expect(requests[0].method).toBe("POST")
    expect(requests[0].body).toMatchObject({
      browserProfileId: "chrome",
      provider: "chrome",
      goal: "open the inbox",
      sessionId: "ses_test",
    })
  })

  test("omits sessionId from the submit body when no session is given", async () => {
    installFetch(() => Response.json(taskResponse()))

    const result = await submit("open the inbox", "chrome")

    expect(result.ok).toBe(true)
    expect(requests).toHaveLength(1)
    expect(requests[0].method).toBe("POST")
    expect(requests[0].body).not.toHaveProperty("sessionId")
  })

  test("a completed task returns summary and terminal status", async () => {
    installFetch(() =>
      Response.json(
        taskResponse({
          status: "completed",
          terminalStatus: "completed",
          summary: "inbox opened",
          evidence: { url: "https://inbox.example" },
        }),
      ),
    )

    const result = await runBrowserTask({ goal: "open the inbox", provider: "chrome" })

    expect(result.metadata.taskId).toBe(TASK_ID)
    expect(result.metadata.terminalStatus).toBe("completed")
    expect(result.output).toContain("inbox opened")
    expect(result.output).toContain("https://inbox.example")
  })

  test("repeated submits of the same logical task reuse the same invocationId", async () => {
    installFetch(() => Response.json(taskResponse()))

    const first = await runBrowserTask({ goal: "open the inbox", provider: "chrome" })
    const second = await runBrowserTask({ goal: "open the inbox", provider: "chrome" })

    expect(first.metadata.taskId).toBe(TASK_ID)
    expect(second.metadata.taskId).toBe(TASK_ID)
    expect(requests).toHaveLength(2)
    const firstInvocationId = (requests[0].body as { invocationId: string }).invocationId
    const secondInvocationId = (requests[1].body as { invocationId: string }).invocationId
    expect(firstInvocationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(secondInvocationId).toBe(firstInvocationId)
  })

  test("a fetch that never resolves settles as timeout within the bound", async () => {
    installHangingFetch()
    setFetchTimeoutMs(20)

    const started = Date.now()
    const result = await submit("open the inbox", "chrome")

    expect(result).toEqual({ ok: false, reason: "timeout" })
    expect(Date.now() - started).toBeLessThan(1000)
  })
})
