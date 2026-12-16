import type { AttachmentStorage } from "./attachments.ts"
import { isRendering, listTasks } from "./tasks.ts"

// All conversations and Locations in this OpenCode daemon share the same slots.
const shared = globalThis as { __ocBlenderLoad?: { workers: number; launches: number } }
shared.__ocBlenderLoad ??= { workers: 0, launches: 0 }
const load = shared.__ocBlenderLoad
const ceiling = (key: string, fallback: number) => {
  const n = Number(process.env[key])
  return Number.isInteger(n) && n > 0 ? n : fallback
}
const workers = ceiling("NEURALNOMADS_BLENDER_MAX_WORKERS", 4)
const renders = ceiling("NEURALNOMADS_BLENDER_MAX_RENDERS", 2)
export function resources() {
  const rendering = listTasks().filter(isRendering).length
  return { workers: load.workers, max_workers: workers, renders: rendering + load.launches, max_renders: renders }
}
export function reserveWorker(replacing = false) {
  if (!replacing && load.workers >= workers)
    throw new Error("Blender worker limit reached. Suspend or stop an idle instance.")
  load.workers++
  let released = false
  return () => {
    if (!released) {
      released = true
      load.workers--
    }
  }
}
export async function renderSlot<T>(fn: () => Promise<T>) {
  if (resources().renders >= renders) throw new Error("Render capacity reached. Wait for a job to finish.")
  load.launches++
  try {
    return await fn()
  } finally {
    load.launches--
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
