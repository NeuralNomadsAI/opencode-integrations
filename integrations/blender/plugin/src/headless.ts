import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import { createInterface } from "node:readline"

import { installHost } from "./host-install.ts"
import { createOfferRegistry, HELLO_TIMEOUT_MS, type IntegrationMarker, requestHost } from "./kit.ts"
import { packageRoot, programsDir } from "./paths.ts"
import type { reserveWorker } from "./resources.ts"

export function panelBundle() {
  const read = (file: string) => readFileSync(join(packageRoot, "panel", file), "utf8")
  return {
    manifest: JSON.parse(read("manifest.json")),
    description: "Manage a private background Blender and follow renders in this conversation.",
    files: { "init.ts": read("init.ts") },
  }
}

export function blenderBinary(configured?: string) {
  if (configured) {
    if (!isAbsolute(configured)) throw new Error("blenderExecutable must be an absolute path.")
    return configured
  }
  if (process.platform === "win32") {
    const binary = join(
      process.env.ProgramFiles || "C:\\Program Files",
      "Blender Foundation",
      "Blender 5.3",
      "blender.exe",
    )
    if (existsSync(binary)) return binary
    throw new Error("Configure blenderExecutable with the full path to Blender 5.3 or later.")
  }
  return process.platform === "darwin" ? "/Applications/Blender.app/Contents/MacOS/Blender" : "blender"
}

type SceneState = {
  playing?: boolean
  extensionsRunning?: boolean
  viewport?: string | null
  file: string
  dirty: boolean
  revision: number
  engine: string
  frame: number
  objects: number
  version: string
  addons: string[]
  failedAddons: string[]
}

