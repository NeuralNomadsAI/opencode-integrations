// OpenCode for USD RTX: RPC status contract, agentic Composer tools, and live viewport loop.
// Loading has no side effect: no socket, process, download, or installation; the host is reached
// only once a session is attached to an offer validated by hello.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import type { Plugin } from "@opencode/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"

import { closedMessage, crashReport, silentMessage } from "./closed.ts"
import { inspectHost, installHost } from "./host-install.ts"
import {
  type AttachmentStorage,
  buildPluginTools,
  createAttachments,
  createHostSession,
  createIntegrationRpc,
  HELLO_TIMEOUT_MS,
  type HostError,
  hostErrorWith,
  type IntegrationMarker,
  isWslDaemon,
  loadMethodRegistry,
  type OfferRegistry,
  registerPluginTools,
  requestHost,
  type SessionBindings,
  sharedOfferRegistry,
  type ToolContent,
  trackAdvertise,
} from "./kit.ts"
import { createUsdLauncher } from "./launcher.ts"
import { type EntryPut, methodAttacher } from "./method.ts"
import { readOptions, type UsdOptions } from "./options.ts"
import { methodsDir, packageRoot, panelDir } from "./paths.ts"

export const APP = "usd"
const NAMESPACE_DESCRIPTION =
  "OpenUSD RTX Composer (usd-previs): agent-driven 3D viewport, raycast picking, typed USD scene edits, and undo."

export const PERMISSIONS = {
  attach: "usd_attach",
  install: "usd_install_host",
  apply: "usd_apply",
} as const

const MAX_TEXT = 100_000

const HINTS: Record<string, string> = {
  stale_handle: "The attached usd-previs instance changed: call usd_hosts to see available USD scenes.",
  stale_revision: "The USD stage changed since your last read: call usd_context and use its revision.",
  mode_conflict:
    "The user currently holds the viewport camera (camera_mode: user). Read usd_context to see their view, ask them to hand the camera back, or pass force: true if explicitly asked.",
  busy: "usd-previs is busy rendering or reloading: try again shortly.",
  method_not_found: "The attached usd-previs build lacks this method: update usd-previs.",
  invalid_args: "usd-previs refused the request.",
  unreachable: "The attached usd-previs host is unreachable: it may have closed.",
  timeout: "usd-previs did not answer in time: call usd_context before retrying.",
  cancelled: "The request was cancelled: call usd_context before acting again.",
}

const hostError = hostErrorWith(HINTS, "USD RTX", (error: HostError) =>
  error.message.replace(/^Host refused the request \([^)]*\)[.:]?\s*/, ""),
)

export type UsdDeps = {
  env?: NodeJS.ProcessEnv
  registry?: OfferRegistry
  now?: () => number
  wsl?: () => boolean
}

type PackageJson = { version: string; opencodeIntegration: IntegrationMarker }

export function readPackage(): PackageJson {
  return JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as PackageJson
}

export function createRegistry(marker: IntegrationMarker): OfferRegistry {
  const host = marker.host as NonNullable<IntegrationMarker["host"]>
  return sharedOfferRegistry(APP, {
    expected: { protocol: host.protocol, range: host.range, appVersions: host.appVersions },
    hello: (endpoint, scriptHandle) =>
      requestHost(endpoint, "hello", { script_handle: scriptHandle }, { timeoutMs: HELLO_TIMEOUT_MS }),
  })
}

function bounded(text: string) {
  return text.length > MAX_TEXT
    ? `${text.slice(0, MAX_TEXT)}\n[truncated: ${text.length - MAX_TEXT} more characters]`
    : text
}

const json = (value: unknown) => bounded(JSON.stringify(value))

const MAX_SNAPSHOT_BASE64 = 16 * 1024 * 1024

function saveSnapshotFile(base64Png: string, sessionID: string): string {
  if (base64Png.length > MAX_SNAPSHOT_BASE64) {
    throw new Error("USD snapshot exceeds maximum allowed size")
  }
  const dir = join(tmpdir(), "opencode-usd-snapshots")
  mkdirSync(dir, { recursive: true })
  const safeSession = sessionID.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32)
  const file = join(dir, `usd-${safeSession}-${Date.now()}.png`)
  writeFileSync(file, Buffer.from(base64Png, "base64"))
  return file
}

const PANEL_MODULE_RE = /^[a-z][a-z0-9_-]{0,39}\.(?:js|ts|jsx|tsx|json)$/

