/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { Show } from "solid-js"
import type { InteractiveTerminalSnapshot, Session } from "@kilocode/sdk/v2"
import { testRender } from "@opentui/solid"
import path from "node:path"
import { ArgsProvider } from "../../src/context/args"
import { ExitProvider } from "../../src/context/exit"
import { KVProvider } from "../../src/context/kv"
import { PermissionProvider } from "../../src/context/permission"
import { ProjectProvider } from "../../src/context/project"
import { SDKProvider } from "../../src/context/sdk"
import { SyncProvider, useSync } from "../../src/context/sync"
import { TuiConfigProvider } from "../../src/config"
import { ToastProvider } from "../../src/ui/toast"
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
  command: "prompt",
  cwd: directory,
  status: "running",
  cols: 80,
  rows: 14,
  time: { started: 1, updated: 1 },
}

async function wait(fn: () => boolean, timeout = 2000) {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeout) throw new Error("timed out waiting for sync to complete")
    await Bun.sleep(10)
  }
}

// Reproduction of https://github.com/Kilo-Org/kilocode/issues/13746: the first
// interactive_terminal.updated event of a session must create the terminal list
// in the sync store, and interactive_terminal.deleted must empty it again.
// The fetch override must NOT pre-seed /interactive-terminal; the store starts
// empty and the terminal arrives only through the emitted event.
test("first interactive_terminal.updated creates the sync store list", async () => {
  await using tmp = await tmpdir()
  await Bun.write(path.join(tmp.path, "kv.json"), "{}")
  const events = createEventSource()
  const calls = createFetch((url) => {
    if (url.pathname === "/session") return json([session])
    return undefined
  })
  const config = createTuiResolvedConfig()
  let sync!: ReturnType<typeof useSync>
  function Probe() {
    sync = useSync()
    return (
      <Show when={sync.status === "complete"}>
        <text>READY</text>
      </Show>
    )
  }
  const app = await testRender(() => (
    <TestTuiContexts paths={{ state: tmp.path }}>
      <ArgsProvider>
        <KVProvider>
          <TuiConfigProvider config={config}>
            <ToastProvider>
              <SDKProvider url="http://test" directory={directory} fetch={calls.fetch} events={events.source}>
                <PermissionProvider>
                  <ProjectProvider>
                    <ExitProvider exit={() => {}}>
                      <SyncProvider>
                        <Probe />
                      </SyncProvider>
                    </ExitProvider>
                  </ProjectProvider>
                </PermissionProvider>
              </SDKProvider>
            </ToastProvider>
          </TuiConfigProvider>
        </KVProvider>
      </ArgsProvider>
    </TestTuiContexts>
  ))

  try {
    await wait(() => sync?.status === "complete")

    // The .updated event carries only the info; the store entry starts with an
    // empty output that later interactive_terminal.data events append to.
    events.emit({
      directory,
      project: session.projectID,
      payload: { id: "evt_1", type: "interactive_terminal.updated", properties: { info } },
    })

    const list = sync.data.interactive_terminal[session.id]
    expect(list?.length).toBe(1)
    expect(list?.[0]?.info.id).toBe("itx_terminal")

    events.emit({
      directory,
      project: session.projectID,
      payload: {
        id: "evt_2",
        type: "interactive_terminal.deleted",
        properties: { sessionID: session.id, terminalID: info.id },
      },
    })
    // The SDK context batches events that arrive within 16ms of the previous
    // flush, so the deletion lands on the store one macrotask later.
    await wait(() => (sync.data.interactive_terminal[session.id] ?? []).length === 0)
    expect(sync.data.interactive_terminal[session.id] ?? []).toHaveLength(0)
  } finally {
    app.renderer.destroy()
  }
})
