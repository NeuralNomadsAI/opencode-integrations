import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import type { AttachmentStorage } from "./attachments.ts"
import { isRendering, listTasks } from "./tasks.ts"

// All conversations and Locations in this OpenCode daemon share the same slots.
type Lease = {
  id: string
  owner?: string
  directory?: string
  phase: "starting" | "ready" | "stopping"
  updated: number
  rendering?: boolean
  frame?: number
  exited?: () => boolean
}
type Pool = { leases: Set<Lease>; queue: Set<() => void>; renderQueue: Set<string>; service: string }
const shared = globalThis as { __ocBlenderLoad?: { workers: number; launches: number }; __ocBlenderPool?: Pool }
shared.__ocBlenderLoad ??= { workers: 0, launches: 0 }
const load = shared.__ocBlenderLoad
shared.__ocBlenderPool ??= {
  leases: new Set<Lease>(),
  queue: new Set<() => void>(),
  renderQueue: new Set<string>(),
  service: randomUUID(),
}
const pool = shared.__ocBlenderPool
const ceiling = (key: string, fallback: number) => {
  const n = Number(process.env[key])
  return Number.isInteger(n) && n > 0 ? n : fallback
}
const workers = ceiling("NEURALNOMADS_BLENDER_MAX_WORKERS", 4)
const renders = ceiling("NEURALNOMADS_BLENDER_MAX_RENDERS", 2)
function release(lease: Lease) {
  if (!pool.leases.delete(lease)) return
  load.workers--
  pool.queue.values().next().value?.()
}

// Only a confirmed exit of the exact ChildProcess can reclaim a missed close.
// Blender's main thread may be silent throughout an entire render.
function reconcile() {
  for (const lease of pool.leases) if (lease.exited?.()) release(lease)
}

export function resources(owner?: string) {
  reconcile()
  const rendering = listTasks().filter(isRendering).length
  const at = Date.now()
  const slots = [...pool.leases].map((l) => ({
    id: l.id,
    phase: l.phase,
    local: !!owner && l.owner === owner,
    rendering: !!l.rendering,
    updated: l.updated,
    silent: at - l.updated > 60000,
  }))
  return {
    scope: "daemon",
    service: pool.service,
    at,
    workers: load.workers,
    max_workers: workers,
    slots,
    untracked_workers: load.workers - slots.length,
    waiting: pool.queue.size,
    renders: rendering + load.launches,
    max_renders: renders,
    render_launches: load.launches,
    waiting_renders: pool.renderQueue.size,
    render_waiting_here: !!owner && pool.renderQueue.has(owner),
    worker_renders: slots.filter((s) => s.rendering).length,
  }
}
export function workerRenders(directory: string, owner: string) {
  return [...pool.leases]
    .filter((l) => l.directory === directory && l.rendering)
    .map((l) => ({ slot: l.id, local: l.owner === owner, frame: l.frame }))
}
export function reserveWorker(owner?: string) {
  reconcile()
  return allocate(owner)
}
function allocate(owner?: string) {
  if (load.workers >= workers) throw new Error("Blender worker limit reached. See hosts(resources) for daemon slots.")
  const lease: Lease = { id: randomUUID(), owner, phase: "starting", updated: Date.now() }
  pool.leases.add(lease)
  load.workers++
  return Object.assign(() => release(lease), { lease })
}

export function acquireWorker(
  owner: string,
  signal: AbortSignal,
  timeout = ceiling("NEURALNOMADS_BLENDER_WAIT_MS", 60000),
  onWait?: () => () => void,
) {
  return new Promise<ReturnType<typeof reserveWorker>>((resolve, reject) => {
    signal.throwIfAborted()
    reconcile()
    if (load.workers < workers) return resolve(reserveWorker(owner))
    if (pool.queue.size >= 64) throw new Error("Blender capacity queue full.")
    const leave = onWait?.()
    if (signal.aborted) {
      leave?.()
      signal.throwIfAborted()
    }
    function finish(error?: unknown) {
      if (!pool.queue.delete(wake)) return
      clearTimeout(timer)
      clearInterval(check)
      signal.removeEventListener("abort", cancel)
      leave?.()
      if (error !== undefined) reject(error)
      else resolve(allocate(owner))
    }
    function wake() {
      if (load.workers < workers) finish()
    }
    const cancel = () => finish(signal.reason ?? new Error("Cancelled."))
    const timer = setTimeout(
      () =>
        finish(
          new Error(
            `Blender capacity timeout after ${timeout} ms (${load.workers}/${workers} daemon workers). Check hosts(resources).`,
          ),
        ),
      timeout,
    )
    // Older plugin instances can release an anonymous slot without signalling us.
    const check = setInterval(() => {
      reconcile()
      if (pool.queue.values().next().value === wake) wake()
    }, 1000)
    pool.queue.add(wake)
    signal.addEventListener("abort", cancel, { once: true })
  })
}
export async function renderSlot<T>(
  fn: (transfer: () => void) => Promise<T>,
  wait?: { owner: string; signal: AbortSignal },
) {
  wait?.signal.throwIfAborted()
  if ((wait && pool.renderQueue.size) || resources().renders >= renders) {
    if (!wait) throw new Error("Render capacity reached. Wait for a job to finish.")
    const { owner, signal } = wait
    if (pool.renderQueue.has(owner) || pool.renderQueue.size >= 64)
      throw new Error("Render queue full or already waiting.")
    pool.renderQueue.add(owner)
    const until = Date.now() + ceiling("NEURALNOMADS_BLENDER_WAIT_MS", 60000)
    try {
      // Isolated renders can finish in another process without an exit event here.
      let backoff = 100
      while (pool.renderQueue.values().next().value !== owner || resources().renders >= renders) {
        await delay(Math.min(backoff, until - Date.now()), undefined, { signal })
        if (Date.now() >= until) throw new Error("Blender render capacity timeout.")
        backoff = Math.min(1000, backoff * 2)
      }
    } finally {
      pool.renderQueue.delete(owner)
    }
  }
  load.launches++
  let transferred = false
  try {
    return await fn(() => {
      if (!transferred) load.launches--
      transferred = true
    })
  } finally {
    if (!transferred) load.launches--
  }
}

