import { Auth } from "@/auth"
import { makeRuntime } from "@/effect/run-service"
import * as Log from "@opencode-ai/core/util/log"

const log = Log.create({ service: "browser-task-client" })

// Auth is resolved lazily (ManagedRuntime.make runs on first use) so a test
// that sets KILO_API_KEY never touches the real auth store. Mirrors the
// token resolution in KiloSessions.kilocodeToken.
const runtime = makeRuntime(Auth.Service, Auth.defaultLayer)

type Client = {
  url: string
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
}

export type BrowserTaskStatus = "queued" | "running" | "progress" | "completed" | "failed" | "stopped"
export type BrowserTerminalStatus = "completed" | "failed" | "stopped"

export type BrowserTask = {
  taskId: string
  browserProfileId: string
  provider: string
  goal: string
  invocationId: string
  status: BrowserTaskStatus
  summary: string | null
  evidence: unknown | null
  terminalStatus: BrowserTerminalStatus | null
  boundTabId: number | null
  createdAt: string
  updatedAt: string
}

export type BrowserTaskClientResult =
  | { ok: true; task: BrowserTask }
  | { ok: false; reason: string }

// Bounds every client fetch so a dead network settles as `{ ok: false, reason:
// "timeout" }` instead of hanging. Injectable for the timeout test.
const DEFAULT_FETCH_TIMEOUT_MS = 15_000
let fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS
export function setFetchTimeoutMs(value: number) {
  fetchTimeoutMs = value
}

class FetchTimeoutError extends Error {
  override name = "FetchTimeoutError"
  constructor() {
    super("browser task request timed out")
  }
}

async function fetchWithTimeout(client: Client, input: string, init?: RequestInit): Promise<Response> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new FetchTimeoutError()
      controller.abort(error)
      reject(error)
    }, fetchTimeoutMs)
  })
  try {
    return await Promise.race([client.fetch(input, { ...init, signal: controller.signal }), timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function kilocodeToken(): Promise<string | undefined> {
  const key = process.env["KILO_API_KEY"]?.trim()
  if (key) return key

  const auth = await runtime.runPromise((svc) => svc.get("kilo"))
  if (auth?.type === "api" && auth.key.length > 0) return auth.key
  if (auth?.type === "oauth" && auth.access.length > 0) return auth.access
  if (auth?.type === "wellknown" && auth.token.length > 0) return auth.token
  return undefined
}

/** Reuse the authenticated client/base URL from KiloSessions: same token
 * resolution, same KILO_SESSION_INGEST_URL base, same bearer headers. */
async function getClient(): Promise<Client | undefined> {
  const token = await kilocodeToken().catch(() => undefined)
  if (!token) return undefined

  const base = process.env["KILO_SESSION_INGEST_URL"] ?? "https://ingest.kilosessions.ai"
  const baseHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
  }

  const withHeaders = (init?: RequestInit): RequestInit => {
    const headers = new Headers(init?.headers)
    for (const [k, v] of Object.entries(baseHeaders)) headers.set(k, v)
    return { ...init, headers }
  }

  return {
    url: base,
    fetch: (input, init) => fetch(input, withHeaders(init)),
  }
}

/** Map a non-2xx response to a stable reason. Cloud error codes (e.g.
 * `browser_profile_not_connected`) pass through; everything else becomes
 * `http_<status>`. */
async function reasonFromResponse(response: Response): Promise<string> {
  const body = await response.json().catch(() => undefined)
  const code =
    body && typeof body === "object" && "error" in body && typeof body.error === "string"
      ? body.error
      : undefined
  if (code) return code
  return `http_${response.status}`
}

/** POST a new browser task (or, when `taskId` is given, continue that task by
 * polling its status — a continuation never resends the goal/transcript). */
export async function submit(
  goal: string,
  provider: string,
  taskId?: string,
  invocationId?: string,
  sessionId?: string,
): Promise<BrowserTaskClientResult> {
  if (taskId) return poll(taskId)

  const client = await getClient()
  if (!client) return { ok: false, reason: "not_connected" }

  // The owner is derived only from the authenticated connection on the server.
  // `provider` is a stable human name (e.g. `chrome`) the extension advertises;
  // the server resolves it to the connected browser profile. `browserProfileId`
  // mirrors the provider only for callers that already hold the raw profile id;
  // there is no owner argument and no provider fallback. `sessionId` names the
  // owning CLI session so the panel can attribute the task to that session.
  const body = {
    browserProfileId: provider,
    provider,
    goal,
    invocationId: invocationId ?? crypto.randomUUID(),
    ...(sessionId !== undefined ? { sessionId } : {}),
  }

  try {
    const response = await fetchWithTimeout(client, `${client.url}/api/browser-task`, {
      method: "POST",
      body: JSON.stringify(body),
    })
    if (!response.ok) return { ok: false, reason: await reasonFromResponse(response) }
    const task = (await response.json()) as BrowserTask
    log.info("browser task submitted", { taskId: task.taskId, provider })
    return { ok: true, task }
  } catch (error) {
    if (error instanceof FetchTimeoutError) return { ok: false, reason: "timeout" }
    const reason = error instanceof Error ? error.message : String(error)
    log.error("browser task submit failed", { error: reason })
    return { ok: false, reason }
  }
}

/** GET the latest status of a browser task. */
export async function poll(taskId: string): Promise<BrowserTaskClientResult> {
  const client = await getClient()
  if (!client) return { ok: false, reason: "not_connected" }

  try {
    const response = await fetchWithTimeout(client, `${client.url}/api/browser-task/${encodeURIComponent(taskId)}`)
    if (!response.ok) return { ok: false, reason: await reasonFromResponse(response) }
    const task = (await response.json()) as BrowserTask
    return { ok: true, task }
  } catch (error) {
    if (error instanceof FetchTimeoutError) return { ok: false, reason: "timeout" }
    const reason = error instanceof Error ? error.message : String(error)
    log.error("browser task poll failed", { taskId, error: reason })
    return { ok: false, reason }
  }
}