export function launchHeadless(
  marker: IntegrationMarker,
  executable: string,
  file: string | undefined,
  changed: () => void,
  factory: boolean,
  release: ReturnType<typeof reserveWorker>,
) {
  if (file !== undefined && (!isAbsolute(file) || !/\.blend$/i.test(file) || !statSync(file).isFile()))
    throw new Error("Give an existing absolute .blend file.")
  const expected = marker.host
  if (!expected) throw new Error("Missing OpenCode Link payload.")
  const registry = createOfferRegistry({
    expected,
    // The parent owns this process and retires the registry on exit. A long render on
    // Blender's main thread cannot send heartbeats and must not expire its own binding.
    now: () => 0,
    hello: (endpoint) => requestHost(endpoint, "hello", {}, { timeoutMs: HELLO_TIMEOUT_MS }),
  })
  const root = mkdtempSync(join(tmpdir(), "opencode-blender-"))
  const prefix = `OPENCODE_LINK_${randomUUID()} `
  function start() {
    const result = installHost(marker, { dir: root, base: root })
    if (result.outcome !== "installed") throw new Error(result.detail ?? "Cannot unpack OpenCode Link.")
    return spawn(
      executable,
      [
        "--background",
        ...(factory ? ["--factory-startup"] : []),
        "--disable-autoexec",
        "--python-exit-code",
        "1",
        ...(file ? [file] : []),
        "--python",
        join(programsDir, "headless.py"),
        "--",
        root,
      ],
      {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        cwd: root,
        // The user's installed Link registers before our Python entry point.
        env: { ...process.env, OPENCODE_LINK_PREFIX: prefix, OPENCODE_LINK_ROLE: "verify" },
      },
    )
  }
  let child: ReturnType<typeof start>
  const { lease } = release
  let transferring = false
  function releaseOnExit() {
    if (!transferring) release()
  }
  try {
    child = start()
    lease.exited = () => child.exitCode != null || child.signalCode != null
    child.once("exit", releaseOnExit)
  } catch (error) {
    release()
    rmSync(root, { recursive: true, force: true })
    throw error
  }
  let state: SceneState | undefined
  let phase: "starting" | "ready" | "stopping" | "closed" = "starting"
  let failure: string | undefined
  let resolveReady: () => void
  let rejectReady: (error: Error) => void
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  const timeout = setTimeout(() => fail("Blender startup timed out."), 45000)
  function fail(message: string) {
    failure = message
    rejectReady(new Error(message))
    child.stdin.end()
    changed()
  }
  child.on("error", (e) => fail(e.message))
  child.stdin.on("error", () => {})
  child.stderr.resume()
  let preview: { id: string; finish: (data?: string, error?: string) => void } | undefined
  const closed = new Promise<void>((resolve) => {
    child.once("close", (code) => {
      releaseOnExit()
      preview?.finish(undefined, "Blender closed.")
      clearTimeout(timeout)
      if (phase !== "stopping" && !failure)
        fail(`Blender closed (exit ${code}). Check the file and Blender version (5.3+).`)
      phase = "closed"
      registry.retire()
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3 })
      } catch {
        failure ??= "Blender stopped but its temporary add-on folder could not be removed."
      }
      changed()
      resolve()
    })
  })
  // Never send an offer, endpoint, or process output to the panel or the model.
  const lines = createInterface({ input: child.stdout })
  let refreshed: (() => void) | undefined
  let rendering = false
  let pending = Promise.resolve()
  lines.on("line", (line) => {
    if (!line.startsWith(prefix)) return
    pending = pending
      .then(async () => {
        if (failure || phase === "stopping" || phase === "closed") return
        const {
          offer,
          state: next,
          requested,
          rendering: busy,
          frame,
          previewID,
          image_base64,
          endpoint,
          error,
        } = JSON.parse(line.slice(prefix.length))
        if (typeof busy === "boolean") {
          const previous = lease.frame
          const transition = rendering !== busy
          rendering = busy
          lease.rendering = busy
          lease.frame = busy && Number.isInteger(frame) ? frame : undefined
          lease.updated = Date.now()
          if (transition || previous !== lease.frame) changed()
          return
        }
        if (previewID) {
          if (preview?.id === previewID) preview?.finish(endpoint ?? image_base64, error)
          return
        }
        const result = await registry.advertise(offer)
        const first = registry.hosts().offers[0]
        if (first?.protocol !== "ok" || result.outcome === "refused") throw new Error("Invalid offer")
        const update = JSON.stringify(state) !== JSON.stringify(next)
        state = next
        lease.updated = Date.now()
        if (phase === "starting") {
          lease.phase = "ready"
          phase = "ready"
          clearTimeout(timeout)
          resolveReady()
        }
        if (update) changed()
        if (requested) refreshed?.()
      })
      .catch(() => fail("Could not verify the private Blender host."))
  })
  // The stdin protocol has one reply slot. Keep it per process, including
  // requests whose panel RPC has already returned a preparation notice.
  let slot: Promise<void> | undefined
  function dispatch(params: object) {
    return new Promise<string>((resolve, reject) => {
      if (phase !== "ready" || failure || preview) return reject(new Error(failure ?? "Blender is busy."))
      const id = randomUUID()
      const command = `V${JSON.stringify({ id, params })}\n`
      if (Buffer.byteLength(command) > 64000) return reject(new Error("Worker command too large."))
      const timer = setTimeout(() => preview?.finish(undefined, "Preview timed out."), 120000)
      preview = {
        id,
        finish(data, error) {
          clearTimeout(timer)
          preview = undefined
          if (data) resolve(data)
          else reject(new Error(error ?? "No preview returned."))
        },
      }
      child.stdin.write(command)
    })
  }
  return {
    registry,
    ready,
    viewport(params: object) {
      const request = slot ? slot.then(() => dispatch(params)) : dispatch(params)
      const release = () => {
        if (slot === tail) slot = undefined
      }
      const tail = request.then(release, release)
      slot = tail
      return request
    },
    status: () => ({
      slot: lease.id,
      renderFrame: lease.frame,
      phase,
      pid: child.pid,
      profile: factory ? "factory" : "user",
      ...state,
      failure,
      rendering: phase === "ready" && rendering,
    }),
    async refresh() {
      if (phase !== "ready" || failure) throw new Error(failure ?? "Blender is not ready.")
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          refreshed = undefined
          reject(new Error("Blender is busy. Try again when it is idle."))
        }, 3000)
        refreshed = () => {
          clearTimeout(timer)
          refreshed = undefined
          resolve()
        }
        child.stdin.write("?")
      })
    },
    async stopForReplacement() {
      if (phase !== "ready" || failure || rendering || preview || lease.exited?.())
        throw new Error("Cannot replace a busy or unavailable Blender.")
      // Fence both process callbacks and the daemon's exit reconciliation
      // before closing stdin. Never expose a free slot between generations.
      transferring = true
      delete lease.exited
      await this.stop(true)
      lease.phase = "starting"
      lease.updated = Date.now()
      lease.rendering = false
      delete lease.frame
      return release
    },
    async stop(discard = false) {
      if (phase !== "closed") {
        phase = "stopping"
        lease.phase = "stopping"
        clearTimeout(timeout)
        rejectReady(new Error("Blender startup cancelled."))
        if (!child.stdin.writableEnded) child.stdin.end(discard ? "D" : "")
        const timer = setTimeout(() => child.kill(), 15000)
        await closed
        clearTimeout(timer)
      }
    },
    async abortEdit() {
      if (phase === "closed") return
      phase = "stopping"
      lease.phase = "stopping"
      child.kill()
      await closed
    },
    async open(offerKey?: string) {
      if (!state?.file || state.dirty || phase !== "ready") throw new Error("Save the scene first with blender_save.")
      const gui = spawn(executable, ["--disable-autoexec", state.file], {
        ...(offerKey ? { env: { ...process.env, OPENCODE_LINK_OFFER_KEY: offerKey } } : {}),
        detached: true,
        stdio: "ignore",
        windowsHide: false,
      })
      await new Promise<void>((resolve, reject) => {
        gui.once("error", reject)
        gui.once("spawn", resolve)
      })
      gui.unref()
    },
  }
}
