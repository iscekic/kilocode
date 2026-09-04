import { afterEach, expect, test } from "bun:test"
import path from "path"
import { Server } from "../../src/server/server"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"

// Live guard for https://github.com/Kilo-Org/kilocode/issues/13746 on the
// server side: a headless client drives the real server's SSE event transport,
// the interactive-terminal bootstrap list, and the interactive-terminal input
// route while a scripted model runs the interactive_terminal tool in a real
// PTY. It requires the terminal to launch, receive typed input, and complete
// the tool call. Unlike the TUI repro (interactive-terminal-tui.test.ts) this
// never spawns the TUI; it pins the backend contract the TUI client depends on.

const previous = {
  db: process.env.KILO_DB,
  config: process.env.KILO_CONFIG_DIR,
}

afterEach(async () => {
  if (previous.db === undefined) delete process.env.KILO_DB
  else process.env.KILO_DB = previous.db
  if (previous.config === undefined) delete process.env.KILO_CONFIG_DIR
  else process.env.KILO_CONFIG_DIR = previous.config
  await disposeAllInstances()
  await resetDatabase()
})

function line(input: unknown) {
  return `data: ${JSON.stringify(input)}\n\n`
}

function chunk(input: { delta?: Record<string, unknown>; finish?: string }) {
  return {
    id: "chatcmpl-terminal-live-test",
    object: "chat.completion.chunk",
    choices: [{ delta: input.delta ?? {}, ...(input.finish ? { finish_reason: input.finish } : {}) }],
  }
}

function sse(blocks: unknown[]) {
  return new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(new TextEncoder().encode(blocks.map(line).join("") + "data: [DONE]\n\n"))
      ctrl.close()
    },
  })
}

function toolCall(args: Record<string, unknown>) {
  return sse([
    chunk({ delta: { role: "assistant" } }),
    chunk({
      delta: {
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "call-interactive-terminal",
            type: "function",
            function: { name: "interactive_terminal", arguments: JSON.stringify(args) },
          },
        ],
      },
    }),
    chunk({ finish: "tool_calls" }),
  ])
}

function textResponse(input: string) {
  return sse([chunk({ delta: { role: "assistant" } }), chunk({ delta: { content: input } }), chunk({ finish: "stop" })])
}

/**
 * Scripted OpenAI-compatible model. The FIRST /chat/completions call of a
 * fresh session is the title-generation turn, not the prompt turn, so the mock
 * must guard exactly like interactive-terminal-tui.test.ts does: return the
 * interactive_terminal tool call only when the request body carries the
 * interactive_terminal tool and has not yet seen a tool result. Answering the
 * title turn with the tool call runs the tool with missing arguments and no
 * terminal ever launches (verified: tool errored "command missing").
 */
function startMockLLM() {
  const calls: Array<Record<string, any>> = []
  const toolTurns: Array<Record<string, any>> = []
  let command = ""
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (!new URL(req.url).pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 })
      const body = (await req.json()) as Record<string, any>
      calls.push(body)
      // The prompt turn carries the interactive_terminal tool definition and
      // has not seen a tool result yet; everything else (title generation,
      // follow-up turns) gets plain text.
      const wantsTerminal =
        Array.isArray(body.tools) && body.tools.some((t: any) => t.function?.name === "interactive_terminal")
      const sawToolResult = (body.messages ?? []).some((m: any) => m.role === "tool")
      if (wantsTerminal && !sawToolResult) {
        toolTurns.push(body)
        return new Response(toolCall({ command, description: "Prompt for name" }), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        })
      }
      return new Response(textResponse("terminal acknowledged"), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      })
    },
  })
  return {
    url: `${server.url.origin}/v1`,
    calls,
    toolTurns,
    setCommand: (value: string) => {
      command = value
    },
    stop: () => server.stop(true),
  }
}

type App = ReturnType<typeof Server.Default>["app"]

