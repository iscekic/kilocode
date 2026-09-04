/** @jsxImportSource @opentui/solid */
import { test } from "bun:test"
import { Show } from "solid-js"
import type { InteractiveTerminalSnapshot, Session } from "@kilocode/sdk/v2"
import { render } from "@opentui/solid"
import { createTestRenderer } from "@opentui/core/testing"
import path from "node:path"
import { Session as SessionView } from "../../src/routes/session"
import { ArgsProvider } from "../../src/context/args"
import { EditorContextProvider } from "../../src/context/editor"
import { EpilogueProvider } from "../../src/context/epilogue"
import { ExitProvider } from "../../src/context/exit"
import { KVProvider } from "../../src/context/kv"
import { LocalProvider } from "../../src/context/local"
import { PermissionProvider } from "../../src/context/permission"
import { ProjectProvider } from "../../src/context/project"
import { PromptRefProvider } from "../../src/context/prompt"
import { RouteProvider } from "../../src/context/route"
import { SDKProvider } from "../../src/context/sdk"
import { DataProvider } from "../../src/context/data"
import { SyncProvider, useSync } from "../../src/context/sync"
import { ThemeProvider } from "../../src/context/theme"
import { TuiConfigProvider } from "../../src/config"
import { ToastProvider } from "../../src/ui/toast"
import { DialogProvider } from "../../src/ui/dialog"
import { FrecencyProvider } from "../../src/component/prompt/frecency"
import { PromptHistoryProvider } from "../../src/component/prompt/history"
import { PromptStashProvider } from "../../src/component/prompt/stash"
import { PluginRuntimeProvider, createPluginRuntime } from "../../src/plugin/runtime"
import { OpencodeKeymapProvider, registerOpencodeKeymap } from "../../src/keymap"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { NudgeProvider } from "@/kilocode/cli/cmd/tui/context/nudge"
import { createFetch, createEventSource, directory, json } from "../fixture/tui-sdk"
import { tmpdir } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

const session: Session = {
  id: "ses_terminal",
  slug: "terminal",
  projectID: "proj_test",
  workspaceID: "ws_terminal",
  directory,
  title: "Terminal",
  version: "7.4.20",
  time: { created: 1, updated: 1 },
}

const info: InteractiveTerminalSnapshot["info"] = {
  id: "itx_terminal",
  sessionID: session.id,
  pid: 123,
  command: "python3 prompt.py",
  cwd: directory,
  description: "Prompt for name",
  status: "running",
  cols: 100,
  rows: 18,
  time: { started: 1, updated: 1 },
}

const snapshot: InteractiveTerminalSnapshot = { info, output: "Type your name: ", cursor: 16 }

const provider = {
  id: "prov_test",
  name: "Test",
  source: "custom",
  env: [],
  options: {},
  models: {
    "model-test": {
      id: "model-test",
      providerID: "prov_test",
      api: { id: "model-test", url: "http://test/v1", npm: "" },
      name: "Test Model",
      capabilities: {
        temperature: true,
        reasoning: false,
        attachment: false,
        toolcall: true,
        input: { text: true, audio: false, image: false, video: false, pdf: false },
        output: { text: true, audio: false, image: false, video: false, pdf: false },
        interleaved: false,
      },
    },
  },
}

