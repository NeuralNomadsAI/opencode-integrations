// Background render tasks started by blender_render: followed from the plugin through their log and the files
// they write (the render Blender runs on this computer). Per process, as the offers.

import { closeSync, existsSync, type FSWatcher, fstatSync, openSync, readSync, statSync, watch } from "node:fs"
import { basename } from "node:path"

import { isAlive } from "./kit.ts"

export type RenderStart = {
  pixel_samples?: number
  persistent?: boolean
  reused?: boolean
  pid: number
  log: string
  work: string
  kind: "still" | "frames" | "video"
  output: string
  targets: string[]
  frames: string[]
  start: number
  end: number
  scene: string
  source: string
  working_copy?: string
  saved_first?: boolean
  reports_progress?: boolean
}
export type Origin = { instanceID: string; label: string; name?: string }
export type RenderTask = RenderStart & {
  origin?: Origin
  id: string
  owner?: string
  directory?: string
  started: number
  cancelled?: boolean
  finished?: number
  progress?: { count: number; seconds: number; at: number }
}

// Shared by every Location of the daemon process, as the offers.
const shared = globalThis as { __neuralnomadsBlenderTasks?: Map<string, RenderTask> }
shared.__neuralnomadsBlenderTasks ??= new Map<string, RenderTask>()
const tasks = shared.__neuralnomadsBlenderTasks
const LOG_TAIL = 256 * 1024

