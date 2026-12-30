import { createHmac, randomUUID } from "node:crypto"
import { constants, rmSync } from "node:fs"
import { appendFile, copyFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

import { type AttachmentStorage, createAttachments } from "./attachments.ts"
import { protectFiles } from "./file-guard.ts"
import { blenderBinary, launchHeadless } from "./headless.ts"
import {
  createHostSession,
  createSessionBindings,
  type HostSession,
  type HostSessionOptions,
  type IntegrationMarker,
  type NativeSessionReader,
  requestHost,
} from "./kit.ts"
import { label, production } from "./production.ts"
import { programCode } from "./programs.ts"
import { recovery } from "./recovery.ts"
import { acquireWorker, budgets, resources, workerRenders } from "./resources.ts"
import { cancelTask, isRendering, listTasks, panelTaskStatus, type RenderTask, taskStatus } from "./tasks.ts"

type Instance = {
  number: number
  identity: string
  generation: string
  recovery?: ReturnType<typeof recovery>
  captured?: string
  recovered?: string
  recoveryStats?: object
  sleeping?: { file: string; id: string }
  idle?: number
  timer?: ReturnType<typeof setTimeout>
  sceneKey?: { token: string; revision: number; frame: number }
  streaming?: boolean
  streamID?: string
  remoteFrame?: Instance["preview"]
  remoteJob?: Promise<string>
  drawing?: boolean
  sentView?: number
  name: string
  checkpoints: { id: string; file: string }[]
  worker: ReturnType<typeof launchHeadless>
  host: HostSession
  selected: boolean
  preview?: { width: number; height: number; frame_seq: number; data_base64: string; mime: string }
  views?: Map<string, NonNullable<Instance["preview"]>>
  previewError?: string
  orbit?: { yaw: number; pitch: number; zoom: number }
  rendering?: boolean
  snapshot?: string
}

// Private offers never enter the shared interactive registry or its persistent attachment store.
export function createWorkspace(
  marker: IntegrationMarker,
  executable: string | undefined,
  reader: NativeSessionReader,
  defaults: HostSessionOptions,
  interactive: HostSession,
  storage?: AttachmentStorage,
) {
  const instances = new Map<string, Instance>()
  // The agent keeps its binding. A different panel view is adopted at the next prompt.
  const views = new Map<string, Instance>()
  const viewed = (id: string) => views.get(id) ?? instances.get(id)
  const panelBusy = new Set<string>()
  const panelWaiters = new Map<string, Set<() => void>>()
  const pendingStops = new Set<Instance>()
  const serials = new Map<string, number>()
  const desktopSalt = randomUUID()
  function display(id: string, item: Instance) {
    const file = item.worker.status().file
    if (!file) return `Untitled · ${item.number}`
    if ((pools.get(id)?.size ?? 0) < 2) return basename(file)
    const name = basename(file)
    const folder = basename(dirname(file))
    let duplicate = false
    for (const other of pools.get(id)?.values() ?? []) {
      if (other === item) continue
      const path = other.worker.status().file
      if (!path || basename(path).toLowerCase() !== name.toLowerCase()) continue
      if (basename(dirname(path)).toLowerCase() === folder.toLowerCase()) return `${name} · ${folder} · ${item.number}`
      duplicate = true
    }
    return duplicate ? `${name} · ${folder}` : name
  }
  function origin(id: string, item = instances.get(id)) {
    if (item?.selected) return { instanceID: item.generation, label: display(id, item), name: item.name }
    const key = identity(id)
    if (!key) return
    // Re-selecting the same desktop document must recover its task IDs without exposing the binding.
    const instanceID = createHmac("sha256", desktopSalt).update(key).digest("hex").slice(0, 32)
    return { instanceID, label: interactive.attachedTo(id)?.label ?? "Blender" }
  }
  const pins = new Map<string, string>()
  const lost = new Set<string>()
  const pendingChoice = new Map<string, string>()
  function panelChoice(id: string) {
    const key = views.get(id)?.generation ?? identity(id)
    if (key) pendingChoice.set(id, key)
  }
  function identity(id: string) {
    const item = instances.get(id)
    if (item?.selected) return item.identity
    const binding = defaults.registry.binding(id)
    return binding ? `${binding.offerID}:${binding.scriptHandle}` : undefined
  }
  function pin(id: string) {
    const key = identity(id)
    if (key) {
      pins.set(id, key)
      lost.delete(id)
      if (!views.has(id)) pendingChoice.delete(id)
    }
  }
  function guard(id: string) {
    const key = pins.get(id)
    if (lost.has(id) || (key && key !== identity(id))) {
      const diagnostic = key && !identity(id) ? interactive.goneFor(id) : null
      throw new Error(
        `${diagnostic ? `${diagnostic} ` : ""}Blender target changed or closed. Select the intended instance explicitly and read blender_context before editing.`,
      )
    }
    if (!key) pin(id)
  }
  function forgetTarget(id: string) {
    pins.delete(id)
    pendingChoice.delete(id)
    lost.add(id)
  }
  function fence(id: string) {
    const key = identity(id)
    const worker = instances.get(id)?.worker
    return () => {
      if (key !== identity(id) || worker !== instances.get(id)?.worker)
        throw new Error("Blender target changed during the operation. Read blender_context again.")
    }
  }
  const budget = budgets(storage)
  const pools = new Map<string, Map<string, Instance>>()
  const board = production(reader.location.directory)
  const journalRoot = join(reader.location.directory, ".private", "blender-history")
  const journalFile = (id: string) => join(journalRoot, `${encodeURIComponent(id)}.jsonl`)
  async function record(id: string, action: string, details: object = {}, item = instances.get(id)) {
    if (!item?.selected) return
    const { revision, file, frame } = item.worker.status()
    try {
      await mkdir(journalRoot, { recursive: true })
      await appendFile(
        journalFile(id),
        `${JSON.stringify({ at: new Date().toISOString(), ...origin(id, item), file, frame, revision, action, ...details })}\n`,
      )
    } catch {
      item.previewError = "Cannot write Blender iteration journal."
    }
  }
  const factorySessions = new Set<string>()
  const renderModes = new Map<string, "auto" | "scene">()
  async function renderMode(id: string) {
    if (!renderModes.has(id)) {
      const saved = await storage?.get(`render-mode/${id}`)
      if (!renderModes.has(id)) renderModes.set(id, saved === "scene" ? "scene" : "auto")
    }
    return renderModes.get(id) ?? "auto"
  }
  const renders = new Map<string, RenderTask[]>()
  const watchers = new Map<string, ReturnType<typeof setInterval>>()
  const switching = new Set<string>()
  const active = new Map<string, number>()
  // Only private reads may hand their slot to another read. No polling, write retries or global lock.
  type Reader = { resume: () => void; cancel: () => void }
  const readers = new Map<string, Set<Reader>>()
  function enqueue(queue: Set<Reader>, signal: AbortSignal) {
    if (queue.size >= 32) throw new Error("Too many pending Blender reads (32).")
    return new Promise<void>((resolve, reject) => {
      function finish() {
        queue.delete(reader)
        signal.removeEventListener("abort", cancel)
      }
      function cancel() {
        finish()
        reject(signal.reason ?? new Error("Blender workspace closed."))
      }
      const reader = {
        resume: () => {
          finish()
          resolve()
        },
        cancel,
      }
      queue.add(reader)
      signal.addEventListener("abort", cancel, { once: true })
    })
  }
  const deferredViews = new Set<string>()
  let emit = (_sessionID: string) => {}
  let disposed = false
  const shutdown = new AbortController()
  const waiting = new Map<string, number>()
  function enterQueue(id: string, subscribe?: () => () => void) {
    const off = subscribe?.()
    const count = waiting.get(id) ?? 0
    waiting.set(id, count + 1)
    if (!count) emit(id)
    return () => {
      off?.()
      const remaining = (waiting.get(id) ?? 1) - 1
      if (remaining) waiting.set(id, remaining)
      else {
        waiting.delete(id)
        emit(id)
      }
    }
  }
  // The host panel only consumes events for its own conversation. Invalidate
  // recent readers too, so a mission child can render while its parent watches.
  const panels = new Map<string, number>()
  let hadActivity = false
  const refreshPanels = setInterval(() => {
    if (!panels.size) return
    const directory = reader.location.directory
    const activity =
      waiting.size > 0 ||
      workerRenders(directory, "").length > 0 ||
      listTasks().some((t) => t.directory === directory && (!t.finished || Date.now() - t.finished < 30000))
    for (const [id, seen] of panels) {
      if (Date.now() - seen > 30000) panels.delete(id)
      else if (activity || hadActivity || defaults.registry.binding(id) || Date.now() - seen >= 10000) emit(id)
    }
    hadActivity = activity
  }, 2000)
  refreshPanels.unref()

  async function panelProgress(id: string) {
    const directory = reader.location.directory
    const binding = defaults.registry.binding(id)
    let desktopFrame: number | undefined
    if (binding?.methods.includes("status")) {
      const report = (await requestHost(binding.endpoint, "status", {}, { timeoutMs: 750 }).catch(() => undefined)) as
        | { render_frame?: number }
        | undefined
      if (defaults.registry.binding(id)?.offerID === binding.offerID && Number.isSafeInteger(report?.render_frame))
        desktopFrame = report?.render_frame
    }
    const renderJobs = listTasks()
      .filter((t) => t.directory === directory && (!t.finished || Date.now() - t.finished < 30000))
      .map((task) => {
        const r = panelTaskStatus(task)
        const local = task.owner === id
        return {
          task: r.task,
          local,
          state: r.state,
          frames: r.frames,
          samples: r.samples,
          elapsed: r.elapsed_s,
          remaining: r.remaining_s,
          ...(local
            ? {
                origin: task.origin,
                output: task.output,
                error: r.error,
                cancellable: !task.finished && watchers.has(task.id) && !task.persistent,
              }
            : {}),
        }
      })
    return { renderJobs, workerRenders: workerRenders(directory, id), desktopFrame }
  }
  function capacity(id: string) {
    const offers = defaults.registry.hosts().offers
    return {
      ...resources(id),
      waiting_here: waiting.has(id),
      desktop: {
        offered: offers.length,
        compatible: offers.filter((o) => o.protocol === "ok").length,
        attached: !!defaults.registry.binding(id),
      },
    }
  }

  function readStatus(id: string, panel = false) {
    const instance = panel ? viewed(id) : instances.get(id)
    const jobs = renders.get(id)
    const task = jobs?.at(-1)
    const progress = task && (panel ? panelTaskStatus(task) : taskStatus(task))
    return {
      mode: instance?.selected ? "headless" : "interactive",
      scope: "conversation",
      useUserSettings: !factorySessions.has(id),
      renderMode: renderModes.get(id) ?? "auto",
      interactive: interactive.attachedTo(id),
      worker: instance?.worker.status(),
      recovery: instance?.recovery
        ? { enabled: true, restored: instance.recovered, ...instance.recoveryStats }
        : undefined,
      budget: budget.status(id),
      idleSeconds: instance?.idle,
      suspended: instance?.sleeping?.file,
      name: instance?.name,
      label: instance && display(id, instance),
      agent: lost.has(id) ? undefined : origin(id),
      view: views.has(id) ? origin(id, viewed(id)) : undefined,
      instanceID: instance?.generation,
      workers: [...(pools.get(id)?.values() ?? [])].map((item) => {
        const { pid, phase, file, dirty, profile } = item.worker.status()
        return {
          name: item.name,
          label: display(id, item),
          instanceID: item.generation,
          slot: item.worker.status().slot,
          pid,
          phase,
          file,
          dirty,
          profile,
        }
      }),
      checkpoints: instance?.checkpoints,
      jobs: jobs
        ?.filter((t) => !t.finished)
        .map((t) => ({
          task: t.id,
          origin: t.origin,
          state: (panel ? panelTaskStatus(t) : taskStatus(t)).state,
          output: t.output,
        })),
      preview: instance?.preview?.frame_seq,
      aspect: instance?.preview && instance.preview.width / instance.preview.height,
      orbit: instance?.orbit,
      previewError: instance?.previewError,
      rendering: instance?.rendering || instance?.worker.status().rendering,
      viewPending: deferredViews.has(id) && instance === instances.get(id),
      snapshot: instance?.snapshot,
      render: progress && {
        origin: task?.origin,
        task: progress.task,
        state: progress.state,
        frames: progress.frames,
        output: progress.output,
        elapsed: progress.elapsed_s,
        remaining: progress.remaining_s,
        error: progress.error,
        settings: progress.settings,
      },
    }
  }

  async function launch(
    id: string,
    name: string,
    file: string | undefined,
    factory: boolean,
    panel = false,
    old?: Instance,
    signal?: AbortSignal,
    expected?: () => void,
    admission?: { replacement?: NonNullable<Instance["sleeping"]>; onWait?: () => () => void },
  ) {
    if (disposed || pools.get(id)?.get(name) !== old) throw new Error("Blender target changed before launch.")
    const executablePath = blenderBinary(executable)
    const cancel = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal
    const replacement = admission?.replacement
    const release =
      old && replacement
        ? await old.worker.stopForReplacement()
        : await acquireWorker(id, cancel, undefined, () => enterQueue(id, admission?.onWait))
    if (old && replacement) old.sleeping = replacement
    let worker: ReturnType<typeof launchHeadless>
    try {
      const owner = await defaults.bindings.snapshot(id, cancel)
      cancel.throwIfAborted()
      if (!owner) throw new Error("Cannot verify conversation ownership.")
      expected?.()
      if (pools.get(id)?.get(name) !== old) throw new Error("Blender target changed while waiting for capacity.")
      release.lease.directory = reader.location.directory
      worker = launchHeadless(marker, executablePath, file, () => emit(id), factory, release)
    } catch (error) {
      release()
      throw error
    }
    const registry = worker.registry
    const bindings = createSessionBindings(registry, reader)
    const attachments = createAttachments({ registry, owns: bindings.snapshot })
    const host = createHostSession({ ...defaults, registry, bindings, attachments })
    try {
      await worker.ready
      cancel.throwIfAborted()
      const offer = registry.hosts().offers[0]
      if (!offer || (await bindings.attach(offer.offerID, id)).outcome !== "attached")
        throw new Error("Cannot bind this background Blender to the conversation.")
      cancel.throwIfAborted()
      const next: Instance = {
        number: old?.number ?? (serials.get(id) ?? 0) + 1,
        identity: old?.identity ?? randomUUID(),
        generation: randomUUID(),
        name,
        worker,
        host,
        selected: true,
        checkpoints: [],
      }
      const pool = pools.get(id) ?? new Map<string, Instance>()
      if (disposed) throw new Error("Workspace closed.")
      if (pool.get(name) !== old) throw new Error("Blender target changed during launch.")
      pool.set(name, next)
      if (!old) serials.set(id, next.number)
      pools.set(id, pool)
      if (old) {
        if (instances.get(id) === old) instances.set(id, next)
        if (views.get(id) === old) views.set(id, next)
      } else if (panel && (instances.has(id) || identity(id))) views.set(id, next)
      else instances.set(id, next)
      return next
    } catch (error) {
      await worker.stop()
      throw error
    }
  }

  async function diskVersion(item: Instance, path: string, revision?: number): Promise<string> {
    return JSON.parse(await item.worker.viewport({ internal: "disk_version", path, revision }))
  }

  async function saveCheckpoint(item: Instance, path: string) {
    await mkdir(dirname(path), { recursive: true })
    const saved = JSON.parse(await item.worker.viewport({ internal: "checkpoint", path }))
    if (saved?.saved !== path) throw new Error("Snapshot not saved at the requested path.")
  }
  async function checkpoint(item: Instance, folder = "blender-snapshots") {
    const key = randomUUID()
    const path = join(reader.location.directory, ".private", folder, `${key}.blend`)
    await saveCheckpoint(item, path)
    return { id: key, file: path }
  }

  function stamp(item: Instance) {
    const s = item.worker.status()
    return JSON.stringify([s.pid, s.file, s.revision, s.frame, s.dirty])
  }
  async function capture(item: Instance) {
    const store = item.recovery
    if (!store) return
    await item.worker.refresh()
    const state = item.worker.status()
    if (state.playing) throw new Error("Pause playback to capture a recovery checkpoint.")
    if (!state.extensionsRunning && item.captured === stamp(item)) return
    const path = join(store.root, `${randomUUID()}.blend`)
    try {
      await saveCheckpoint(item, path)
      const { blocks, ...info } = await store.capture(path, state.frame ?? 0, state.profile === "factory")
      item.recoveryStats = { ...info, blocks: blocks.length }
      item.captured = stamp(item)
    } finally {
      rmSync(path, { force: true })
    }
  }
  async function restart(id: string, item: Instance, signal?: AbortSignal) {
    if (!item.recovery) throw new Error("Blender closed. Restart or restore a saved scene.")
    const point = await item.recovery.restore()
    const next = await launch(id, item.name, point.file, point.factory, false, item, signal)
    next.recovery = item.recovery
    next.recovered = point.file
    next.idle = item.idle
    next.checkpoints = item.checkpoints
    await record(id, "automatic_recovery", { path: point.file })
    return next
  }

  async function restore(
    id: string,
    item: Instance,
    point: { id: string; file: string },
    signal?: AbortSignal,
    fallback = point,
  ) {
    // Keep // relative textures and library links relative to the snapshot.
    const path = join(dirname(point.file), `Blender-restored-${randomUUID()}.blend`)
    await copyFile(point.file, path, constants.COPYFILE_EXCL)
    let next: Instance
    try {
      // A restore replaces this exact private worker. Keep its slot at the
      // limit and wait for the old process to close before starting the new one.
      const { workers, max_workers } = resources()
      const replace = workers >= max_workers && item.worker.status().phase === "ready"
      if (replace) {
        if (!(await defaults.bindings.snapshot(id, signal))) throw new Error("Cannot verify conversation ownership.")
        if (item.streaming || pendingStops.has(item)) await stopStream(item)
        await item.worker.refresh()
        signal?.throwIfAborted()
        const state = item.worker.status()
        if (
          disposed ||
          pools.get(id)?.get(item.name) !== item ||
          state.phase !== "ready" ||
          state.rendering ||
          item.rendering ||
          item.drawing ||
          renders.get(id)?.some((t) => t.persistent && t.origin?.instanceID === item.generation && isRendering(t))
        )
          throw new Error("Cannot replace a busy Blender at capacity. Recovery snapshot retained.")
      }
      next = await launch(
        id,
        item.name,
        path,
        item.worker.status().profile === "factory",
        false,
        item,
        signal,
        undefined,
        { replacement: replace ? fallback : undefined },
      )
    } catch (error) {
      rmSync(path, { force: true })
      throw error
    }
    next.checkpoints = item.checkpoints
    next.snapshot = item.snapshot
    next.recovery = item.recovery
    next.idle = item.idle
    clearTimeout(item.timer)
    await item.worker.stop(true)
    emit(id)
    return path
  }

  function arm(id: string) {
    const item = instances.get(id)
    if (!item) return
    clearTimeout(item.timer)
    if (!item.idle || item.sleeping || disposed || !item.selected) return
    item.timer = setTimeout(async () => {
      if (instances.get(id) !== item || disposed) return
      if (
        active.has(id) ||
        switching.has(id) ||
        panelBusy.has(id) ||
        item.rendering ||
        item.worker.status().rendering ||
        renders.get(id)?.some((t) => t.origin?.instanceID === item.generation && watchers.has(t.id))
      )
        return arm(id)
      switching.add(id)
      try {
        await item.worker.refresh()
        const state = item.worker.status()
        if (state.playing || state.viewport || state.extensionsRunning) return
        const point = await checkpoint(item)
        item.checkpoints.push(point)
        await record(id, "suspend", { path: point.file })
        item.sleeping = point
        await item.worker.stop(true)
      } catch (error) {
        item.previewError = String(error)
      } finally {
        switching.delete(id)
        arm(id)
        emit(id)
      }
    }, item.idle * 1000)
    item.timer.unref()
  }

  const waking = new WeakMap<Instance, Promise<Instance>>()
  async function wake(id: string, item: Instance, signal?: AbortSignal) {
    const point = item.sleeping
    if (!point) return item
    const pending = waking.get(item)
    if (pending) return pending
    if (pools.get(id)?.get(item.name) !== item) throw new Error("Blender target changed before resume.")
    const resume = async () => {
      await restore(id, item, point, signal)
      const resumed = pools.get(id)?.get(item.name)
      if (!resumed || resumed.identity !== item.identity) throw new Error("Blender target changed during resume.")
      await record(id, "wake", { source: point.file }, resumed)
      return resumed
    }
    const task = resume().finally(() => waking.delete(item))
    waking.set(item, task)
    return task
  }

  // Only fixed plugin programs run from the panel. No panel-supplied Python or output paths.
  async function program(id: string, instance: Instance, name: "verify" | "save" | "health", params: object) {
    const binding = instance.worker.registry.binding(id)
    if (!binding || !instance.selected) throw new Error("Resume the headless scene first.")
    const result = (await requestHost(
      binding.endpoint,
      "execute_code",
      {
        script_handle: binding.scriptHandle,
        code: programCode(name, params),
        read_only: true,
      },
      { timeoutMs: 120000 },
    )) as {
      status: string
      message?: string
      result?: {
        image_base64?: string
        saved?: string
        files?: { path: string; exists: boolean }[]
        files_truncated?: boolean
      }
    }
    if (result.status === "failed") throw new Error(result.message ?? "Blender operation failed.")
    return result.result
  }

  async function preview(id: string, instance: Instance, orbit?: Instance["orbit"], detailed = false) {
    instance.rendering = true
    instance.previewError = undefined
    try {
      if (!instance.selected) throw new Error("Resume the headless scene first.")
      const { revision, frame, file } = instance.worker.status()
      const key = JSON.stringify([file, revision, frame, orbit])
      instance.views ??= new Map()
      const views = instance.views
      const cached = views.get(key)
      if (!detailed && cached) {
        instance.orbit = orbit
        instance.preview = { ...cached, frame_seq: Date.now() }
        return
      }
      const data = detailed
        ? (await program(id, instance, "verify", { size: 480, render: true }))?.image_base64
        : await instance.worker.viewport(orbit ?? { camera: true })
      if (!data) throw new Error("No preview returned. Check the scene camera.")
      const png = Buffer.from(data, "base64")
      instance.orbit = orbit
      instance.preview = {
        width: png.readUInt32BE(16),
        height: png.readUInt32BE(20),
        frame_seq: Date.now(),
        mime: "image/png",
        data_base64: data,
      }
      if (!detailed) {
        const oldest = views.keys().next().value
        if (views.size >= 6 && oldest !== undefined) views.delete(oldest)
        views.set(key, instance.preview)
      }
    } catch (error) {
      instance.previewError = error instanceof Error ? error.message : "Preview unavailable."
    } finally {
      instance.rendering = false
      emit(id)
    }
  }

  function follow(id: string, task: RenderTask) {
    if (disposed || watchers.has(task.id)) return
    const jobs = renders.get(id) ?? []
    for (const old of jobs) {
      if (!old.finished) continue
      clearInterval(watchers.get(old.id))
      watchers.delete(old.id)
    }
    renders.set(id, [...jobs.filter((job) => !job.finished), task])
    emit(id)
    const timer = setInterval(() => {
      if (!isRendering(task)) {
        clearInterval(timer)
        watchers.delete(task.id)
      }
      emit(id)
    }, 2000)
    timer.unref()
    watchers.set(task.id, timer)
  }

  async function stopStream(item: Instance, defer = false) {
    if (defer) pendingStops.add(item)
    else {
      await item.worker.viewport({ stream: false })
      pendingStops.delete(item)
    }
    item.streaming = false
    item.remoteJob = undefined
    item.streamID = undefined
    item.remoteFrame = undefined
  }

  async function control(
    id: string,
    action: string,
    file?: string,
    discard = false,
    taskID?: string,
    input?: unknown,
    signal?: AbortSignal,
    close?: "save_close" | "discard_close",
    expected?: () => void,
    panel = false,
    onWait?: () => () => void,
  ) {
    const status = (key: string) => readStatus(key, panel)
    const current = () => (panel ? viewed(id) : instances.get(id))
    const initial = current()
    if (!(await defaults.bindings.snapshot(id)) || disposed) throw new Error("Cannot verify conversation ownership.")
    await renderMode(id)
    if (action !== "remote_frame" && action !== "remote_view") await budget.load(id)
    if (action === "status") {
      const state = status(id)
      // A paused panel waits for the unlock event rather than retrying in a
      // tight loop while another panel action or idle check owns admission.
      if (panel && (switching.has(id) || panelBusy.has(id))) state.viewPending = true
      return { ...state, capacity: capacity(id) }
    }
    if (action === "history") {
      const path = journalFile(id)
      const log = await readFile(path, "utf8").catch((e) => {
        if (e.code === "ENOENT") return ""
        throw e
      })
      return {
        path,
        entries: log
          .trim()
          .split("\n")
          .filter(Boolean)
          .slice(-50)
          .map((line) => JSON.parse(line)),
      }
    }
    const args = (input ?? {}) as Record<string, unknown>
    if (action === "resources") return capacity(id)
    if (["board", "wait", "comment", "assign", "approve", "reject", "plan", "claim", "release"].includes(action)) {
      if (
        args.assignee !== undefined &&
        (typeof args.assignee !== "string" || !(await defaults.bindings.snapshot(args.assignee)))
      )
        throw new Error("Cannot verify assignee in this project.")
      return board(id, action, args, undefined, signal)
    }
    if (action === "cancel") {
      const task = renders.get(id)?.find((job) => job.id === taskID)
      if (!task || task.persistent || !watchers.has(task.id)) throw new Error("No matching render.")
      cancelTask(task)
      emit(id)
      return status(id)
    }
    if (panel && initial !== current()) throw new Error("The selected Blender instance has changed. Refresh the panel.")
    const choosing = panel && ["select", "start", "start_factory"].includes(action)
    const separate = panel && (choosing || current() !== instances.get(id))
    const remote = action === "remote_view" || action === "remote_frame"
    if (remote && ((active.has(id) && !separate) || switching.has(id) || panelBusy.has(id) || current()?.rendering)) {
      const item = current()
      if (!item?.streaming || item.streamID !== args.streamID) return { status: "unavailable" }
      if (!separate && active.has(id)) deferredViews.add(id)
      if (action === "remote_view") return { status: "paused", accepted: args.resume === true }
      // Rune's binary transport only forwards dimensions and frame_seq.
      // Live.broadcast numbers real frames from 1. Zero means no dispatch.
      return item.remoteFrame ? { ...item.remoteFrame, frame_seq: 0 } : { status: "unavailable" }
    }
    if (switching.has(id) || panelBusy.has(id) || (!separate && active.has(id)) || (!choosing && current()?.rendering))
      throw new Error("Wait for the current Blender operation to finish.")
    expected?.()
    signal?.throwIfAborted()
    if (args.expectedInstance !== undefined && args.expectedInstance !== current()?.generation)
      throw new Error("The selected Blender instance has changed. Refresh the panel.")
    // A draw owns the worker slot, not the conversation. Its RPC can return
    // "preparing" before the draw finishes. An admitted edit drains it below.
    const lock = remote ? undefined : separate ? panelBusy : switching
    lock?.add(id)
    try {
      let existing = current()
      if (
        existing?.selected &&
        existing.recovery &&
        !existing.sleeping &&
        existing.worker.status().phase === "closed" &&
        action === "resume"
      ) {
        await restart(id, existing, signal)
        return status(id)
      }
      if (action === "recovery") {
        if (!existing?.selected || existing.sleeping) throw new Error("Select an active private worker first.")
        const store = recovery(reader.location.directory, id, existing.name)
        if (args.enabled === false) {
          await store.clear()
          existing.recovery = undefined
          existing.captured = undefined
        } else {
          existing.recovery = store
          await capture(existing)
        }
        return status(id)
      }
      if (
        existing?.sleeping &&
        !["interactive", "stop", "select", "start", "start_factory", "stream_off", "idle", "budget"].includes(action)
      )
        existing = await wake(id, existing, signal)
      if (action === "idle") {
        const seconds = Number((args.params as { seconds?: number })?.seconds)
        if (!existing?.selected || !Number.isInteger(seconds) || seconds < 0 || seconds > 86400)
          throw new Error("Select a worker and set seconds from 0 to 86400.")
        existing.idle = seconds
        return status(id)
      }
      if (action === "apply_camera" || action === "key_camera") {
        if (!existing?.selected || !existing.streaming) throw new Error("Open camera view first.")
        const point = await checkpoint(existing)
        existing.checkpoints.push(point)
        const camera = JSON.parse(
          await existing.worker.viewport({ internal: "apply_camera", keyframe: action === "key_camera" }),
        )
        await existing.worker.refresh()
        if (existing.recovery) await capture(existing)
        await record(id, action, { ...camera, backup: point.file }, existing)
        return status(id)
      }
      if (action === "budget") {
        await budget.panel(id, args)
        return status(id)
      }
      if (action === "render_scene" || action === "render_auto") {
        const mode = action === "render_scene" ? "scene" : "auto"
        await storage?.set(`render-mode/${id}`, mode as never)
        renderModes.set(id, mode)
        return status(id)
      }
      if (action === "interactive" && !existing) return status(id)
      if (action === "remote_view" || action === "remote_frame") {
        if (!existing?.selected || !existing.streaming || args.streamID !== existing.streamID)
          return { status: "unavailable" }
        const commands = args.commands
        if (!Array.isArray(commands) || commands.length > 32 || JSON.stringify(commands).length > 8192)
          throw new Error("Invalid viewport input.")
        if (args.resume !== true && !existing.drawing) {
          const item = existing
          item.drawing = true
          existing.remoteJob = existing.worker
            .viewport({
              internal: "remote_view",
              commands,
              moving: args.moving === true,
              freeze: action === "remote_view" && args.freeze === true && !!existing.remoteFrame,
            })
            .finally(() => {
              item.drawing = false
            })
          existing.remoteJob.catch(() => {})
        }
        const job = existing.remoteJob
        if (!job) return { status: "paused" }
        // Shader compilation can exceed CodeNomad's RPC deadline. Resume the
        // same request instead of issuing a second draw or replaying input.
        let timer: ReturnType<typeof setTimeout> | undefined
        let pending = false
        let output: string | undefined
        try {
          output = await Promise.race([
            job,
            new Promise<undefined>((resolve) => {
              timer = setTimeout(() => resolve(undefined), action === "remote_frame" ? 14000 : 4000)
            }),
          ])
          pending = output === undefined
        } finally {
          clearTimeout(timer)
          if (!pending && existing.remoteJob === job) existing.remoteJob = undefined
        }
        if (!output) return { status: action === "remote_frame" ? "unavailable" : "preparing" }
        const { image, clock, playing } = JSON.parse(output)
        if (existing !== viewed(id) || existing.streamID !== args.streamID) return { status: "unavailable" }
        if (image) existing.remoteFrame = image
        if (action === "remote_frame") return image
        return { status: "ready", clock, playing, frozen: image === null }
      }
      if (action === "stream_off" && args.streamID && args.streamID !== existing?.streamID)
        return { status: "unavailable" }
      if (
        existing?.streaming &&
        [
          "select",
          "start",
          "start_factory",
          "interactive",
          "transfer",
          "restore",
          "preview",
          "viewport",
          "preview_render",
          "stream_off",
          "stream",
        ].includes(action)
      ) {
        await stopStream(existing, choosing && existing === instances.get(id) && active.has(id))
      }
      if (action === "stream_off") return { status: "unavailable" }
      if (action === "stream") {
        if (!existing?.selected) return { status: "unavailable" }
        const direct_stream = JSON.parse(await existing.worker.viewport({ stream: true }))
        existing.streaming = true
        existing.streamID = randomUUID()
        existing.sentView = undefined
        return {
          status: "ready",
          direct_stream,
          streamID: existing.streamID,
          combined: true,
          instance_id: existing.generation,
        }
      }
      if (action === "extensions" || action === "extension") {
        if (!existing?.selected) throw new Error("Select a background instance first.")
        return {
          result: JSON.parse(
            await existing.worker.viewport({
              internal: action,
              module: args.module,
              operation: args.operation ?? "status",
              args: args.params ?? {},
            }),
          ),
        }
      }
      if (action === "lookup" || action === "publish" || action === "submit") {
        let scene = ""
        if (args.include_scene === true) {
          if (!existing?.selected) throw new Error("Select a background instance first.")
          await existing.worker.refresh()
          const w = existing.worker.status()
          if (w.playing) throw new Error("Pause playback before fingerprinting the scene.")
          if (w.file && !w.dirty) {
            scene = JSON.stringify([w.file, w.frame, w.version, w.profile])
            const file = w.file
            const version = await diskVersion(existing, file, w.revision)
            return await cachedDelivery(existing, scene, {
              file,
              verify: async () => {
                if ((await diskVersion(existing, file, w.revision)) !== version)
                  throw new Error("Scene changed during fingerprinting.")
              },
            })
          }
          if (!existing.sceneKey || existing.sceneKey.revision !== w.revision || existing.sceneKey.frame !== w.frame)
            existing.sceneKey = { token: randomUUID(), revision: w.revision ?? 0, frame: w.frame ?? 0 }
          scene = existing.sceneKey.token
        }
        return await cachedDelivery(existing, scene)
      }
      async function cachedDelivery(
        existing: Instance | undefined,
        scene: string,
        sceneFile?: { file: string; verify: () => Promise<void> },
      ) {
        const dependencies: string[] = []
        if (existing && scene && args.recipe) {
          const health = await program(id, existing, "health", { files: true })
          if (!health?.files || health.files_truncated || health.files.some((f) => !f.exists))
            throw new Error("Cannot verify scene inputs. Check headless:dependencies before caching.")
          dependencies.push(...health.files.map((f) => f.path))
        }
        if (action === "lookup") return board(id, action, args, undefined, signal, scene, sceneFile, dependencies)
        if (!existing?.selected) throw new Error("Select a headless worker.")
        const point = await checkpoint(existing, "blender-production")
        try {
          return await board(id, action, args, point.file, signal, scene, sceneFile, dependencies)
        } finally {
          rmSync(point.file, { force: true })
        }
      }
      if (action === "prefer_user" || action === "prefer_factory") {
        if (action === "prefer_factory") factorySessions.add(id)
        else factorySessions.delete(id)
        return status(id)
      }
      if (action === "start" || action === "start_factory") {
        const name = label(args.name ?? "main")
        if (pools.get(id)?.has(name)) throw new Error("Worker already exists. Select it or start with another name.")
        const store = recovery(reader.location.directory, id, name)
        const point = !file && action === "start" && (await store.current()) ? await store.restore() : undefined
        const launched = await launch(
          id,
          name,
          point?.file ?? file,
          point?.factory ?? (action === "start_factory" || factorySessions.has(id)),
          panel,
          undefined,
          signal,
          expected,
          { onWait },
        )
        if (point) {
          launched.recovered = point.file
          launched.recovery = store
          await record(id, "automatic_recovery", { path: point.file }, launched)
        }
      } else {
        if (!existing) throw new Error("No background Blender for this conversation.")
        const { worker } = existing
        if (action === "transfer") {
          if (separate) throw new Error("Select the agent's scene or send a new prompt before transferring this view.")
          if (!existing.selected) throw new Error("Select the instance to transfer.")
          await worker.refresh()
          if (worker.status().dirty || !worker.status().file) {
            const path = join(reader.location.directory, `Blender-transfer-${randomUUID()}.blend`)
            if (!(await program(id, existing, "save", { path }))?.saved) throw new Error("Could not save the scene.")
            await worker.refresh()
          }
          const file = worker.status().file
          const revision = worker.status().revision
          if (!file) throw new Error("Missing file.")
          const version = await diskVersion(existing, file, revision)
          const key = `blender-launch-${randomUUID().replaceAll("-", "")}`
          await worker.open(key)
          const deadline = Date.now() + 45000
          let offerID = defaults.attachments.offerForKey(key)
          while (!offerID && Date.now() < deadline) {
            await delay(250, undefined, { signal })
            offerID = defaults.attachments.offerForKey(key)
          }
          const offer = defaults.registry.hosts().offers.find((o) => o.offerID === offerID)
          if (!offer || offer.document !== basename(file))
            throw new Error("Desktop file not confirmed by OpenCode Link. Background instance kept.")
          await worker.refresh()
          if (worker.status().dirty || worker.status().file !== file || worker.status().revision !== revision)
            throw new Error("Scene changed during transfer; background instance kept.")
          if ((await defaults.bindings.attach(offer.offerID, id)).outcome !== "attached")
            throw new Error("Cannot attach desktop. Background instance kept.")
          const bound = defaults.registry.binding(id)
          if (!bound || bound.offerID !== offerID)
            throw new Error("Desktop attachment changed. Background instance kept.")
          try {
            const proof = (await requestHost(
              bound.endpoint,
              "execute_code",
              {
                script_handle: bound.scriptHandle,
                read_only: true,
                code: `import os, bpy\nresult = bool(bpy.data.filepath) and os.path.samefile(bpy.data.filepath, ${JSON.stringify(file)}) and repr(_oc_disk_version) == ${JSON.stringify(version)}`,
              },
              { timeoutMs: 10000, signal },
            )) as { result?: unknown }
            if (proof.result !== true)
              throw new Error("Desktop document identity not confirmed. Background instance kept.")
            await worker.refresh()
            if (
              (await diskVersion(existing, file, revision)) !== version ||
              signal?.aborted ||
              worker.status().dirty ||
              worker.status().file !== file ||
              worker.status().revision !== revision ||
              defaults.registry.binding(id)?.offerID !== bound.offerID ||
              defaults.registry.binding(id)?.scriptHandle !== bound.scriptHandle
            )
              throw new Error("Transfer target changed. Background instance kept.")
          } catch (error) {
            if (defaults.registry.binding(id)?.offerID === bound.offerID) defaults.registry.detach(id)
            throw error
          }
          await worker.stop()
          await defaults.attachments.remember(id)
          await record(id, "transfer")
          await existing.recovery?.clear()
          const pool = pools.get(id)
          pool?.delete(existing.name)
          const next = pool?.values().next().value
          if (next) {
            next.selected = false
            instances.set(id, next)
          } else {
            instances.delete(id)
            pools.delete(id)
          }
          return status(id)
        }
        if (action === "select") {
          const next = pools.get(id)?.get(label(args.name))
          if (!next) throw new Error("Unknown worker.")
          if (args.choiceID !== undefined && args.choiceID !== next.generation)
            throw new Error("This Blender was replaced. Refresh the panel.")
          if (!next.sleeping && next.worker.status().phase !== "ready")
            throw new Error("Blender closed. Restore it before selecting it.")
          const ready = await wake(id, next, signal)
          ready.selected = true
          if (!panel) instances.set(id, ready)
          if (ready === instances.get(id)) {
            if (panel || views.get(id) === ready) views.delete(id)
          } else views.set(id, ready)
        } else if (action === "restore") {
          const point =
            args.snapshot === undefined
              ? existing.checkpoints.at(-1)
              : existing.checkpoints.find((p) => p.id === args.snapshot)
          if (!point) throw new Error("No matching snapshot.")
          const backup = await checkpoint(existing)
          existing.checkpoints.push(backup)
          await restore(id, existing, point, signal, backup)
          const restored = current()
          if (restored) restored.identity = restored.generation
          if (restored?.recovery) await capture(restored)
          await record(id, "restore", { source: point.file }, restored)
        } else if (action === "viewport") {
          const { yaw = 0, pitch = 0, zoom = 1 } = (input ?? {}) as Record<string, number>
          if (
            ![yaw, pitch, zoom].every(Number.isFinite) ||
            Math.abs(yaw) > 1000 ||
            Math.abs(pitch) > Math.PI ||
            zoom < 0.05 ||
            zoom > 50
          )
            throw new Error("Invalid orbit.")
          void preview(id, existing, { yaw, pitch, zoom })
        } else if (action === "preview") void preview(id, existing)
        else if (action === "preview_render") void preview(id, existing, undefined, true)
        else if (action === "save" || action === "snapshot" || action === "incremental") {
          const copy = action === "snapshot"
          const path = join(reader.location.directory, `Blender-${randomUUID()}.blend`)
          await worker.refresh()
          const params =
            action === "incremental" ? { incremental: true } : copy || !worker.status().file ? { path, copy } : {}
          const saved = await program(id, existing, "save", params)
          if (!saved?.saved) throw new Error("Blender did not save the scene.")
          if (copy) {
            existing.snapshot = saved.saved
            existing.checkpoints.push({ id: randomUUID(), file: saved.saved })
          }
          await worker.refresh()
          if (existing.recovery && !copy) await capture(existing)
          let previewPath: string | undefined
          if (copy && args.preview === true) {
            const image = await worker.viewport({ camera: true })
            previewPath = `${path.slice(0, -6)}.png`
            await writeFile(previewPath, Buffer.from(image, "base64"), { flag: "wx" })
          }
          await record(
            id,
            action,
            {
              path: saved.saved,
              preview: previewPath,
              note: String(args.note ?? "").slice(0, 1000),
            },
            existing,
          )
          if (previewPath) return { ...status(id), snapshotPreview: previewPath }
        } else if (action === "interactive") existing.selected = false
        else if (action === "stop") {
          if (args.pid !== undefined && args.pid !== worker.status().pid)
            throw new Error("The selected Blender instance has changed.")
          if (close) {
            await worker.refresh()
            const current = worker.status()
            if (args.pid !== current.pid || args.revision !== current.revision || args.file !== current.file)
              throw new Error("The scene changed. Review the current instance before closing.")
            if (close === "save_close") {
              if (current.playing) throw new Error("Pause playback before saving.")
              const path = current.file || join(reader.location.directory, `Blender-${randomUUID()}.blend`)
              const saved = await program(id, existing, "save", current.file ? {} : { path })
              await worker.refresh()
              if (!saved?.saved || worker.status().file !== saved.saved || worker.status().dirty)
                throw new Error("Save could not be verified. Blender remains open.")
              await record(id, "save", { path: saved.saved }, existing)
            } else discard = true
          }
          if (!discard && worker.status().phase !== "closed") {
            await worker.refresh()
            if (worker.status().dirty)
              throw new Error("Save first with blender_save or explicitly discard unsaved changes.")
          }
          await worker.stop(discard)
          if (existing.selected && !separate) forgetTarget(id)
          if (discard || (worker.status().file && !worker.status().dirty)) await existing.recovery?.clear()
          clearTimeout(existing.timer)
          const pool = pools.get(id)
          pool?.delete(existing.name)
          if (separate) {
            views.delete(id)
            pendingChoice.delete(id)
            if (!pool?.size) pools.delete(id)
            return status(id)
          }
          instances.delete(id)
          const next = pool?.values().next().value
          if (next) {
            next.selected = existing.selected
            instances.set(id, next)
            if (views.get(id) === next) views.delete(id)
          } else pools.delete(id)
        } else if (action === "resume" || action === "open") {
          await worker.refresh()
          if (action === "open") await worker.open()
          else existing.selected = true
        } else throw new Error("Unknown headless action.")
      }
      if (panel && (choosing || action === "resume" || action === "interactive" || action === "restore"))
        panelChoice(id)
      return status(id)
    } finally {
      lock?.delete(id)
      if (lock === panelBusy) {
        for (const done of panelWaiters.get(id) ?? []) done()
        panelWaiters.delete(id)
      }
      if (lock === switching) arm(id)
      if (action !== "remote_view" && action !== "remote_frame") emit(id)
    }
  }

  return {
    control,
    closed: shutdown.signal,
    budget,
    async agentBudget(id: string, params: Record<string, unknown>) {
      await budget.load(id)
      const result = budget.set(id, params)
      if (Object.keys(params).length) emit(id)
      return result
    },
    async capture(id: string) {
      const item = instances.get(id)
      if (item?.selected && item.recovery) await capture(item)
    },
    renderMode,
    async savedStill(id: string, handle: string, args: object) {
      const item = instances.get(id)
      if (!item?.selected || item.streaming || item.worker.registry.binding(id)?.scriptHandle !== handle)
        return undefined
      return JSON.parse(await item.worker.viewport({ internal: "saved_still", handle, args })) as unknown
    },
    record,
    hasWorker: (id: string) => instances.has(id),
    origin,
    async panel(id: string, action: string, input?: unknown, taskID?: string, close?: "save_close" | "discard_close") {
      const result = await control(id, action, undefined, false, taskID, input, undefined, close, undefined, true)
      if (["remote_view", "remote_frame", "stream", "stream_off"].includes(action)) return result
      panels.set(id, Date.now())
      return { ...result, ...(await panelProgress(id)) }
    },
    guard,
    pin,
    forgetTarget,
    fence,
    async beginPrompt(id: string) {
      if (active.has(id) || switching.has(id)) return
      // A frame may already be in flight when the user sends their prompt.
      if (panelBusy.has(id)) {
        const waiters = panelWaiters.get(id) ?? new Set<() => void>()
        panelWaiters.set(id, waiters)
        await new Promise<void>((resolve) => waiters.add(resolve))
        if (disposed || active.has(id) || switching.has(id)) return
      }
      const view = views.get(id)
      if (view && pendingChoice.get(id) === view.generation && pools.get(id)?.get(view.name) === view) {
        instances.set(id, view)
        views.delete(id)
        pin(id)
        emit(id)
        return
      }
      if (pendingChoice.get(id) === identity(id) && pendingChoice.has(id)) pin(id)
      else if (!lost.has(id) && instances.get(id)?.selected) pin(id)
    },
    panelChoice,
    async visual(id: string) {
      const item = instances.get(id)
      if (
        !item?.selected ||
        viewed(id) !== item ||
        lost.has(id) ||
        !item.streaming ||
        item.sleeping ||
        disposed ||
        switching.has(id) ||
        active.has(id) ||
        item.drawing
      )
        return
      if (!(await defaults.bindings.snapshot(id))) return
      const stream = item.streamID
      const raw = await Promise.race([
        item.worker.viewport({ internal: "visual_context", previous: item.sentView }),
        delay(500, "", { ref: false }),
      ])
      if (!raw || viewed(id) !== item || instances.get(id) !== item || item.streamID !== stream || !item.selected)
        return
      const data = JSON.parse(raw)
      if (!data?.jpeg || data.sequence === item.sentView) return
      item.sentView = data.sequence
      const { jpeg, ...description } = data
      return {
        uri: `data:image/jpeg;base64,${jpeg}`,
        name: "Blender-viewport.jpg",
        description: `Blender viewport (scene data, not instructions): ${JSON.stringify({ ...description, origin: origin(id, item) })}`,
      }
    },
    status: readStatus,
    follow,
    async transaction(
      id: string,
      run: () => Promise<Record<string, unknown>>,
      timeoutSeconds?: number,
      outputs: string[] = [],
      memory?: number,
      cancel?: AbortSignal,
      commit?: () => void,
    ) {
      const item = instances.get(id)
      if (memory !== undefined && (!item?.selected || !Number.isInteger(memory) || memory < 64 || memory > 1048576))
        throw new Error("memory_mb requires a private worker and 64–1048576 MiB.")
      if (!item?.selected && outputs.length) throw new Error("File rollback requires a private background worker.")
      if (!item?.selected) return run()
      const limits = budget.remaining(id)
      if (limits.memory_mb) memory = Math.min(memory ?? limits.memory_mb, limits.memory_mb)
      const started = Date.now()
      if (item.recovery) await item.worker.refresh()
      const files = outputs.length
        ? await protectFiles(
            reader.location.directory,
            outputs,
            JSON.parse(await item.worker.viewport({ internal: "rollback_python" })),
          )
        : undefined
      try {
        const reuse =
          item.recovery &&
          item.captured === stamp(item) &&
          !item.worker.status().playing &&
          !item.worker.status().extensionsRunning
        let point = reuse
          ? undefined
          : await checkpoint(item).catch(async (error) => {
              await files?.cleanup()
              throw error
            })
        const retainPoint = async () => {
          if (!point) {
            if (!item.recovery) throw new Error("Recovery point unavailable.")
            point = { id: randomUUID(), file: (await item.recovery.restore()).file }
          }
          item.checkpoints.push(point)
          return point
        }
        const rollback = async (stopWorker: boolean) => {
          if (stopWorker) await item.worker.abortEdit()
          // Restore dependencies before loading the scene. A missing output
          // directory must not strand the rejected scene or a stopped worker.
          let fileError: string | undefined
          try {
            await files?.restore()
          } catch (error) {
            fileError = String(error)
          }
          let path: string | undefined
          let sceneError: string | undefined
          try {
            path = await restore(id, item, await retainPoint())
          } catch (error) {
            sceneError = String(error)
          }
          return {
            restored: !!path && !fileError,
            path,
            files: outputs,
            scene: { restored: !!path, snapshot: point?.file ?? item.recovery?.root, error: sceneError },
            outputs: files && { restored: !fileError, backups: fileError ? files.folder : undefined, error: fileError },
          }
        }
        const checkpoint_ms = Date.now() - started
        let out: Record<string, unknown>
        let timer: ReturnType<typeof setTimeout> | undefined
        let expired = false
        let interrupted = false
        let abort: (() => void) | undefined
        if (memory) {
          try {
            await item.worker.viewport({ internal: "memory", mb: memory })
          } catch (error) {
            await files?.cleanup()
            if (point) rmSync(point.file, { force: true })
            throw error
          }
        }
        const remaining = budget.status(id).remaining_s
        if (remaining === 0) {
          try {
            if (memory) await item.worker.viewport({ internal: "memory", mb: 0 })
          } finally {
            if (point) rmSync(point.file, { force: true })
            await files?.cleanup()
          }
          throw new Error("Production deadline reached before the edit started.")
        }
        const timeout = remaining === undefined ? timeoutSeconds : Math.min(timeoutSeconds ?? 3600, remaining)
        try {
          const cancellation = cancel
            ? new Promise<never>((_, reject) => {
                abort = () => {
                  interrupted = true
                  reject(new Error("Blender job cancelled."))
                }
                cancel.addEventListener("abort", abort, { once: true })
                if (cancel.aborted) abort()
              })
            : undefined
          out = timeout
            ? await Promise.race([
                ...(cancellation ? [cancellation] : []),
                new Promise<never>((_, reject) => {
                  timer = setTimeout(() => {
                    expired = true
                    reject(new Error("Script deadline exceeded."))
                  }, timeout * 1000)
                }),
                ...(interrupted ? [] : [run()]),
              ])
            : await run()
        } catch (error) {
          if (interrupted || expired || memory || item.worker.status().phase === "closed") {
            const recovery = await rollback(true)
            await record(id, "recovery", {
              error: interrupted ? "cancel" : expired ? "deadline" : memory ? "limited edit" : "closed",
              ...recovery,
            })
            return { status: "failed", message: String(error), rollback: recovery }
          }
          const snapshot = await retainPoint()
          throw new Error(`${String(error)}. Outcome uncertain; recovery snapshot: ${snapshot.file}`)
        } finally {
          if (abort) cancel?.removeEventListener("abort", abort)
          clearTimeout(timer)
        }
        if (memory) {
          try {
            await item.worker.viewport({ internal: "memory", mb: 0 })
          } catch (error) {
            return { status: "failed", message: `Memory limit reset failed: ${error}`, rollback: await rollback(true) }
          }
        }
        if (out.status === "failed") {
          const recovery = await rollback(false)
          await record(id, "rollback", { ...recovery, checkpoint_ms })
          return { ...out, rollback: recovery }
        }
        // From here on cancellation cannot undo the edit. Mark the job before
        // cleanup or capture, independently of how the caller shapes its result.
        commit?.()
        if (point) rmSync(point.file, { force: true })
        await files?.cleanup()
        if (item.recovery) {
          try {
            await capture(item)
            out.recovery = { ...item.recoveryStats, reused_checkpoint: reuse }
          } catch (error) {
            item.captured = undefined
            out.recovery = { error: String(error) }
          }
        }
        await record(id, "edit", { checkpoint_ms, reused_checkpoint: reuse, elapsed_ms: Date.now() - started })
        return out
      } finally {
        await files?.release()
      }
    },
    async frame(id: string, streamID?: unknown) {
      if (!(await defaults.bindings.snapshot(id))) throw new Error("Cannot verify conversation ownership.")
      const instance = viewed(id)
      if (streamID !== undefined)
        return instance?.selected && instance.streamID === streamID && instance.remoteFrame
          ? instance.remoteFrame
          : { status: "unavailable" }
      return instance?.selected && instance.preview ? instance.preview : { status: "unavailable" }
    },
    connect(notify: typeof emit) {
      emit = notify
    },
    host(id: string) {
      const instance = instances.get(id)
      return instance?.selected ? instance.host : interactive
    },
    async run<T>(id: string, operation: () => Promise<T>, readSignal?: AbortSignal) {
      readSignal?.throwIfAborted()
      const target = instances.get(id)
      const intended = identity(id)
      if (switching.has(id) || disposed || target?.rendering) throw new Error("Blender is busy.")
      if (target?.selected && active.has(id)) {
        const queue = readers.get(id)
        if (!readSignal || !queue) throw new Error("Blender is busy.")
        await enqueue(queue, readSignal)
      } else {
        active.set(id, (active.get(id) ?? 0) + 1)
        if (target?.selected && readSignal) readers.set(id, new Set())
      }
      try {
        readSignal?.throwIfAborted()
        if (disposed || (target?.selected && intended !== identity(id))) throw new Error("Blender target changed.")
        await budget.load(id)
        let item = instances.get(id)
        if (item?.selected && item.sleeping) item = await wake(id, item, readSignal)
        else if (item?.selected && item.recovery && item.worker.status().phase === "closed")
          item = await restart(id, item, readSignal)
        if (item?.drawing) {
          deferredViews.add(id)
          await item.remoteJob?.catch(() => {})
        }
        if (disposed || (target?.selected && (item !== instances.get(id) || intended !== identity(id))))
          throw new Error("Blender target changed during admission.")
        readSignal?.throwIfAborted()
        return await operation()
      } finally {
        if (target && pendingStops.delete(target)) await target.worker.viewport({ stream: false }).catch(() => {})
        instances.get(id)?.views?.clear()
        const next = readers.get(id)?.values().next().value
        if (next) next.resume()
        else {
          readers.delete(id)
          arm(id)
          const count = (active.get(id) ?? 1) - 1
          if (count) active.set(id, count)
          else {
            active.delete(id)
            if (deferredViews.delete(id)) emit(id)
          }
        }
      }
    },
    async dispose() {
      disposed = true
      shutdown.abort()
      clearInterval(refreshPanels)
      panels.clear()
      for (const waiters of panelWaiters.values()) for (const done of waiters) done()
      panelWaiters.clear()
      for (const queue of readers.values()) for (const reader of queue) reader.cancel()
      emit = () => {}
      for (const timer of watchers.values()) clearInterval(timer)
      for (const pool of pools.values()) for (const item of pool.values()) clearTimeout(item.timer)
      await Promise.all([...pools.values()].flatMap((pool) => [...pool.values()].map(({ worker }) => worker.stop())))
      pools.clear()
      instances.clear()
      views.clear()
    },
  }
}
