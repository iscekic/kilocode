/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { Show } from "solid-js"
import type { Session, SessionNetworkWait } from "@kilocode/sdk/v2"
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
  id: "ses_network",
  slug: "network",
  projectID: "proj_test",
  workspaceID: "ws_network",
  directory,
  title: "Network",
  version: "7.4.20",
  time: { created: 1, updated: 1 },
}

const request: SessionNetworkWait = {
  id: "net_1",
  sessionID: session.id,
  message: "Allow example.com?",
  restored: false,
  time: { created: 1 },
}

async function wait(fn: () => boolean, timeout = 2000) {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeout) throw new Error("timed out waiting for sync to complete")
    await Bun.sleep(10)
  }
}

// The first session.network.asked event of a session must create the network
// list in the sync store. The fetch override must NOT pre-seed /network; the
// request arrives only through the emitted event.
test("first session.network.asked creates the sync store list", async () => {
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

    events.emit({
      directory,
      project: session.projectID,
      payload: { id: "evt_1", type: "session.network.asked", properties: request },
    })

    const list = sync.data.network[session.id]
    expect(list?.length).toBe(1)
    expect(list?.[0]?.id).toBe("net_1")
    expect(list?.[0]?.message).toBe("Allow example.com?")
  } finally {
    app.renderer.destroy()
  }
})
