import { Tool } from "@/tool/tool"
import { KiloSessions } from "@/kilo-sessions/kilo-sessions"
import { Effect, Schema } from "effect"
import { poll, submit, type BrowserTask } from "@/kilocode/browser-task-client"
import DESCRIPTION from "./browser-task.txt"

const Params = Schema.Struct({
  goal: Schema.Trim.check(Schema.isMinLength(1)).check(
    Schema.makeFilter((value) => (value.trim() ? undefined : "Goal must not be empty")),
  ),
  provider: Schema.Trim.check(Schema.isMinLength(1)).check(
    Schema.makeFilter((value) => (value.trim() ? undefined : "Provider must not be empty")),
  ),
  taskId: Schema.optional(Schema.String),
})

type TaskStatus = "queued" | "running" | "completed" | "failed" | "stopped"
type Meta = { taskId?: string; terminalStatus: TaskStatus }

const DISABLED_TEXT =
  "Browser tasks are disabled. Enable them with the `browser_tasks.enabled` config setting, then retry."

const NOT_CONNECTED_TEXT =
  "Browser tasks are unavailable: this session is not connected to Kilo cloud. " +
  "Sign in with `kilo auth login` and ensure the session is sharing before retrying."

// Module-level enable flag, populated by the tool registry's extra() from the
// `browser_tasks.enabled` config key. Defaults to false so the tool fails
// closed and stays hidden until config explicitly enables it.
let browserTasksEnabled = false
export function setBrowserTasksEnabled(value: boolean) {
  browserTasksEnabled = value
}
export function browserTasksConfigured() {
  return browserTasksEnabled
}

function toolStatus(task: BrowserTask): TaskStatus {
  if (task.terminalStatus) return task.terminalStatus
  if (task.status === "progress") return "running"
  return task.status
}

function title(status: TaskStatus) {
  return `Browser task ${status}`
}

function evidenceText(task: BrowserTask): string {
  if (task.evidence === null || task.evidence === undefined) return ""
  const serialized = typeof task.evidence === "string" ? task.evidence : JSON.stringify(task.evidence)
  if (!serialized) return ""
  return `\nEvidence: ${serialized}`
}

function successOutput(task: BrowserTask): { title: string; output: string; metadata: Meta } {
  const status = toolStatus(task)
  const metadata: Meta = { taskId: task.taskId, terminalStatus: status }

  const parts: string[] = []
  if (status === "completed" || status === "failed" || status === "stopped") {
    parts.push(`${status === "completed" ? "Browser task completed." : `Browser task ${status}.`}`)
    parts.push(`Task ID: ${task.taskId}`)
    if (task.summary) parts.push(`Summary: ${task.summary}`)
    parts.push(evidenceText(task))
  } else {
    parts.push(`Browser task accepted and ${status}.`)
    parts.push(`Task ID: ${task.taskId}`)
    parts.push(`The browser is working on: "${task.goal}"`)
    parts.push(`To check progress or collect the result, call browser_task again with taskId "${task.taskId}".`)
  }

  return { title: title(status), output: parts.filter(Boolean).join("\n"), metadata }
}

function failureOutput(provider: string, reason: string): { title: string; output: string; metadata: Meta } {
  if (reason === "browser_profile_not_connected") {
    return {
      title: "Browser task unavailable",
      output: `The named browser provider "${provider}" is not connected. Name an enabled, connected provider; the tool never falls back to another provider.`,
      metadata: { taskId: undefined, terminalStatus: "stopped" },
    }
  }
  return {
    title: "Browser task failed",
    output: `Browser task failed: ${reason}.`,
    metadata: { taskId: undefined, terminalStatus: "failed" },
  }
}

export const BrowserTaskTool = Tool.define<typeof Params, Meta, KiloSessions.Service, "browser_task">(
  "browser_task",
  Effect.gen(function* () {
    yield* KiloSessions.Service
    return {
      description: DESCRIPTION,
      parameters: Params,
      execute: (params) =>
        Effect.gen(function* () {
          if (!browserTasksConfigured()) {
            return { title: "Browser tasks disabled", output: DISABLED_TEXT, metadata: { taskId: undefined, terminalStatus: "stopped" } }
          }
          if (!KiloSessions.remoteStatus().enabled) {
            return { title: "Browser tasks unavailable", output: NOT_CONNECTED_TEXT, metadata: { taskId: undefined, terminalStatus: "stopped" } }
          }

          // A continuation (taskId given) reuses the existing browser
          // conversation and never resends the goal/transcript.
          const taskId = params.taskId
          const result = taskId
            ? yield* Effect.promise(() => poll(taskId))
            : yield* Effect.promise(() => submit(params.goal, params.provider, undefined, crypto.randomUUID()))

          if (!result.ok) return failureOutput(params.provider, result.reason)
          return successOutput(result.task)
        }),
    }
  }),
)
