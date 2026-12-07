import { type ChildProcess, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { closeSync, type Dirent, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs"
import { extname, isAbsolute, join, relative, resolve } from "node:path"

import {
  defaultDataDir,
  defaultRuntimeDir,
  hasValidRuntime,
  inspectHost,
  installInFlight,
  resolveUsdPrevisBinary,
} from "./host-install.ts"
import { type OfferRegistry, requestHost } from "./kit.ts"

const USD_EXTENSIONS = new Set([".usd", ".usda", ".usdc", ".usdz"])
const SKIP_DIRS = new Set([".git", "node_modules", "target", "dist", "build", ".codenomad", "cache", "__pycache__"])
const MAX_SCENE_SCAN_DEPTH = 4
const MAX_SCENES = 24
const MAX_SCANNED_DIRS = 400
const ALREADY_STARTING = "USD RTX is already starting another scene."

// Text (`#usda`), crate (`PXR-USDC`) or package (zip): the formats a .usd* file may hold. Throws if unreadable.
function hasUsdHeader(path: string): boolean {
  const fd = openSync(path, "r")
  try {
    const head = Buffer.alloc(8)
    const read = readSync(fd, head, 0, 8, 0)
    const text = head.subarray(0, read).toString("latin1")
    return text.startsWith("#usda") || text.startsWith("PXR-USDC") || text.startsWith("PK\x03\x04")
  } finally {
    closeSync(fd)
  }
}
const STARTUP_TIMEOUT_MS = 35_000
const SHUTDOWN_RPC_TIMEOUT_MS = 3_000

export type SceneOption = { label: string; path: string }

export type LauncherStatus = {
  installed: boolean
  installing: boolean
  starting: boolean
  launch_id: string | null
  error: string | null
  offers: Array<{ offerID: string; label: string }>
  scenes: SceneOption[]
}

export type LaunchResult = { ok: true; offerID: string; scenePath: string } | { ok: false; error: string }

type ManagedProcess = {
  child: ChildProcess
  sessionID: string
  scenePath: string
  offerID?: string
}

export function listProjectScenes(projectDir: string | undefined): SceneOption[] {
  if (!projectDir || !existsSync(projectDir)) return []
  const found: SceneOption[] = []
  // A bounded scan (a panel answer waits on it): a large or slow tree lists what its first directories hold.
  let budget = MAX_SCANNED_DIRS
  const walk = (dir: string, depth: number) => {
    if (depth > MAX_SCENE_SCAN_DEPTH || found.length >= MAX_SCENES || budget-- <= 0) return
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (found.length >= MAX_SCENES) break
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
          walk(join(dir, entry.name), depth + 1)
        }
        continue
      }
      if (!entry.isFile()) continue
      if (entry.name.includes(".usd-previs-live.")) continue
      const ext = extname(entry.name).toLowerCase()
      if (!USD_EXTENSIONS.has(ext)) continue
      const full = join(dir, entry.name)
      const rel = relative(projectDir, full).replaceAll("\\", "/")
      found.push({ label: rel, path: full })
    }
  }
  walk(projectDir, 0)
  found.sort((a, b) => a.label.length - b.label.length || a.label.localeCompare(b.label))
  return found
}

// New scene files being created by launches in this daemon, so two launches never pick the same one.
const CREATING_SCENES_SYMBOL = Symbol.for("neuralnomads.usd.creatingScenes")

function creatingScenes(): Set<string> {
  const store = globalThis as unknown as Record<symbol, Set<string> | undefined>
  store[CREATING_SCENES_SYMBOL] ??= new Set<string>()
  return store[CREATING_SCENES_SYMBOL]
}

function chooseNewScenePath(projectDir: string | undefined, env: NodeJS.ProcessEnv): string {
  const baseDir = projectDir && existsSync(projectDir) ? projectDir : join(defaultDataDir(env), "scenes")
  const free = (path: string) => !existsSync(path) && !creatingScenes().has(path)
  const first = join(baseDir, "scene.usda")
  if (free(first)) return first
  for (let i = 2; i <= 99; i++) {
    const candidate = join(baseDir, `scene-${i}.usda`)
    if (free(candidate)) return candidate
  }
  return join(baseDir, `scene-${Date.now()}-${randomBytes(3).toString("hex")}.usda`)
}

