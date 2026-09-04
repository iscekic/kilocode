import path from "path"
import { afterAll, beforeAll, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import { spawn } from "@opencode-ai/core/pty/driver"
import { VtScreen } from "../../src/kilocode/cli/cmd/tui/vt/vt-screen"

// Live reproduction of https://github.com/Kilo-Org/kilocode/issues/13746:
// runs the real `kilo` TUI in a PTY against a scripted model, waits for the
// interactive terminal dialog to paint, types into it, and requires the typed
// input to reach the tool's PTY process and complete the tool call.

const previous = {
  db: process.env.KILO_DB,
  config: process.env.KILO_CONFIG_DIR,
  tuiConfig: process.env.KILO_TUI_CONFIG,
  daemon: process.env.KILO_NO_DAEMON,
}

beforeAll(() => {
  process.env.KILO_NO_DAEMON = "1"
})

afterAll(() => {
  if (previous.db === undefined) delete process.env.KILO_DB
  else process.env.KILO_DB = previous.db
  if (previous.config === undefined) delete process.env.KILO_CONFIG_DIR
  else process.env.KILO_CONFIG_DIR = previous.config
  if (previous.tuiConfig === undefined) delete process.env.KILO_TUI_CONFIG
  else process.env.KILO_TUI_CONFIG = previous.tuiConfig
  if (previous.daemon === undefined) delete process.env.KILO_NO_DAEMON
  else process.env.KILO_NO_DAEMON = previous.daemon
})

function line(input: unknown) {
  return `data: ${JSON.stringify(input)}\n\n`
}

function chunk(input: { delta?: Record<string, unknown>; finish?: string }) {
  return {
    id: "chatcmpl-terminal-tui-test",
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

test(
  "kilo TUI paints the interactive terminal dialog and hands over keyboard input",
  async () => {
    const calls: Array<Record<string, any>> = []
    let command = ""
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (!new URL(req.url).pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 })
        const body = (await req.json()) as Record<string, any>
        calls.push(body)
        // The prompt turn carries the interactive_terminal tool definition;
        // everything else (title generation, follow-up turns) gets plain text.
        const wantsTerminal = Array.isArray(body.tools) && body.tools.some((t: any) => t.function?.name === "interactive_terminal")
        const sawToolResult = (body.messages ?? []).some((m: any) => m.role === "tool")
        if (wantsTerminal && !sawToolResult) {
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

    const home = path.join(os.tmpdir(), `kilo-terminal-tui-${process.pid}-${crypto.randomUUID()}`)
    const project = path.join(home, "project")
    const state = path.join(home, "state")
    await fs.mkdir(project, { recursive: true })
    await fs.mkdir(state, { recursive: true })
    await fs.mkdir(path.join(state, "config"), { recursive: true })
    const dbfile = path.join(state, "db.sqlite")
    process.env.KILO_DB = dbfile
    process.env.KILO_CONFIG_DIR = path.join(state, "config")
    process.env.KILO_TUI_CONFIG = path.join(state, "tui.json")

    const inner = path.join(project, "ask-name.js")
    // The tool call completes the moment the process exits, the dialog unmounts
    // on interactive_terminal.deleted, and the painted output disappears from
    // the screen within one render frame. Keep the output visible for a grace
    // period after printing so the poll can observe the round trip on screen.
    await Bun.write(
      inner,
      `process.stdout.write("Type your name: ")\nprocess.stdin.once("data", (d) => { process.stdout.write("got: " + String(d).trim() + "\\n"); setTimeout(() => process.exit(0), 1500) })\n`,
    )
    command = `${JSON.stringify(process.execPath)} ${JSON.stringify(inner)}`
    await Bun.write(
      path.join(project, "opencode.json"),
      JSON.stringify({
        enabled_providers: ["alibaba"],
        permission: { "*": "allow" },
        provider: { alibaba: { options: { apiKey: "test-key", baseURL: `${server.url.origin}/v1` } } },
        agent: { code: { model: "alibaba/qwen-plus" } },
      }),
    )

    const entry = "src/index.ts"
    const pkgDir = path.resolve(new URL("../../", import.meta.url).pathname)
    const output: string[] = []
    let buffer = ""
    let exited: Promise<number> | undefined

    const proc = spawn(process.execPath, ["run", "--cwd", pkgDir, "--conditions=browser", entry, project, "--agent", "code", "--model", "alibaba/qwen-plus", "--prompt", "run the interactive terminal"], {
      name: "xterm-256color",
      cols: 120,
      rows: 40,
      cwd: project,
      env: { ...process.env, KILO_PRINT_LOGS: "1", KILO_LOG_LEVEL: "DEBUG" },
    })

    const screen = new VtScreen(120, 40)
    proc.onData((data) => {
      buffer += data
      output.push(data)
      screen.write(data)
    })
    exited = new Promise<number>((resolve) => proc.onExit((event) => resolve(event.exitCode)))

    const seen = () => {
      const text = screen.viewText(0, 40)
      return text
    }
    async function waitFor(what: string, predicate: (frame: string) => boolean, timeout = 120_000) {
      const deadline = Date.now() + timeout
      while (Date.now() < deadline) {
        if (predicate(seen())) return
        await Bun.sleep(100)
      }
      await Bun.write("/tmp/it-tui-output.txt", `RAW:\n${buffer}\n\nSCREEN:\n${seen()}`)
      throw new Error(`timed out waiting for: ${what}`)
    }

    try {
      // 1. The TUI boots and paints.
      await waitFor("tui boot", (frame) => frame.includes("kilo"), 180_000)

      // 2. The interactive terminal dialog must paint with the tool output.
      await waitFor(
        "terminal dialog",
        (frame) => frame.includes("Prompt for name") && frame.includes("Type your name:"),
        180_000,
      )
      const artifacts = path.join(pkgDir, ".artifacts", "interactive-terminal")
      await fs.mkdir(artifacts, { recursive: true })
      await Bun.write(path.join(artifacts, "dialog-before.txt"), seen())

      // 3. Typed keys must reach the tool's PTY process; it echoes and exits,
      //    which completes the tool call.
      proc.write("Igor\r")
      await waitFor("input round-trip", (frame) => frame.includes("got: Igor"), 60_000)
      await Bun.write(path.join(artifacts, "dialog-after.txt"), seen())

      // 4. The tool result must reach the model and paint the reply.
      await waitFor("assistant reply", (frame) => frame.includes("terminal acknowledged"), 120_000)
    } finally {
      proc.kill()
      await exited?.catch(() => undefined)
      await server.stop(true)
      await fs.rm(home, { recursive: true, force: true }).catch(() => undefined)
    }

    expect(calls.length).toBeGreaterThan(1)
  },
  600_000,
)
