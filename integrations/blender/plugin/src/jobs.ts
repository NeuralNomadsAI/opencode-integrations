import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { cancelTask, listTasks, type Origin, taskStatus, waitTask } from "./tasks.ts"

type Job = {
  origin?: Origin
  id: string
  kind: string
  owner: string
  started: number
  finished?: number
  state: string
  committed?: true
  controller: AbortController
  done?: Promise<void>
  result?: unknown
}

export function createJobs() {
  const jobs = new Map<string, Job>()
  function summary(j: Job) {
    return {
      id: j.id,
      origin: j.origin,
      kind: j.kind,
      state: j.state,
      committed: j.committed,
      started: j.started,
      finished: j.finished,
    }
  }
  function start(
    owner: string,
    kind: string,
    run: (signal: AbortSignal, commit: () => void) => Promise<unknown>,
    origin?: Origin,
  ) {
    const previous = [...jobs.values()].filter((j) => j.owner === owner)
    if (previous.some((j) => !j.finished)) throw new Error("A Blender job is already running in this conversation.")
    for (const old of previous.slice(0, -31)) jobs.delete(old.id)
    const job: Job = {
      id: `job-${randomUUID()}`,
      kind,
      owner,
      origin,
      controller: new AbortController(),
      started: Date.now(),
      state: "running",
    }
    jobs.set(job.id, job)
    job.done = Promise.resolve()
      .then(() =>
        run(job.controller.signal, () => {
          job.committed = true
        }),
      )
      .then((result) => {
        job.result = result
        job.state = (result as { status?: string })?.status === "failed" ? "failed" : "done"
      })
      .catch((error) => {
        job.result = { message: String(error) }
        job.state = "failed"
      })
      .finally(() => {
        if (job.controller.signal.aborted) job.state = "cancelled"
        job.finished = Date.now()
      })
    return summary(job)
  }
  async function control(owner: string, params: Record<string, unknown>, wait: number, signal: AbortSignal) {
    const renders = listTasks().filter((t) => t.owner === owner)
    const action = params.action ?? (params.id ? "status" : "list")
    if (action === "list")
      return {
        scope: "conversation",
        jobs: [
          ...[...jobs.values()].filter((j) => j.owner === owner).map(summary),
          ...renders.map((t) => ({
            id: t.id,
            kind: "render",
            origin: t.origin,
            state: taskStatus(t).state,
            started: t.started,
            finished: t.finished,
          })),
        ],
      }
    if (!["wait", "status", "cancel"].includes(String(action)))
      throw new Error("Expected list, status, wait or cancel.")
    const job = jobs.get(String(params.id))
    const render = renders.find((t) => t.id === params.id)
    const until = Date.now() + 1000 * Math.min(60, Math.max(0, wait))
    if (render) {
      if (action === "cancel") return cancelTask(render)
      return action === "wait" ? waitTask(render, until, signal) : taskStatus(render)
    }
    if (!job || job.owner !== owner) throw new Error("Unknown Blender job.")
    if (action === "cancel" && !job.finished) {
      job.state = "cancelling"
      job.controller.abort()
    }
    if (action === "wait" && !job.finished) {
      const timer = new AbortController()
      try {
        await Promise.race([
          job.done,
          delay(Math.max(0, until - Date.now()), undefined, {
            signal: AbortSignal.any([signal, timer.signal]),
            ref: false,
          }),
        ])
      } finally {
        timer.abort()
      }
    }
    return { ...summary(job), result: job.result }
  }
  return {
    start,
    control,
    async close() {
      for (const job of jobs.values()) if (!job.finished) job.controller.abort()
      await Promise.all([...jobs.values()].map((j) => j.done))
      jobs.clear()
    },
  }
}