async function openEventStream(app: App, directory: string) {
  const controller = new AbortController()
  const response = await app.request("/event", {
    headers: { "x-kilo-directory": directory },
    signal: controller.signal,
  })
  if (response.status !== 200 || !response.body) throw new Error("event stream did not open")
  const events: Array<Record<string, any>> = []
  const reader = response.body.getReader()
  const pump = (async () => {
    const decoder = new TextDecoder()
    let buffer = ""
    while (true) {
      const read = await reader.read().catch(() => ({ done: true as const, value: undefined }))
      if (read.done) break
      buffer += decoder.decode(read.value, { stream: true })
      for (;;) {
        const index = buffer.indexOf("\n\n")
        if (index === -1) break
        const frame = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        for (const raw of frame.split("\n")) {
          if (!raw.startsWith("data: ")) continue
          try {
            events.push(JSON.parse(raw.slice(6)))
          } catch {
            // ignore partial frames and keep-alive comments
          }
        }
      }
    }
  })()
  pump.catch(() => undefined)
  return {
    events,
    async waitFor(what: string, predicate: (event: Record<string, any>) => boolean, timeout = 120_000) {
      const deadline = Date.now() + timeout
      while (Date.now() < deadline) {
        const found = events.find(predicate)
        if (found) return found
        await Bun.sleep(25)
      }
      throw new Error(`timed out waiting for ${what}; saw: ${events.map((event) => event.type).join(", ")}`)
    },
    async close() {
      controller.abort()
      // reader.cancel() (not body.cancel(), which throws on a locked stream)
      // is what ends the server-side stream fiber of an in-process request.
      // Without it the instance scope stays pinned and the dispose stalls.
      await reader.cancel().catch(() => undefined)
      await pump.catch(() => undefined)
    },
  }
}

function routes(app: App, directory: string) {
  return (route: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    headers.set("content-type", "application/json")
    headers.set("x-kilo-directory", directory)
    return app.request(route, { ...init, headers })
  }
}

type Snapshot = {
  info: { id: string; sessionID: string; status: string; description?: string }
  output: string
}

async function pollUntil(what: string, fn: () => Promise<boolean>, timeout = 120_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await fn()) return
    await Bun.sleep(50)
  }
  throw new Error(`timed out waiting for ${what}`)
}

async function setup() {
  const llm = startMockLLM()
  const tmp = await tmpdir({
    config: {
      formatter: false,
      lsp: false,
      enabled_providers: ["mock"],
      permission: { "*": "allow" },
      provider: {
        mock: {
          npm: "@ai-sdk/openai-compatible",
          name: "Mock",
          options: { baseURL: llm.url, apiKey: "test" },
          models: {
            "custom-model": { name: "Custom Model", limit: { context: 128000, output: 8192 } },
          },
        },
      },
      agent: { code: { model: "mock/custom-model" } },
    },
  })
  const script = path.join(tmp.path, "ask-name.js")
  await Bun.write(
    script,
    `process.stdout.write("Type your name: ")\nprocess.stdin.once("data", (d) => { process.stdout.write("got: " + String(d).trim() + "\\n"); process.exit(0) })\n`,
  )
  llm.setCommand(`${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`)
  const app = Server.Default().app
  const call = routes(app, tmp.path)

  const created = await call("/session", { method: "POST", body: JSON.stringify({ agent: "code" }) })
  if (created.status !== 200) throw new Error(`session creation failed: ${created.status} ${await created.text()}`)
  const session = (await created.json()) as { id: string }

  const list = async (): Promise<Snapshot[]> => {
    const response = await call("/interactive-terminal")
    if (response.status !== 200) throw new Error(`bootstrap list failed: ${response.status}`)
    return (await response.json()) as Snapshot[]
  }
  const messages = async (): Promise<string> => {
    const response = await call(`/session/${session.id}/message`)
    if (response.status !== 200) throw new Error(`messages failed: ${response.status}`)
    return JSON.stringify(await response.json())
  }

  return {
    llm,
    app,
    call,
    list,
    messages,
    sessionID: session.id,
    directory: tmp.path,
    dispose: async () => {
      await tmp[Symbol.asyncDispose]()
      await llm.stop()
    },
  }
}