// Reproduction of https://github.com/Kilo-Org/kilocode/issues/13746: the first
// interactive_terminal.updated event of a session never reaches the sync store,
// so the session view never paints the terminal dialog and never hands keyboard
// control to the user. The fetch override must NOT pre-seed /interactive-terminal;
// the terminal arrives only through the emitted event.
test(
  "session view paints the interactive terminal dialog and hands over input",
  async () => {
    await using tmp = await tmpdir()
    await Bun.write(path.join(tmp.path, "kv.json"), "{}")
    const events = createEventSource()
    const seen: URL[] = []
    const calls = createFetch((url) => {
      seen.push(url)
      if (url.pathname === "/session") return json([session])
      if (url.pathname === "/session/status" || url.pathname === "/session/viewed") return json({})
      // The single-session GET must return the session itself; returning the
      // shared empty-array fallback makes sync.session.sync() splice garbage
      // into the store and the view renders nothing.
      if (url.pathname === `/session/${session.id}`) return json(session)
      if (url.pathname.startsWith("/session/")) return json([])
      if (url.pathname === "/config/providers") return json({ providers: [provider], default: {} })
      if (url.pathname === "/provider") return json({ all: [provider], default: {}, connected: [provider] })
      if (url.pathname === "/interactive-terminal/itx_terminal") return json(snapshot)
      if (url.pathname.startsWith("/interactive-terminal/")) return json(true)
      return undefined
    })

    const config = createTuiResolvedConfig()
    const setup = await createTestRenderer({ width: 120, height: 40, useThread: false })
    const keymap = createDefaultOpenTuiKeymap(setup.renderer)
    registerOpencodeKeymap(keymap, setup.renderer, config)
    let sync!: ReturnType<typeof useSync>
    function Probe() {
      sync = useSync()
      return (
        <Show when={sync.status === "complete"}>
          <box height={0} />
        </Show>
      )
    }
    await render(() => (
      <TestTuiContexts paths={{ state: tmp.path }}>
        <ExitProvider exit={() => {}}>
          <EpilogueProvider set={() => {}}>
            <OpencodeKeymapProvider keymap={keymap}>
              <ArgsProvider>
                <KVProvider>
                  <TuiConfigProvider config={config}>
                    <ToastProvider>
                      <RouteProvider initialRoute={{ type: "session", sessionID: session.id }}>
                        <PluginRuntimeProvider value={createPluginRuntime()}>
                          <SDKProvider url="http://test" directory={directory} fetch={calls.fetch} events={events.source}>
                            <PermissionProvider>
                              <ProjectProvider>
                                <SyncProvider>
                                  <DataProvider>
                                    <ThemeProvider mode="dark" source={{ discover: async () => ({}) }}>
                                      <LocalProvider>
                                        <PromptStashProvider>
                                          <DialogProvider>
                                            <NudgeProvider>
                                              <FrecencyProvider>
                                                <PromptHistoryProvider>
                                                  <PromptRefProvider>
                                                    <EditorContextProvider>
                                                      <Probe />
                                                      <SessionView />
                                                    </EditorContextProvider>
                                                  </PromptRefProvider>
                                                </PromptHistoryProvider>
                                              </FrecencyProvider>
                                            </NudgeProvider>
                                          </DialogProvider>
                                        </PromptStashProvider>
                                      </LocalProvider>
                                    </ThemeProvider>
                                  </DataProvider>
                                </SyncProvider>
                              </ProjectProvider>
                            </PermissionProvider>
                          </SDKProvider>
                        </PluginRuntimeProvider>
                      </RouteProvider>
                    </ToastProvider>
                  </TuiConfigProvider>
                </KVProvider>
              </ArgsProvider>
            </OpencodeKeymapProvider>
          </EpilogueProvider>
        </ExitProvider>
      </TestTuiContexts>
    ), setup.renderer)

    try {
      const waitUntil = async (what: string, predicate: () => boolean, timeout = 10_000) => {
        const deadline = Date.now() + timeout
        let last = ""
        while (Date.now() < deadline) {
          await setup.renderOnce()
          last = setup.captureCharFrame()
          if (predicate()) return last
          await Bun.sleep(25)
        }
        await Bun.write(
          "/tmp/it-frame.txt",
          `waiting for: ${what}\nurls: ${seen.map((u) => u.pathname).join(",")}\n${last}`,
        )
        throw new Error(`timed out waiting for: ${what}`)
      }

      // The app boots: sync completes and the session view mounts and hydrates.
      await waitUntil(
        "app boot",
        () => sync?.status === "complete" && seen.some((url) => url.pathname === `/session/${session.id}/message`),
      )

      events.emit({
        directory,
        project: session.projectID,
        payload: { id: "evt_1", type: "interactive_terminal.updated", properties: { info } },
      })

      await waitUntil(
        "terminal dialog",
        () => {
          const frame = setup.captureCharFrame()
          return frame.includes("pgup/pgdn") && frame.includes("Type your name")
        },
      )

      await waitUntil("resize", () =>
        seen.some((url) => url.pathname === "/interactive-terminal/itx_terminal/resize"),
      )

      setup.mockInput.pressKey("x")
      await waitUntil("input", () =>
        seen.some((url) => url.pathname === "/interactive-terminal/itx_terminal/input"),
      )
    } finally {
      if (!setup.renderer.isDestroyed) setup.renderer.destroy()
    }
  },
  60_000,
)