const LAUNCHING_KEYS_SYMBOL = Symbol.for("neuralnomads.usd.launchingKeys")
const STOPPING_OFFERS_SYMBOL = Symbol.for("neuralnomads.usd.stoppingOffers")
const STOPPING_RESERVE_MS = 15_000

function sharedLaunchingKeys(): Set<string> {
  const store = globalThis as unknown as Record<symbol, Set<string> | undefined>
  store[LAUNCHING_KEYS_SYMBOL] ??= new Set<string>()
  return store[LAUNCHING_KEYS_SYMBOL]
}

function sharedStoppingOffers(): Map<string, number> {
  const store = globalThis as unknown as Record<symbol, Map<string, number> | undefined>
  store[STOPPING_OFFERS_SYMBOL] ??= new Map<string, number>()
  return store[STOPPING_OFFERS_SYMBOL]
}

export function createUsdLauncher(deps: {
  env: NodeJS.ProcessEnv
  registry: OfferRegistry
  offerForKey: (offerKey: string) => string | null
  rememberAttachment: (sessionID: string) => Promise<void>
  forgetAttachment: (sessionID: string) => Promise<void>
  install: () => Promise<{ outcome: string; detail?: string }>
}) {
  const { env, registry, offerForKey, rememberAttachment, forgetAttachment, install } = deps
  // Every spawned engine by its offer key, so a later launch never orphans an earlier one.
  const managed = new Map<string, ManagedProcess>()
  const pending = new Map<string, Promise<LaunchResult>>()
  const cancels = new Map<string, AbortController>()
  const launchRequests = new Map<string, string>()
  const launchIDs = new Map<string, string>()
  // Conversations whose launch is waiting on the engine's installation.
  const waitingInstall = new Set<string>()
  const lastError = new Map<string, string>()
  const launchingKeys = sharedLaunchingKeys()
  const stoppingOffers = sharedStoppingOffers()
  let disposed = false
  const disposeController = new AbortController()

  const pruneStopping = () => {
    if (stoppingOffers.size === 0) return
    const now = Date.now()
    const live = new Set(registry.hosts().offers.map((offer) => offer.offerID))
    for (const [id, until] of stoppingOffers) {
      if (!live.has(id) || now >= until) stoppingOffers.delete(id)
    }
  }

  const isReservedOffer = (offerID: string): boolean => {
    pruneStopping()
    if (stoppingOffers.has(offerID)) return true
    for (const key of launchingKeys) {
      if (offerForKey(key) === offerID) return true
    }
    return false
  }

  const statusFor = (sessionID: string, projectDir: string | undefined): LauncherStatus => {
    const installed = inspectHost(env).kind === "found"
    const offers = registry
      .hosts()
      .offers.filter((offer) => offer.protocol === "ok" && !isReservedOffer(offer.offerID))
      .map((offer) => ({ offerID: offer.offerID, label: offer.label }))
    return {
      installed,
      installing: waitingInstall.has(sessionID),
      starting: pending.has(sessionID),
      launch_id: launchIDs.get(sessionID) ?? null,
      error: lastError.get(sessionID) ?? null,
      offers,
      scenes: listProjectScenes(projectDir),
    }
  }

  type LaunchInput = {
    sessionID: string
    scenePath?: string
    createNew?: boolean
    projectDir?: string
    signal?: AbortSignal
    verifyOwnership?: () => Promise<boolean>
    // Whether this launch may install the engine when it is missing (a panel click may; see the agent tool).
    installAllowed?: boolean
  }

  // Counted so Stop can tell an error it found from one a newer launch reported (possibly with the same text).
  const launchesStarted = new Map<string, number>()
  // A second launch for the same conversation joins the one in flight.
  const start = (input: LaunchInput): Promise<LaunchResult> => {
    const request = `${input.createNew === true}|${input.scenePath?.trim() ?? ""}`
    const running = pending.get(input.sessionID)
    if (running) {
      // The same request joins it; another scene must wait for it rather than be reported as opened.
      // A joiner's own cancellation stops only its wait (the launch goes on for the one that started it).
      if (launchRequests.get(input.sessionID) === request) {
        const own = input.signal
        if (!own) return running
        if (own.aborted) return Promise.resolve({ ok: false, error: "Launch cancelled." })
        return new Promise<LaunchResult>((done) => {
          const onAbort = () => done({ ok: false, error: "Launch cancelled." })
          own.addEventListener("abort", onAbort, { once: true })
          void running.then((result) => {
            own.removeEventListener("abort", onAbort)
            done(result)
          })
        })
      }
      // Kept as the conversation's error, so the panel still shows it while the first launch goes on; never over
      // that launch's own error.
      if (!lastError.has(input.sessionID)) lastError.set(input.sessionID, ALREADY_STARTING)
      return Promise.resolve({ ok: false, error: ALREADY_STARTING })
    }
    launchRequests.set(input.sessionID, request)
    launchesStarted.set(input.sessionID, (launchesStarted.get(input.sessionID) ?? 0) + 1)
    // Stop cancels this launch, wherever it stands; the panel's Cancel names it by its ID.
    const cancel = new AbortController()
    cancels.set(input.sessionID, cancel)
    launchIDs.set(input.sessionID, randomBytes(6).toString("hex"))
    const signal = input.signal ? AbortSignal.any([input.signal, cancel.signal]) : cancel.signal
    const launch = launchOnce({ ...input, signal }).finally(() => {
      // The refusal of another scene only holds while this launch runs.
      if (lastError.get(input.sessionID) === ALREADY_STARTING) lastError.delete(input.sessionID)
      pending.delete(input.sessionID)
      cancels.delete(input.sessionID)
      launchRequests.delete(input.sessionID)
      launchIDs.delete(input.sessionID)
    })
    pending.set(input.sessionID, launch)
    return launch
  }

  // Waits at most `ms` for the conversation's launch; true when none is still running.
  const waitForLaunch = async (sessionID: string, ms: number, signal?: AbortSignal): Promise<boolean> => {
    const running = pending.get(sessionID)
    if (!running) return true
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    await Promise.race([
      running,
      new Promise<void>((done) => {
        timer = setTimeout(done, ms)
        onAbort = done
        signal?.addEventListener("abort", onAbort, { once: true })
      }),
    ])
    clearTimeout(timer)
    if (onAbort) signal?.removeEventListener("abort", onAbort)
    return !pending.has(sessionID)
  }

  const launchOnce = async (input: LaunchInput): Promise<LaunchResult> => {
    const { sessionID, projectDir, signal, verifyOwnership } = input
    // Another host attached since `before` wins; the previous one merely stopping or detaching does not.
    const hostAttachedSince = (before: ReturnType<OfferRegistry["binding"]>) => {
      const now = registry.binding(sessionID)
      return !!now && (now.offerID !== before?.offerID || now.scriptHandle !== before?.scriptHandle)
    }
    const effectiveSignal = signal ? AbortSignal.any([signal, disposeController.signal]) : disposeController.signal
    if (disposed || effectiveSignal.aborted) {
      return { ok: false, error: "Launch cancelled." }
    }
    // A new try starts clean: the previous one's error is not this one's.
    lastError.delete(sessionID)
    // The binding as the user left it when asking, before any install: a host attached meanwhile wins.
    const before = registry.binding(sessionID)

    // A wrong scene is said before any download, including the project scene chosen when none is named.
    const explicit = input.scenePath?.trim() || (input.createNew ? "" : listProjectScenes(projectDir)[0]?.path)
    const explicitPath = explicit
      ? isAbsolute(explicit)
        ? explicit
        : resolve(projectDir || process.cwd(), explicit)
      : ""
    // One stat, then the header of an existing file is read (metadata alone proves nothing, and a Git LFS pointer
    // is not a scene): a file removed meanwhile reads as missing, an unreadable path or a non-USD file as a problem,
    // before any download.
    let found: ReturnType<typeof statSync> | undefined
    let unreadable = false
    try {
      found = explicitPath ? statSync(explicitPath, { throwIfNoEntry: false }) : undefined
      if (found?.isFile()) unreadable = !hasUsdHeader(explicitPath)
    } catch {
      unreadable = true
    }
    const sceneProblem = !explicitPath
      ? null
      : !USD_EXTENSIONS.has(extname(explicitPath).toLowerCase())
        ? "Scene path must end with .usd, .usda, .usdc or .usdz."
        : unreadable
          ? "Selected USD scene cannot be read as USD (unreadable, or not a USD file such as a Git LFS pointer)."
          : found && !found.isFile()
            ? "Selected USD scene is not a file."
            : !found && !input.createNew
              ? "Selected USD scene file does not exist."
              : null
    if (sceneProblem) {
      lastError.set(sessionID, sceneProblem)
      return { ok: false, error: sceneProblem }
    }

    const runtimeDir = defaultRuntimeDir(env)
    const running = installInFlight()
    const missing = !resolveUsdPrevisBinary(env) || !hasValidRuntime(runtimeDir)
    // A caller not allowed to install (the agent without its install permission) starts no install: it joins one
    // in flight (its files may still be written), and a missing engine with none running is refused.
    if (!running && missing && input.installAllowed === false) {
      const msg = "The USD RTX engine is not installed: installing it needs the install permission."
      lastError.set(sessionID, msg)
      return { ok: false, error: msg }
    }
    if (running || missing) {
      // First launch: the engine and its NVIDIA runtime install themselves (one install for the whole daemon,
      // joined while it runs, even once its files start to appear). Stopping only stops this launch's wait.
      waitingInstall.add(sessionID)
      const installed = await new Promise<{ outcome: string; detail?: string } | null>((done) => {
        const onAbort = () => done(null)
        if (effectiveSignal.aborted) return onAbort()
        effectiveSignal.addEventListener("abort", onAbort, { once: true })
        // Always through the integration's own handler (WSL refusal), which joins an install in flight; a caller
        // not allowed to install only joins the running one.
        ;(input.installAllowed === false && running ? running : install())
          .catch((error: unknown) => ({
            outcome: "failed",
            detail: error instanceof Error ? error.message : String(error),
          }))
          .then((result) => {
            effectiveSignal.removeEventListener("abort", onAbort)
            done(result)
          })
      })
      waitingInstall.delete(sessionID)
      if (!installed || disposed || effectiveSignal.aborted) return { ok: false, error: "Launch cancelled." }
      if (installed.outcome !== "installed") {
        const msg = installed.detail || "Installing the USD RTX engine failed."
        lastError.set(sessionID, msg)
        return { ok: false, error: msg }
      }
    }
    const binary = resolveUsdPrevisBinary(env)
    if (!binary || !hasValidRuntime(runtimeDir)) {
      const msg = "The USD RTX engine is still missing after its installation."
      lastError.set(sessionID, msg)
      return { ok: false, error: msg }
    }

    let scenePath: string
    let createIfMissing = false
    if (explicitPath) {
      scenePath = explicitPath
      // Checked above; a scene removed during the install still opens as new only when asked.
      if (!existsSync(scenePath)) {
        if (!input.createNew) {
          const msg = "Selected USD scene file does not exist."
          lastError.set(sessionID, msg)
          return { ok: false, error: msg }
        }
        createIfMissing = true
      }
    } else {
      // Asked for a new scene, or the project has none.
      scenePath = chooseNewScenePath(projectDir, env)
      createIfMissing = true
    }

    const offerKey = `usd-managed-${randomBytes(8).toString("hex")}`
    launchingKeys.add(offerKey)
    const creating = createIfMissing ? scenePath : undefined
    if (creating) creatingScenes().add(creating)
    const args = ["--scene", scenePath, ...(createIfMissing ? ["--create-if-missing"] : [])]

    try {
      if (
        disposed ||
        effectiveSignal.aborted ||
        (verifyOwnership && !(await verifyOwnership())) ||
        disposed ||
        effectiveSignal.aborted
      ) {
        throw new Error("Launch cancelled or conversation ownership changed.")
      }
      // A host attached meanwhile (e.g. during the install) wins before any engine starts or scene is written.
      if (hostAttachedSince(before)) throw new Error("Another USD RTX host was attached while this one was starting.")

      const child = spawn(binary, args, {
        cwd: projectDir && existsSync(projectDir) ? projectDir : undefined,
        env: {
          ...env,
          OPENCODE_USD_OFFER_KEY: offerKey,
          USD_PREVIS_RUNTIME_DIR: runtimeDir,
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      })

      let stderrTail = ""
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000)
      })
      child.stdout?.on("data", (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000)
      })

      const entry: ManagedProcess = { child, sessionID, scenePath }
      managed.set(offerKey, entry)

      const killChild = () => {
        // A killed engine never withdraws an offer it already published: keep it unattachable until its
        // lease (as long as this reserve) runs out.
        const published = offerForKey(offerKey)
        if (published) stoppingOffers.set(published, Date.now() + STOPPING_RESERVE_MS)
        try {
          child.kill()
        } catch {
          // Ignore cleanup failure.
        }
        managed.delete(offerKey)
      }

      const offerID = await new Promise<string>((resolveOffer, rejectOffer) => {
        let settled = false
        const finish = (err: Error | null, id?: string) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          clearInterval(poll)
          unsubscribe()
          child.off("exit", onExit)
          child.off("error", onError)
          effectiveSignal.removeEventListener("abort", onAbort)
          if (err) rejectOffer(err)
          else resolveOffer(id as string)
        }

        const check = () => {
          const matched = offerForKey(offerKey)
          if (matched) finish(null, matched)
        }
        const onAbort = () => {
          killChild()
          finish(new Error("Launch cancelled."))
        }
        const onExit = (code: number | null) => {
          managed.delete(offerKey)
          const detail = stderrTail.trim().split(/\r?\n/).at(-1) || `usd-previs exited (${code ?? "signal"})`
          finish(new Error(detail))
        }
        const onError = (err: Error) => {
          managed.delete(offerKey)
          finish(err)
        }

        const unsubscribe = registry.onChange(() => {
          check()
          queueMicrotask(check)
        })
        const poll = setInterval(check, 50)
        const timer = setTimeout(() => {
          killChild()
          finish(new Error("Timed out waiting for usd-previs to initialize RTX."))
        }, STARTUP_TIMEOUT_MS)

        if (disposed || effectiveSignal.aborted) {
          onAbort()
          return
        }
        effectiveSignal.addEventListener("abort", onAbort, { once: true })
        child.on("exit", onExit)
        child.on("error", onError)
        check()
      })

      entry.offerID = offerID
      child.once("exit", () => managed.delete(offerKey))

      if (
        disposed ||
        effectiveSignal.aborted ||
        (verifyOwnership && !(await verifyOwnership())) ||
        disposed ||
        effectiveSignal.aborted
      ) {
        killChild()
        throw new Error("Launch cancelled or conversation ownership changed.")
      }
      if (hostAttachedSince(before)) {
        killChild()
        throw new Error("Another USD RTX host was attached while this one was starting.")
      }

      const attached = registry.attach(offerID, sessionID, true)
      if (attached.outcome !== "attached") {
        killChild()
        throw new Error(`Failed to attach usd-previs (${attached.outcome}).`)
      }
      // Stored for restarts without holding the launch open: the engine is attached already.
      void rememberAttachment(sessionID).catch(() => {})
      return { ok: true, offerID, scenePath }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      lastError.set(sessionID, msg)
      return { ok: false, error: msg }
    } finally {
      launchingKeys.delete(offerKey)
      if (creating) creatingScenes().delete(creating)
    }
  }

  const stop = async (
    sessionID: string,
    expectedOfferID?: string,
    verifyOwnership?: () => Promise<boolean>,
    cancelLaunch = false,
  ): Promise<{ ok: boolean }> => {
    const errorAtStop = lastError.get(sessionID)
    const launchesAtStop = launchesStarted.get(sessionID)
    const bound = registry.binding(sessionID)
    if (expectedOfferID && bound && bound.offerID !== expectedOfferID) {
      return { ok: false }
    }
    // Only the agent's stop cancels a launch in flight: the panel's stop aims at the host it shows and leaves
    // the conversation's next engine alone.
    if (cancelLaunch) cancels.get(sessionID)?.abort()
    const targetOfferID = bound?.offerID ?? expectedOfferID
    if (bound) {
      // Keep the stopping host out of auto-attach and the offer list until its offer is withdrawn.
      stoppingOffers.set(bound.offerID, Date.now() + STOPPING_RESERVE_MS)
      await requestHost(
        bound.endpoint,
        "shutdown",
        { script_handle: bound.scriptHandle },
        { timeoutMs: SHUTDOWN_RPC_TIMEOUT_MS },
      ).catch(() => {})
      if (verifyOwnership && !(await verifyOwnership())) {
        return { ok: false }
      }
      const stillBound = registry.binding(sessionID)
      if (!stillBound || (stillBound.offerID === bound.offerID && stillBound.scriptHandle === bound.scriptHandle)) {
        await forgetAttachment(sessionID).catch(() => {})
        // Re-checked after that wait, with nothing awaited before the detach.
        if (verifyOwnership && !(await verifyOwnership())) return { ok: false }
        const afterForget = registry.binding(sessionID)
        if (afterForget && afterForget.offerID === bound.offerID && afterForget.scriptHandle === bound.scriptHandle) {
          registry.detach(sessionID)
        }
      }
    }
    // Unbound, this conversation only stops engines no conversation can reach any more (offer gone or never
    // advertised): an engine still offered may now be attached to another conversation.
    // The engine's current offer comes from its key: a re-advertised engine gets a new offer ID.
    for (const [offerKey, entry] of managed) {
      if (entry.sessionID !== sessionID) continue
      const live = offerForKey(offerKey)
      if (targetOfferID && (live ?? entry.offerID) !== targetOfferID) continue
      if (!bound && live) continue
      managed.delete(offerKey)
      if (entry.child.exitCode === null && !entry.child.killed) {
        setTimeout(() => {
          if (entry.child.exitCode === null && !entry.child.killed) {
            try {
              entry.child.kill()
            } catch {
              // Ignore already-exited child.
            }
          }
        }, 600)
      }
    }
    // Stop clears only the error it found, never one a launch running or ending meanwhile reported.
    if (
      !pending.has(sessionID) &&
      launchesStarted.get(sessionID) === launchesAtStop &&
      lastError.get(sessionID) === errorAtStop
    ) {
      lastError.delete(sessionID)
    }
    return { ok: true }
  }

  const dispose = async () => {
    disposed = true
    disposeController.abort()
    for (const [offerKey, entry] of [...managed.entries()]) {
      managed.delete(offerKey)
      const bound = registry.binding(entry.sessionID)
      if (bound && entry.offerID && bound.offerID === entry.offerID) {
        await stop(entry.sessionID, entry.offerID).catch(() => {})
      }
      if (entry.child.exitCode === null && !entry.child.killed) {
        try {
          entry.child.kill()
        } catch {
          // Ignore already-exited child.
        }
      }
    }
  }

  const isStarting = (sessionID: string) => pending.has(sessionID)
  // The ID of the conversation's launch in progress, if any.
  const launchID = (sessionID: string) => launchIDs.get(sessionID) ?? null

  // The panel's Cancel: the launch it showed stops waiting (a shared install goes on for the others); a newer
  // launch of the conversation is left alone.
  const cancel = (sessionID: string, launchID: string) => {
    if (launchIDs.get(sessionID) === launchID) cancels.get(sessionID)?.abort()
  }

  return { statusFor, isReservedOffer, isStarting, launchID, start, waitForLaunch, cancel, stop, dispose }
}