type Budget = {
  until?: number
  memory_mb?: number
  renders?: number
  frames?: number
  pixel_samples?: number
  maximum?: Partial<Record<"seconds" | "renders" | "frames" | "pixel_samples", number>>
}
export function budgets(storage?: AttachmentStorage) {
  const all = new Map<string, Budget>()
  const managed = new Set<string>()
  const loaded = new Set<string>()
  const keyFor = (id: string) => `panel-budget/${id}`
  async function load(id: string) {
    if (loaded.has(id)) return
    const saved = await storage?.get(keyFor(id))
    if (loaded.has(id)) return
    if (saved && typeof saved === "object") {
      all.set(id, { ...(saved as Budget) })
      managed.add(id)
    }
    loaded.add(id)
  }
  function status(id: string) {
    const b = all.get(id)
    return {
      active: !!b,
      ...b,
      ...(managed.has(id) ? { panel: true } : {}),
      remaining_s: b?.until ? Math.max(0, (b.until - Date.now()) / 1000) : undefined,
    }
  }
  function parse(params: Record<string, unknown>, base?: Budget) {
    const b: Budget = { ...base }
    for (const key of ["seconds", "memory_mb", "renders", "frames", "pixel_samples"] as const) {
      if (params[key] === undefined) continue
      if (base && params[key] === null) {
        delete b[key === "seconds" ? "until" : key]
        continue
      }
      const n = Number(params[key])
      if (
        !Number.isSafeInteger(n) ||
        n < 1 ||
        (key === "seconds" && n > 604800) ||
        (key === "memory_mb" && (n < 64 || n > 1048576))
      )
        throw new Error(`Invalid production budget: ${key}`)
      if (key === "seconds") b.until = Date.now() + 1000 * n
      else b[key] = n
    }
    return b
  }
  async function panel(id: string, params: Record<string, unknown>) {
    if (params.enabled === false) {
      await storage?.remove(keyFor(id))
      managed.delete(id)
      all.delete(id)
    } else {
      const b = parse(params, all.get(id) ?? {})
      if (params.memory_mo === null) delete b.memory_mb
      else if (params.memory_mo !== undefined) {
        const mo = Number(params.memory_mo)
        if (!Number.isSafeInteger(mo) || mo < 68 || mo > 1099511)
          throw new Error("Invalid production budget: memory_mo")
        b.memory_mb = (mo * 1000000) / 1048576
      }
      const maximum = { ...b.maximum }
      for (const key of ["seconds", "renders", "frames", "pixel_samples"] as const) {
        if (params[key] === null) delete maximum[key]
        else if (params[key] !== undefined) maximum[key] = Number(params[key])
      }
      b.maximum = maximum
      await storage?.set(keyFor(id), b as never)
      all.set(id, b)
      managed.add(id)
    }
  }
  function set(id: string, params: Record<string, unknown>) {
    if (managed.has(id) && Object.keys(params).length)
      throw new Error("Budget managed in the Blender panel. Change the limits there.")
    if (params.reset === true) all.delete(id)
    else {
      const b = parse(params)
      if (Object.keys(b).length) all.set(id, b)
    }
    return status(id)
  }
  function remaining(id: string) {
    const b = status(id)
    if (b.remaining_s === 0) throw new Error("Production deadline reached. Review the budget before continuing.")
    return b
  }
  function spend(id: string, count: number, frames: number, work: number) {
    const b = all.get(id)
    if (!b) return
    if (b.renders !== undefined) b.renders = Math.max(0, b.renders - count)
    if (b.frames !== undefined) b.frames = Math.max(0, b.frames - frames)
    if (b.pixel_samples !== undefined) b.pixel_samples = Math.max(0, b.pixel_samples - work)
    if (managed.has(id)) return storage?.set(keyFor(id), { ...b } as never)
  }
  return { status, set, remaining, spend, load, panel }
}