test(
  "live server streams the interactive terminal over SSE and drives it through the input route",
  async () => {
    const env = await setup()
    let stream: Awaited<ReturnType<typeof openEventStream>> | undefined
    try {
      stream = await openEventStream(env.app, env.directory)
      // The subscription must be live before the turn starts, or the terminal
      // events would race the connect.
      await stream.waitFor("server.connected", (event) => event.type === "server.connected")

      const prompt = env
        .call(`/session/${env.sessionID}/message`, {
          method: "POST",
          body: JSON.stringify({ parts: [{ type: "text", text: "run the interactive terminal" }] }),
        })
        .then(async (response) => ({ status: response.status, body: await response.text() }))
      prompt.catch(() => undefined)

      // 1. The SSE transport must deliver the terminal launch event.
      const updated = await stream.waitFor(
        "interactive_terminal.updated",
        (event) =>
          event.type === "interactive_terminal.updated" &&
          event.properties?.info?.sessionID === env.sessionID &&
          event.properties?.info?.status === "running",
      )
      expect(updated.properties.info.description).toBe("Prompt for name")

      // 2. The bootstrap list must show the running terminal with its prompt.
      await pollUntil("terminal prompt in the bootstrap list", async () => {
        const snapshots = await env.list()
        return snapshots.length === 1 && snapshots[0].output.includes("Type your name:")
      })
      const snapshots = await env.list()
      expect(snapshots[0].info.id).toBe(updated.properties.info.id)
      expect(snapshots[0].info.status).toBe("running")

      // 3. The input route must hand the typed keys to the tool's PTY process.
      const written = await env.call(`/interactive-terminal/${updated.properties.info.id}/input`, {
        method: "POST",
        body: JSON.stringify({ data: "Igor\r" }),
      })
      expect(written.status).toBe(200)
      expect(await written.json()).toBe(true)

      // 4. The SSE transport must stream the process echo back.
      await stream.waitFor(
        "terminal echo",
        (event) => event.type === "interactive_terminal.data" && String(event.properties?.data).includes("got: Igor"),
      )

      // 5. The tool result must reach the model and complete the turn.
      const result = await prompt
      expect(result.status).toBe(200)
      expect(result.body).toContain("terminal acknowledged")
      expect(await env.messages()).toContain("got: Igor")

      // 6. The harness guard held: exactly one prompt turn received the tool
      //    call, and some other turn (title generation) got plain text.
      expect(env.llm.toolTurns).toHaveLength(1)
      expect(env.llm.calls.length).toBeGreaterThan(1)
    } finally {
      await stream?.close().catch(() => undefined)
      await env.dispose()
    }
  },
  240_000,
)

test(
  "bootstrap list recovers the running terminal for a client that never saw the event",
  async () => {
    const env = await setup()
    try {
      // No SSE subscription: a client that connects late must recover the
      // terminal purely from the bootstrap list, then drive the input route.
      const prompt = env
        .call(`/session/${env.sessionID}/message`, {
          method: "POST",
          body: JSON.stringify({ parts: [{ type: "text", text: "run the interactive terminal" }] }),
        })
        .then(async (response) => ({ status: response.status, body: await response.text() }))

      let terminalID = ""
      await pollUntil("terminal in the bootstrap list", async () => {
        const snapshots = await env.list()
        if (snapshots.length !== 1) return false
        const snapshot = snapshots[0]
        if (snapshot.info.sessionID !== env.sessionID) return false
        if (snapshot.info.status !== "running") return false
        if (snapshot.info.description !== "Prompt for name") return false
        if (!snapshot.output.includes("Type your name:")) return false
        terminalID = snapshot.info.id
        return true
      })
      expect(terminalID).toMatch(/^itx/)

      const written = await env.call(`/interactive-terminal/${terminalID}/input`, {
        method: "POST",
        body: JSON.stringify({ data: "Igor\r" }),
      })
      expect(written.status).toBe(200)
      expect(await written.json()).toBe(true)

      const result = await prompt
      expect(result.status).toBe(200)
      expect(result.body).toContain("terminal acknowledged")

      const serialized = await env.messages()
      expect(serialized).toContain("got: Igor")

      // The completed tool removed the terminal from the bootstrap list.
      await pollUntil("bootstrap list drains after exit", async () => (await env.list()).length === 0)

      expect(env.llm.toolTurns).toHaveLength(1)
      expect(env.llm.calls.length).toBeGreaterThan(1)
    } finally {
      await env.dispose()
    }
  },
  240_000,
)