function readPanelBundle(): { manifest: Record<string, unknown>; description: string; files: Record<string, string> } {
  const manifest = JSON.parse(readFileSync(join(panelDir, "manifest.json"), "utf8")) as Record<string, unknown>
  const files: Record<string, string> = {}
  for (const name of readdirSync(panelDir)) {
    if (name === "manifest.json" || !PANEL_MODULE_RE.test(name)) continue
    files[name] = readFileSync(join(panelDir, name), "utf8")
  }
  return { manifest, description: NAMESPACE_DESCRIPTION, files }
}

export async function setupUsd(ctx: Plugin.Context, deps: UsdDeps = {}) {
  const env = deps.env ?? process.env
  const options: UsdOptions = readOptions(ctx.options as Record<string, unknown> | undefined, env)
  const pkg = readPackage()
  const marker = pkg.opencodeIntegration
  const registry = deps.registry ?? createRegistry(marker)
  const manifests = loadMethodRegistry(methodsDir)
  const wsl = deps.wsl ?? isWslDaemon

  const rpc = createIntegrationRpc({
    marker,
    version: pkg.version,
    registry,
    nativeSession: {
      location: ctx.location,
      get: ctx.session?.get ? (input) => ctx.session.get(input as Parameters<typeof ctx.session.get>[0]) : undefined,
    },
    inspectHost: async () => inspectHost(env),
    installHost: async () => installHost(marker, pkg.version, env),
    wsl: deps.wsl,
  })
  const bindings = rpc.bindings as SessionBindings
  const attachments = createAttachments({
    app: APP,
    registry,
    storage: (ctx as unknown as { storage?: AttachmentStorage }).storage,
    now: deps.now,
    owns: (sessionID) => bindings.snapshot(sessionID),
  })
  const resolveSessionDir = async (sessionID: string, signal?: AbortSignal): Promise<string | undefined> => {
    if (sessionID && ctx.session?.get && !signal?.aborted) {
      let timer: ReturnType<typeof setTimeout> | undefined
      let onAbort: (() => void) | undefined
      try {
        const bounded = new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 2_000)
          onAbort = () => resolve(null)
          signal?.addEventListener("abort", onAbort, { once: true })
        })
        const info = (await Promise.race([
          ctx.session.get({ sessionID } as Parameters<typeof ctx.session.get>[0]),
          bounded,
        ])) as { directory?: unknown; location?: { directory?: unknown } } | null
        if (!signal?.aborted) {
          if (typeof info?.directory === "string" && info.directory) return info.directory
          if (typeof info?.location?.directory === "string" && info.location.directory) return info.location.directory
        }
      } catch {
        // Fall back to plugin context directory.
      } finally {
        clearTimeout(timer)
        if (onAbort) signal?.removeEventListener("abort", onAbort)
      }
    }
    return ctx.location?.directory
  }
  const launcher = createUsdLauncher({
    env,
    registry,
    rememberAttachment: (sessionID) => attachments.remember(sessionID),
    forgetAttachment: (sessionID) => attachments.forget(sessionID),
  })

  const instructions = (ctx as unknown as { session?: { instructions?: { entry?: { put?: EntryPut } } } }).session
  const put = instructions?.instructions?.entry?.put
  const attachMethod = methodAttacher(put ? (input) => put.call(instructions?.instructions?.entry, input) : undefined)

  const hostSession = createHostSession({
    texts: {
      appName: "USD RTX",
      app: APP,
      part: "usd-previs",
      partKind: "usd-previs",
      noneOffered:
        "No usd-previs instance is offered: launch `usd-previs --scene <file.usda>` (run `usd-previs install-runtime` first if needed).",
      installHint: "update usd-previs to match this plugin version",
    },
    registry,
    bindings,
    attachments,
    attachMethod,
    crash: { crashReport, closedMessage, silentMessage },
    wsl: deps.wsl ?? (() => isWslDaemon()),
    requestTimeoutMs: options.requestTimeoutMs,
    hostError,
  })
  const { callHost, maintain, ticket } = hostSession

  const viewportSignal = (signal?: AbortSignal) => {
    const timeout = AbortSignal.timeout(15_000)
    return signal ? AbortSignal.any([signal, timeout]) : timeout
  }

  const verifyOwnership = async (sessionID: string, signal?: AbortSignal) => {
    const authority = await bindings.snapshot(sessionID, signal)
    return Boolean(authority && !signal?.aborted && registry.current(authority))
  }

  // Read-only state discovery: goes through hostSession.ticket + callHost so opening the panel restores a saved
  // attachment or auto-attaches the sole free compatible host (same as a first tool call) and tags the response
  // with the exact offer_id that answered.
  const readViewportState = async (input: unknown, signal?: AbortSignal): Promise<unknown> => {
    const payload = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>
    const { sessionID, integration: _int, script_handle: _sh, expected_offer_id: _eo, ...params } = payload
    if (typeof sessionID !== "string" || !sessionID) return { status: "unavailable" }
    const context = {
      sessionID,
      agent: "panel",
      messageID: "panel",
      id: "panel",
      signal: viewportSignal(signal),
    } as unknown as ToolContext
    try {
      const held = await ticket(context)
      const out = await callHost(context, "context", { session_id: sessionID, ...params }, 10_000, held)
      const current = registry.binding(sessionID)
      if (!current || current.offerID !== held.bound.offerID || current.scriptHandle !== held.bound.scriptHandle) {
        return { status: "unavailable" }
      }
      return out && typeof out === "object"
        ? { ...(out as Record<string, unknown>), offer_id: held.bound.offerID }
        : out
    } catch {
      return { status: "unavailable" }
    }
  }

  // Frames and commands act only on an already-bound verified host: never silently auto-attach another host
  // if the previously viewed one disappeared, and honor expected_offer_id when the panel names the host it displays.
  const callBoundViewport = async (
    method: "context" | "viewport_frame" | "viewport_input" | "viewport_settings" | "focus" | "open_scene",
    input: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    const payload = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>
    const { sessionID, integration: _int, script_handle: _sh, expected_offer_id: expectedOfferID, ...params } = payload
    if (typeof sessionID !== "string" || !sessionID) return { status: "unavailable" }
    const callSignal = viewportSignal(signal)
    try {
      const { authority, bound } = await bindings.binding(sessionID, callSignal)
      if (callSignal.aborted || !registry.current(authority)) return { status: "unavailable" }
      if (typeof expectedOfferID === "string" && expectedOfferID && bound.offerID !== expectedOfferID) {
        return { status: "unavailable" }
      }
      const out = await requestHost(
        bound.endpoint,
        method,
        { ...params, session_id: sessionID, script_handle: bound.scriptHandle },
        { signal: callSignal, timeoutMs: 10_000 },
      )
      if (method === "context") {
        const current = registry.binding(sessionID)
        if (!current || current.offerID !== bound.offerID || current.scriptHandle !== bound.scriptHandle) {
          return { status: "unavailable" }
        }
        return out && typeof out === "object" ? { ...(out as Record<string, unknown>), offer_id: bound.offerID } : out
      }
      return out
    } catch {
      return { status: "unavailable" }
    }
  }

  const handlers: Record<string, (input: unknown, context?: { signal?: AbortSignal }) => Promise<unknown>> = {
    ...rpc.handlers,
    advertise: trackAdvertise(registry, (input) => rpc.handlers.advertise?.(input) as Promise<unknown>, APP),
    attachHost: async (input: unknown, context?: { signal?: AbortSignal }) => {
      const result = (await rpc.handlers.attachHost?.(input, context)) as { outcome?: string }
      const sessionID = (input as { sessionID?: unknown } | null)?.sessionID
      if (result?.outcome === "attached" && typeof sessionID === "string") await attachments.remember(sessionID)
      return result
    },
    detachHost: async (input: unknown, context?: { signal?: AbortSignal }) => {
      const sessionID = (input as { sessionID?: unknown } | null)?.sessionID
      if (typeof sessionID === "string" && (await bindings.snapshot(sessionID, context?.signal)))
        await attachments.forget(sessionID)
      return rpc.handlers.detachHost?.(input, context)
    },
    viewportState: async (input, context) => {
      const rec = input && typeof input === "object" ? (input as Record<string, unknown>) : {}
      const sessionID = typeof rec.sessionID === "string" ? rec.sessionID : ""
      if (sessionID) {
        const live = (await readViewportState(input, context?.signal)) as { status?: unknown } | null
        if (live && live.status !== "unavailable") return live
      }
      const projectDir = await resolveSessionDir(sessionID, context?.signal)
      return {
        status: "unavailable",
        ...launcher.statusFor(sessionID, projectDir),
      }
    },
    viewportFrame: (input, context) => callBoundViewport("viewport_frame", input, context?.signal),
    viewportInput: async (input, context) => {
      const rec = input && typeof input === "object" ? (input as Record<string, unknown>) : {}
      const sessionID = typeof rec.sessionID === "string" ? rec.sessionID : ""
      if (rec.kind === "launch") {
        if (!sessionID) return { status: "error", error: "Missing sessionID." }
        if (!(await verifyOwnership(sessionID, context?.signal))) return { status: "unavailable" }
        const projectDir = await resolveSessionDir(sessionID, context?.signal)
        const launched = await launcher.start({
          sessionID,
          scenePath: typeof rec.scene === "string" ? rec.scene : undefined,
          createNew: rec.new_scene === true,
          projectDir,
          signal: context?.signal,
          verifyOwnership: () => verifyOwnership(sessionID, context?.signal),
        })
        if (!launched.ok) {
          return {
            status: "unavailable",
            ...launcher.statusFor(sessionID, projectDir),
            error: launched.error,
          }
        }
        return callBoundViewport("context", { sessionID, expected_offer_id: launched.offerID }, context?.signal)
      }
      if (rec.kind === "attach_offer") {
        const offerID = typeof rec.offer_id === "string" ? rec.offer_id : ""
        if (!sessionID || !offerID) return { status: "unavailable" }
        const authority = await bindings.snapshot(sessionID, context?.signal)
        const attached =
          authority && !context?.signal?.aborted && registry.current(authority)
            ? registry.attach(offerID, sessionID, true)
            : null
        if (attached?.outcome === "attached") {
          await attachments.remember(sessionID)
          return callBoundViewport("context", { sessionID, expected_offer_id: offerID }, context?.signal)
        }
        const projectDir = await resolveSessionDir(sessionID, context?.signal)
        return {
          status: "unavailable",
          ...launcher.statusFor(sessionID, projectDir),
        }
      }
      if (rec.kind === "stop") {
        const expectedOfferID = typeof rec.expected_offer_id === "string" ? rec.expected_offer_id : undefined
        if (sessionID && (await verifyOwnership(sessionID, context?.signal))) {
          await launcher.stop(sessionID, expectedOfferID)
        }
        const projectDir = await resolveSessionDir(sessionID, context?.signal)
        return {
          status: "unavailable",
          ...launcher.statusFor(sessionID, projectDir),
        }
      }
      if (rec.kind === "open_scene") {
        const { kind: _k, ...rest } = rec
        return callBoundViewport("open_scene", rest, context?.signal)
      }
      if (rec.kind === "settings") {
        const { kind: _k, ...rest } = rec
        return callBoundViewport("viewport_settings", rest, context?.signal)
      }
      if (rec.kind === "focus") {
        const { kind: _k, ...rest } = rec
        return callBoundViewport("focus", rest, context?.signal)
      }
      return callBoundViewport("viewport_input", input, context?.signal)
    },
    panelBundle: async () => readPanelBundle(),
  }

  const assert = async (
    context: ToolContext,
    action: string,
    resources: string[],
    metadata?: Record<string, unknown>,
  ) => {
    await ctx.permission.assert({
      sessionID: context.sessionID,
      agent: context.agent,
      action,
      resources,
      ...(metadata ? { metadata } : {}),
      source: { type: "tool", messageID: context.messageID, id: context.id },
    } as Parameters<typeof ctx.permission.assert>[0])
  }

  const call = (context: ToolContext, method: string, params: Record<string, unknown>, timeoutMs?: number) =>
    callHost(context, method, { session_id: context.sessionID, ...params }, timeoutMs)

  const executors: Record<
    string,
    (args: Record<string, unknown>, context: ToolContext) => Promise<string | ToolContent[]>
  > = {
    async usd_hosts(args, context) {
      const out = await hostSession.hosts(args, context, {
        allow: (held, offer) => assert(held, PERMISSIONS.attach, [offer.label], { label: offer.label }),
        status: () => rpc.status(),
        list: "hosts",
      })
      return json(out)
    },

    async usd_context(_args, context) {
      const out = (await call(context, "context", {})) as Record<string, unknown>
      if (out && typeof out === "object" && ("direct_stream" in out || "direct_shm" in out)) {
        const { direct_stream: _ds, direct_shm: _shm, ...safe } = out
        return json(safe)
      }
      return json(out)
    },

    async usd_tree(args, context) {
      return json(await call(context, "tree", args))
    },

    async usd_inspect(args, context) {
      return json(await call(context, "inspect", args))
    },

    async usd_camera(args, context) {
      return json(await call(context, "camera", args))
    },

    async usd_pick_screen(args, context) {
      return json(await call(context, "pick_screen", args))
    },

    async usd_focus(args, context) {
      return json(await call(context, "focus", args))
    },

    async usd_apply(args, context) {
      const summary = typeof args.summary === "string" && args.summary ? args.summary : "Apply USD operations"
      await assert(context, PERMISSIONS.apply, [summary], { command_id: args.command_id })
      return json(await call(context, "apply", args))
    },

    async usd_undo(args, context) {
      const direction = args.direction === "redo" ? "redo" : "undo"
      return json(await call(context, direction, {}))
    },

    async usd_save(_args, context) {
      await assert(context, PERMISSIONS.apply, ["Save USD stage"])
      return json(await call(context, "save", {}))
    },

    async usd_viewport(args, context) {
      const action = typeof args.action === "string" ? args.action : "snapshot"
      if (action === "start") {
        const target = typeof args.path === "string" && args.path ? args.path : "Start USD RTX engine"
        await assert(context, PERMISSIONS.apply, [target])
        if (!(await verifyOwnership(context.sessionID, context.signal))) {
          throw new Error("This conversation's ownership is unverifiable: try again.")
        }
        const projectDir = await resolveSessionDir(context.sessionID, context.signal)
        const launched = await launcher.start({
          sessionID: context.sessionID,
          scenePath: typeof args.path === "string" ? args.path : undefined,
          createNew: args.create_new === true,
          projectDir,
          signal: context.signal,
          verifyOwnership: () => verifyOwnership(context.sessionID, context.signal),
        })
        if (!launched.ok) throw new Error(launched.error)
        return json(launched)
      }
      if (action === "stop") {
        await assert(context, PERMISSIONS.apply, ["Stop USD RTX engine"])
        if (!(await verifyOwnership(context.sessionID, context.signal))) {
          throw new Error("This conversation's ownership is unverifiable: try again.")
        }
        return json(await launcher.stop(context.sessionID))
      }
      if (action === "open_scene") {
        const target = typeof args.path === "string" && args.path ? args.path : "Open USD scene"
        await assert(context, PERMISSIONS.apply, [target])
        return json(await call(context, "open_scene", { path: args.path }))
      }
      if (action === "reload") {
        return json(await call(context, "reload", {}))
      }
      if (action === "settings") {
        const { action: _ignored, ...rest } = args
        return json(await call(context, "viewport_settings", rest))
      }
      // Default: snapshot (returns PNG attachment + metadata so the agent sees the RTX render)
      const samples = typeof args.samples === "number" ? args.samples : 4
      const result = (await call(context, "snapshot", { samples })) as {
        mime?: string
        width?: number
        height?: number
        render_ms?: number
        revision?: number
        camera?: unknown
        camera_mode?: string
        data_base64?: string
      }
      if (typeof result.data_base64 === "string" && result.data_base64.length > 0) {
        const file = saveSnapshotFile(result.data_base64, context.sessionID)
        const { data_base64: _strip, ...meta } = result
        return [
          { type: "text", text: json(meta) },
          {
            type: "file",
            uri: pathToFileURL(file).href,
            mime: result.mime ?? "image/png",
            name: "usd-viewport.png",
          },
        ]
      }
      return json(result)
    },
  }

  const allTools = buildPluginTools(
    manifests.list().filter((manifest) => manifest.domain === "tools"),
    APP,
    async (manifest, args, context) => {
      const fn = executors[manifest.name]
      if (!fn) throw new Error(`Missing USD executor for ${manifest.name}`)
      try {
        return await fn(args, context)
      } catch (error) {
        throw hostError(error)
      }
    },
  )

  const registrations: Array<{ dispose: () => Promise<void> }> = []
  let disconnect = () => {}
  let unsubscribe = () => {}
  const cleanup = async () => {
    unsubscribe()
    disconnect()
    await launcher.dispose().catch(() => {})
    for (const registration of registrations.splice(0).reverse()) await registration.dispose().catch(() => {})
  }
  const rpcDef = {
    ...rpc.definition,
    methods: {
      ...rpc.definition.methods,
      viewportState: { input: { type: "object" }, output: { type: "object" } },
      viewportFrame: { input: { type: "object" }, output: { type: "object" } },
      viewportInput: { input: { type: "object" }, output: { type: "object" } },
      panelBundle: { input: { type: "object" }, output: { type: "object" } },
    },
  }

  try {
    await attachments.load()
    const registration = await ctx.rpc.register(rpcDef as never, handlers as never)
    registrations.push(registration)
    disconnect = rpc.connect(registration as never)
    registrations.push(
      await ctx.tool.transform((editor) => registerPluginTools(editor, APP, NAMESPACE_DESCRIPTION, allTools)),
    )
    unsubscribe = registry.onChange(() => void maintain())
    void maintain()
  } catch (error) {
    await cleanup()
    throw error
  }

  void options
  void wsl

  return Object.assign(cleanup, {
    internals: { registry, rpc, handlers, tools: allTools, executors, options, attachments, maintain },
  })
}