export function addTask(start: RenderStart, owner?: string, origin?: Origin): RenderTask {
  // Retain a bounded history, even across plugin reloads. Never drop an active job.
  if (tasks.size >= 128) {
    for (const [key, old] of tasks) {
      if (old.finished) tasks.delete(key)
      if (tasks.size < 128) break
    }
  }
  const id = `render-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const task = { ...start, id, owner, origin, started: Date.now() }
  tasks.set(id, task)
  return task
}

export const getTask = (id: string) => tasks.get(id)
export const listTasks = () => [...tasks.values()]

// Panel redraws can be triggered by several views in the same tick. Avoid
// rereading a 256 KiB log for each one. Explicit task queries stay uncached.
const previews = new WeakMap<RenderTask, { at: number; status: ReturnType<typeof taskStatus> }>()
export function panelTaskStatus(task: RenderTask) {
  const cached = previews.get(task)
  if (cached && ["done", "failed", "cancelled"].includes(cached.status.state)) return cached.status
  if (cached && !task.finished && !task.cancelled && Date.now() - cached.at < 250) return cached.status
  const status = taskStatus(task)
  previews.set(task, { at: Date.now(), status })
  return status
}

export async function waitTask(task: RenderTask, until: number, signal: AbortSignal) {
  let interval = task.reused ? 8 : task.kind === "still" ? 40 : 200
  let watcher: FSWatcher | undefined
  let wake: (() => void) | undefined
  const notify = () => wake?.()
  try {
    // The persistent renderer writes only a handful of markers. Avoid watching
    // verbose Blender logs, and retain a bounded fallback for lost notifications.
    if (task.persistent && !task.finished && Date.now() < until) {
      try {
        watcher = watch(task.work, (_, file) => {
          if (!file || file === basename(task.log)) notify()
        })
        watcher.on("error", () => watcher?.close())
      } catch {
        // Filesystem notifications are optional.
      }
    }
    signal.addEventListener("abort", notify)
    let status = taskStatus(task)
    while (!task.finished && !signal.aborted && Date.now() < until) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(notify, Math.min(interval, until - Date.now()))
        wake = () => {
          clearTimeout(timer)
          wake = undefined
          resolve()
        }
      })
      status = taskStatus(task)
      interval = Math.min(500, interval * 2)
    }
    return status
  } finally {
    watcher?.close()
    signal.removeEventListener("abort", notify)
  }
}

function readTail(path: string) {
  let fd: number | undefined
  try {
    fd = openSync(path, "r")
    const size = fstatSync(fd).size
    const length = Math.min(size, LOG_TAIL)
    const buffer = Buffer.alloc(length)
    const bytes = readSync(fd, buffer, 0, length, size - length)
    return buffer.toString("utf8", 0, bytes)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""
    throw error
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

const marker = (lines: string[], key: string) => {
  const prefix = `OPENCODE_${key} `
  const line = lines.findLast((l) => l.startsWith(prefix))
  if (!line) return undefined
  try {
    return JSON.parse(line.slice(prefix.length))
  } catch {
    // A watcher can fire mid-write. Partial JSON must never certify a stale output.
    return undefined
  }
}

export function taskStatus(task: RenderTask) {
  const lines = readTail(task.log).split(/\r?\n/)
  const done = marker(lines, "DONE")
  const failed = marker(lines, "FAILED")
  const settings = marker(lines, "RENDER")
  const progress = marker(lines, "PROGRESS")
  if (
    Number.isInteger(progress?.count) &&
    progress.count > 0 &&
    progress.count <= task.frames.length &&
    Number.isFinite(progress.seconds) &&
    progress.seconds > 0 &&
    Number.isFinite(progress.at)
  )
    task.progress = progress
  const alive = isAlive(task.pid)
  const frameLines = lines.map((l) => /Fra:\s*(\d+)/.exec(l)).filter(Boolean) as RegExpExecArray[]
  const samples = lines
    .map((l) => /(?:Sample|Rendered)\s+(\d+)\s*\/\s*(\d+)/i.exec(l))
    .filter(Boolean)
    .at(-1) as RegExpExecArray | undefined
  // Cycles prints "Time:" per frame; EEVEE in the background only "Saved:" lines, timestamped by the log.
  const times = lines
    .map((l) => /^\s*Time:\s*(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)/.exec(l))
    .filter(Boolean) as RegExpExecArray[]
  const stamp = (l: string) => {
    const m = /^(?:(\d+):)?(\d+):(\d+\.\d+)\s/.exec(l)
    return m ? Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) : undefined
  }
  const saved = lines.filter((l) => /\|\s*Saved: '/.test(l))
  const savedTimes = saved.map(stamp).filter((t): t is number => t !== undefined)
  const seconds = times.length
    ? times.map((m) => Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]))
    : savedTimes.length > 1
      ? savedTimes.slice(1).map((t, i) => t - (savedTimes[i] as number))
      : []
  const errors = lines
    .filter((l) => /^(Error\b|ERROR\b)|Out of memory/.test(l.replace(/^\d+:\d+\.\d+\s+\S+\s+\|\s?/, "")))
    .slice(-5)
  const framesDone =
    task.progress?.count ??
    (task.reports_progress && !done
      ? 0
      : task.kind === "still"
        ? existsSync(task.output) || task.frames.some(existsSync)
          ? 1
          : 0
        : task.frames.filter(existsSync).length)
  // "done" only when the render Blender said so for THIS output and every expected file is there, not empty.
  const expected = expectedFiles(task)
  const missing = done
    ? expected.filter((f) => {
        const info = statSync(f, { throwIfNoEntry: false })
        return !info?.isFile() || !info.size
      })
    : []
  const foreign =
    done &&
    typeof done === "object" &&
    typeof (done as { output?: unknown }).output === "string" &&
    (done as { output: string }).output !== task.output
  const verified = done && !missing.length && !foreign
  const state = task.cancelled
    ? "cancelled"
    : verified
      ? "done"
      : done || failed
        ? "failed"
        : alive
          ? !settings && marker(lines, "QUEUED")
            ? "queued"
            : task.kind === "video" && framesDone === task.frames.length
              ? "encoding"
              : "rendering"
          : "failed"
  const unverified = foreign
    ? `the render log reports another output (${(done as { output: string }).output}), not ${task.output}`
    : missing.length
      ? `the render finished but ${missing.length} of ${expected.length} expected file(s) are missing or empty: ${missing
          .slice(0, 5)
          .map((f) => basename(f))
          .join(", ")}${missing.length > 5 ? ", ..." : ""}`
      : undefined
  if (state === "done" || state === "cancelled" || state === "failed") task.finished ??= Date.now()
  const now = task.finished ?? Date.now()
  const average = task.progress
    ? task.progress.seconds / framesDone
    : seconds.length
      ? seconds.reduce((a, b) => a + b, 0) / seconds.length
      : 0
  const sinceWrite = task.progress ? Math.max(0, now / 1000 - task.progress.at) : 0
  const remaining = average * (task.frames.length - framesDone) - sinceWrite
  return {
    task: task.id,
    origin: task.origin,
    ...(task.persistent ? { persistent: true, reused: !!task.reused } : {}),
    state,
    output: task.output,
    frames: {
      done: framesDone,
      total: task.frames.length,
      range: [task.start, task.end],
      current: frameLines.at(-1)
        ? Number(frameLines.at(-1)?.[1])
        : saved.length
          ? Math.min(task.start + saved.length - 1, task.end)
          : null,
    },
    ...(samples ? { samples: `${samples[1]}/${samples[2]}` } : {}),
    ...(average > 0 ? { seconds_per_frame: Math.round(average * 1000) / 1000 } : {}),
    ...(state === "rendering" && framesDone > 0 && remaining > 0 ? { remaining_s: remaining } : {}),
    elapsed_s: Math.round((now - task.started) / 100) / 10,
    ...(settings && typeof settings === "object" ? { settings } : {}),
    ...(verified && typeof done === "object" ? { result: done } : {}),
    ...(state === "failed"
      ? {
          error:
            unverified ??
            (typeof failed === "string" ? failed.slice(-1500) : undefined) ??
            (errors.join(" | ") || `the render Blender stopped without finishing; see ${task.log}`),
        }
      : {}),
    ...(errors.length && state !== "failed" ? { log_errors: errors } : {}),
    log: task.log,
    ...(task.working_copy ? { working_copy: task.working_copy } : {}),
  }
}

export function isRendering(task: RenderTask) {
  if (!task.finished) taskStatus(task)
  return !task.finished
}

/** The files a finished render must have written: the image or video, or every frame of the pattern. */
const expectedFiles = (task: RenderStart) => (task.kind === "frames" ? task.targets : [task.output])

export function cancelTask(task: RenderTask) {
  const current = taskStatus(task)
  if (task.finished) return current
  task.cancelled = true
  try {
    process.kill(task.pid)
  } catch {}
  return taskStatus(task)
}
