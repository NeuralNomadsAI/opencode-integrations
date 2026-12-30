// OpenCode for Blender: RPC status contract, tools and the working method. Loading has no side effect:
// no socket, process, download or installation (PKG-6); the host is reached only once a session is
// attached to an offer validated by hello.

import { randomUUID } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, mkdtemp, rmdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

import type { Plugin } from "@opencode/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"

import { type AttachmentStorage, createAttachments, trackAdvertise } from "./attachments.ts"
import { closedMessage, crashReport, silentMessage } from "./closed.ts"
import { domainRequest, isDomainTool, isProjectAction, productionRequest } from "./domains.ts"
import { panelBundle } from "./headless.ts"
import { extensionsDir, inspectHost, installHost } from "./host-install.ts"
import { createJobs } from "./jobs.ts"
import {
  buildPluginTools,
  createHostSession,
  createIntegrationRpc,
  HELLO_TIMEOUT_MS,
  HostError,
  type HostExpectation,
  type HostSessionOptions,
  hostErrorWith,
  type IntegrationMarker,
  isWslDaemon,
  loadMethodRegistry,
  type NativeSessionReader,
  type OfferRegistry,
  offerRegistryName,
  readScript,
  registerPluginTools,
  requestHost,
  type SessionBindings,
  sharedOfferRegistry,
  type ToolContent,
} from "./kit.ts"
import { LEGACY_PORT, LegacyDetector } from "./legacy.ts"
import { type EntryPut, methodAttacher } from "./method.ts"
import { type BlenderOptions, readOptions } from "./options.ts"
import { defaultPathEnv, methodsDir, type PathEnv, packageRoot } from "./paths.ts"
import { auditedCode, type ProgramName, programCode } from "./programs.ts"
import { projectTools } from "./project.ts"
import { renderSlot } from "./resources.ts"
import { addTask, cancelTask, getTask, type RenderStart, taskStatus, waitTask } from "./tasks.ts"
import { validatePlan } from "./validate.ts"
import { createWorkspace } from "./workspace.ts"

export const APP = "blender"
// Locations of one daemon share desktop offers. Link checks the revision again
// on Blender's main thread, including requests from a different daemon.
const shared = globalThis as { __blenderWriters?: Set<string> }
shared.__blenderWriters ??= new Set<string>()
const desktopWriters = shared.__blenderWriters
function visibilityPassed(request: unknown, result: unknown) {
  if (!request) return true
  const check = result as { visible?: boolean; frames?: { visible: boolean }[] } | undefined
  return check?.frames
    ? check.frames.length > 0 && check.frames.every((row) => row.visible === true)
    : check?.visible === true
}
const NAMESPACE_DESCRIPTION =
  "Blender via OpenCode Link. blender_hosts headless:auto keeps the selected target, otherwise prefers a free desktop then headless. Use background or interactive for an explicit choice. Inspect Blender before coding."

export const PERMISSIONS = {
  attach: "blender_attach",
  install: "blender_install_host",
  executeCode: "blender_execute_code",
  import: "blender_import",
} as const

// The Lab tools the add-on runs (host method lab_tool, their code bundled in the add-on).
export const LAB_TOOLS = [
  "get_objects_summary",
  "get_object_detail_summary",
  "get_blendfile_summary_datablocks",
  "get_blendfile_summary_missing_files",
  "get_blendfile_summary_of_linked_libraries",
  "get_blendfile_summary_path_info",
  "get_blendfile_summary_usage_guess",
  "get_screenshot_of_area_as_image",
  "get_screenshot_of_window_as_image",
  "get_screenshot_of_window_as_json",
  "jump_to_tab_by_name",
  "jump_to_tab_by_space_type",
  "jump_to_view3d_object_by_name",
  "jump_to_view3d_object_data_by_name",
  "render_thumbnail_to_path",
  "render_viewport_to_path",
] as const

const MAX_TEXT = 100_000
const VERIFY_TIMEOUT_MS = 600_000
// A save that failed while the .blend was briefly held by another process, retried once after SAVE_RETRY_MS.
export const TRANSIENT_SAVE = /unable to make version backup|file saved with @/i
export const SAVE_RETRY_MS = 1_000
// Longest wait of one blender_render call that follows a task.
export const RENDER_WAIT_MAX_S = 3_600

const HINTS: Record<string, string> = {
  stale_handle:
    "The attached Blender opened another document: call blender_context again (blender_hosts shows the open Blenders).",
  stale_revision: "The document changed since your last read: call blender_context and use its revision.",
  expectation_failed: "An expect clause does not hold: nothing was changed.",
  mode_conflict: "Blender is not in Object mode: ask the user to leave Edit or Sculpt mode.",
  busy: "Blender is busy (a modal operator, render or dialog): try again shortly.",
  quarantined:
    "OpenCode Link stopped accepting changes after a failed restoration: the user must check the scene and press Reset OpenCode Link.",
  method_disabled: "Code execution is not available in the attached Blender.",
  unreachable: "The attached Blender is unreachable: it may have closed or stopped offering the session.",
  timeout:
    "Blender did not answer in time; the change may still complete. Call blender_context, then retry with the same command_id if it did not: a replayed command_id applies nothing twice.",
  cancelled:
    "The request was cancelled; a change may still complete in Blender. Call blender_context, then retry with the same command_id if it did not.",
}

export type BlenderDeps = {
  env?: NodeJS.ProcessEnv
  paths?: PathEnv
  // A private registry and clock for tests; the daemon shares one registry across Locations.
  registry?: OfferRegistry
  // The clock of the stored attachments' lease, for tests.
  now?: () => number
  legacyPort?: number
  wsl?: () => boolean
}

type PackageJson = { version: string; opencodeIntegration: IntegrationMarker }

export function readPackage(): PackageJson {
  return JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as PackageJson
}

// The longest script blender_execute_code reads from a file, and its reading (the kit's).
export { readScript, SCRIPT_MAX_BYTES } from "./kit.ts"

// The add-on's explanation follows the hint (HostError.detail: bounded, without path separators).
const hostError = hostErrorWith(HINTS, "Blender", (error) => error.detail ?? "")

function bounded(text: string) {
  return text.length > MAX_TEXT
    ? `${text.slice(0, MAX_TEXT)}\n[truncated: ${text.length - MAX_TEXT} more characters]`
    : text
}

// After a save: what reads the file back, as written on disk (the open document can differ from it).
export function verifySavedHint(saved: true | string) {
  return `blender_verify with saved: ${saved === true ? "true" : JSON.stringify(saved)} reads what this file holds.`
}

function json(value: unknown) {
  return bounded(JSON.stringify(value))
}

// The add-on's hello takes no parameter: its code execution is gated by OpenCode's permission (SEC-3).
export function helloParams(_options: BlenderOptions) {
  return {}
}

// The name of the offer list shared by the daemon's Locations. It carries the add-on contract the list judges
// hellos by: after an upgrade without restarting OpenCode, an older plugin version stays loaded in the same
// process, and a list keyed by the application alone would judge this version's add-on by the older range.
export function registryName(expected: HostExpectation) {
  return offerRegistryName(APP, expected)
}

export function createRegistry(marker: IntegrationMarker, options: BlenderOptions): OfferRegistry {
  const host = marker.host as NonNullable<IntegrationMarker["host"]>
  const expected = { protocol: host.protocol, range: host.range, appVersions: host.appVersions }
  return sharedOfferRegistry(APP, {
    expected,
    hello: (endpoint) => requestHost(endpoint, "hello", helloParams(options), { timeoutMs: HELLO_TIMEOUT_MS }),
  })
}

// A fixed program's run: its result, with what the open document's file lacks and what a save wrote.
type ProgramRun = { result?: unknown; unsaved?: unknown; saved?: boolean; saved_steps?: string[] }

export async function setupBlender(ctx: Plugin.Context, deps: BlenderDeps = {}) {
  const env = deps.env ?? process.env
  const paths = deps.paths ?? defaultPathEnv()
  const options = readOptions(ctx.options as Record<string, unknown> | undefined, env)
  const pkg = readPackage()
  const marker = pkg.opencodeIntegration
  const registry = deps.registry ?? createRegistry(marker, options)
  const extensions = () => extensionsDir(options.hostInspectionDir, paths)
  const manifests = loadMethodRegistry(methodsDir)

  let emitStatus: () => void = () => {}
  const legacy = new LegacyDetector(paths, deps.legacyPort ?? LEGACY_PORT, () => emitStatus())

  const nativeSession: NativeSessionReader = {
    location: ctx.location,
    get: ctx.session?.get ? (input) => ctx.session.get(input as Parameters<typeof ctx.session.get>[0]) : undefined,
  }
  const rpc = createIntegrationRpc({
    marker,
    version: pkg.version,
    registry,
    nativeSession,
    inspectHost: async () => inspectHost(extensions()),
    installHost: async () => {
      void legacy.refresh()
      return installHost(marker, extensions())
    },
    wsl: deps.wsl,
    notices: async () => (legacy.found() ? ["legacy_install"] : []),
  })
  const bindings = rpc.bindings as SessionBindings
  // Attachments kept across an OpenCode restart (attachments.ts), in the plugin's storage.
  const storage = (ctx as unknown as { storage?: AttachmentStorage }).storage
  const attachments = createAttachments({
    registry,
    storage,
    now: deps.now,
    owns: (sessionID) => bindings.snapshot(sessionID),
  })
  const handlers: Record<string, (input: unknown, context?: { signal?: AbortSignal }) => Promise<unknown>> = {
    ...rpc.handlers,
    hosts: async (input: unknown) => {
      void legacy.refresh()
      return rpc.handlers.hosts?.(input)
    },
    advertise: trackAdvertise(registry, (input) => rpc.handlers.advertise?.(input) as Promise<unknown>),
    attachHost: async (input: unknown, context?: { signal?: AbortSignal }) => {
      const result = (await rpc.handlers.attachHost?.(input, context)) as { outcome?: string }
      const sessionID = (input as { sessionID?: unknown } | null)?.sessionID
      if (result?.outcome === "attached" && typeof sessionID === "string") {
        await attachments.remember(sessionID)
        workspace.panelChoice(sessionID)
      }
      return result
    },
    // The stored attachment goes first, once the session is verifiably this Location's: the detach's own change
    // event must not find it and attach the conversation back.
    detachHost: async (input: unknown, context?: { signal?: AbortSignal }) => {
      const sessionID = (input as { sessionID?: unknown } | null)?.sessionID
      if (typeof sessionID === "string" && (await bindings.snapshot(sessionID, context?.signal)))
        await attachments.forget(sessionID)
      return rpc.handlers.detachHost?.(input, context)
    },
  }

  const assert = async (
    context: ToolContext,
    action: string,
    resources: string[],
    metadata?: Record<string, unknown>,
  ) => {
    const origin = workspace.origin(context.sessionID)
    const check = origin && action !== PERMISSIONS.attach ? workspace.fence(context.sessionID) : undefined
    await ctx.permission.assert({
      sessionID: context.sessionID,
      agent: context.agent,
      action,
      resources,
      ...(metadata || origin ? { metadata: { ...metadata, ...(origin ? { origin } : {}) } } : {}),
      source: { type: "tool", messageID: context.messageID, id: context.id },
    } as Parameters<typeof ctx.permission.assert>[0])
    check?.()
  }

  // The method joins a conversation when it uses a Blender (an instructions entry, where OpenCode has them).
  const session = (ctx as unknown as { session?: { instructions?: { entry?: { put?: EntryPut } } } }).session
  const put = session?.instructions?.entry?.put
  const attachMethod = methodAttacher(put ? (input) => put.call(session?.instructions?.entry, input) : undefined)

  // The conversations' attached Blender and its calls (the kit's host session): ownership, automatic and
  // restored attachment, and what a call says of a Blender that crashed, closed or does not answer.
  const wsl = deps.wsl ?? (() => isWslDaemon())
  const defaults: HostSessionOptions = {
    texts: {
      appName: "Blender",
      app: APP,
      part: "OpenCode Link",
      partKind: "add-on",
      noneOffered:
        "No Blender is offered to this service. In Blender 5.3+, check OpenCode Link preferences: enable the add-on, verify the service name and offer status. Desktop discovery is independent of headless capacity.",
      installHint: `install OpenCode Link ${pkg.version} (blender_install_host) and restart Blender`,
    },
    registry,
    bindings,
    attachments,
    attachMethod,
    crash: { crashReport, closedMessage, silentMessage },
    wsl,
    requestTimeoutMs: options.requestTimeoutMs,
    hostError,
  }
  const hostSession = createHostSession(defaults)
  const workspace = createWorkspace(marker, options.blenderExecutable, nativeSession, defaults, hostSession, storage)
  const project = projectTools(ctx.location.directory)
  const inspections = new Map<string, string>()
  const imports = new Map<string, NonNullable<ReturnType<typeof workspace.origin>>>()
  const jobs = createJobs()
  const { hello } = hostSession
  const attachedTo = (id: string) => workspace.host(id).attachedTo(id)
  const ticket = async (context: ToolContext) => {
    const id = context.sessionID
    workspace.guard(id)
    const host = workspace.host(id)
    const held = await host.ticket(context)
    workspace.guard(id)
    if (workspace.host(id) !== host) throw new Error("Blender target changed during attachment.")
    return held
  }
  const revisions = new Map<string, { key: string; revision: number }>()
  const callHost: typeof hostSession.callHost = async (context, method, params, timeout, captured) => {
    const id = context.sessionID
    workspace.guard(id)
    const host = workspace.host(id)
    if (host !== hostSession) return host.callHost(context, method, params, timeout, captured)
    const held = captured ?? (await ticket(context))
    workspace.guard(id)
    const key = held.bound.scriptHandle
    const prior = revisions.get(id)
    const write =
      method === "apply" ||
      method === "lab_tool" ||
      (method === "execute_code" && (params.read_only !== true || params.guard_write === true))
    if (write) {
      if (desktopWriters.has(key))
        throw new Error("Another operation is writing this document. Read blender_context before retrying.")
      if (hostSession.heldElsewhere(held.bound.offerID, id) && prior?.key !== key)
        throw new Error("Shared Blender: read blender_context before writing.")
      if (prior?.key === key && (method !== "apply" || params.if_revision === undefined))
        params = { ...params, if_revision: prior.revision }
      desktopWriters.add(key)
    }
    try {
      const result = await host.callHost(context, method, params, timeout, held)
      const revision = (result as { revision?: number })?.revision
      if (typeof revision === "number" && (method === "scene" || write)) revisions.set(id, { key, revision })
      return result
    } finally {
      if (write) desktopWriters.delete(key)
    }
  }
  // Resolve once per task. Never redirect a later edit because a window opened or closed.
  const routed = new Set<string>()
  const starting = new Map<string, Promise<unknown>>()
  function auto(context: ToolContext) {
    const id = context.sessionID
    let pending = starting.get(id)
    if (!pending) {
      pending = route(context, "auto").finally(() => starting.delete(id))
      starting.set(id, pending)
    }
    return pending
  }
  async function route(context: ToolContext, mode: string) {
    const id = context.sessionID
    if (mode === "auto") {
      workspace.guard(id)
      const state = workspace.status(id)
      if (state.mode === "headless" && state.worker) {
        if (state.suspended || state.worker.phase === "closed")
          return workspace.control(id, "resume", undefined, false, undefined, undefined, context.signal)
        return state
      }
      if (registry.binding(id)) return state
    }
    if (mode === "interactive" || (mode === "auto" && registry.hosts().offers.length)) {
      routed.add(id)
      const desktop = await workspace.run(id, () => hostSession.ticket(context))
      await workspace.control(
        id,
        "interactive",
        undefined,
        false,
        undefined,
        undefined,
        context.signal,
        undefined,
        () => {
          const bound = registry.binding(id)
          if (bound?.offerID !== desktop.bound.offerID || bound.scriptHandle !== desktop.bound.scriptHandle)
            throw new Error("Desktop Blender changed before attachment.")
        },
      )
      workspace.pin(id)
      return workspace.status(id)
    }
    const current = workspace.status(id)
    if (current.worker) {
      if (current.mode === "headless" && !current.suspended && current.worker.phase === "ready") {
        workspace.guard(id)
        return current
      }
      const state = await workspace.control(id, "resume", undefined, false, undefined, undefined, context.signal)
      workspace.pin(id)
      return state
    }
    const unchanged = workspace.fence(id)
    if (!(await bindings.snapshot(id, context.signal))) throw new Error("Cannot verify conversation ownership.")
    await assert(context, PERMISSIONS.attach, ["headless:start"], { action: "start", mode })
    if (context.signal.aborted) throw new Error("Cancelled.")
    unchanged()
    if (mode === "auto" && registry.hosts().offers.length) return route(context, "interactive")
    // Only an unbound auto request may take a late desktop offer, and only
    // before acquiring a slot. Always run the regular ticket/permission path.
    const desktop = new AbortController()
    const offered = new Error("Desktop offered during capacity wait.")
    const watchDesktop = () => {
      const check = () => {
        if (registry.hosts().offers.some((o) => o.protocol === "ok")) desktop.abort(offered)
      }
      const off = registry.onChange(check)
      // An offer can arrive during ownership, budget or recovery reads.
      check()
      return off
    }
    try {
      const state = await workspace.control(
        id,
        "start",
        undefined,
        false,
        undefined,
        undefined,
        AbortSignal.any([context.signal, desktop.signal]),
        undefined,
        unchanged,
        false,
        mode === "auto" ? watchDesktop : undefined,
      )
      workspace.pin(id)
      return state
    } catch (error) {
      if (error !== offered) throw error
      context.signal.throwIfAborted()
      unchanged()
      return route(context, "interactive")
    }
  }
  const object = { type: "object" as const }
  rpc.definition.methods.panelBundle = { input: object, output: object }
  rpc.definition.methods.panelAction = { input: object, output: object }
  rpc.definition.methods.viewportFrame = { input: object, output: object }
  rpc.definition.methods.viewportState = { input: object, output: object }
  rpc.definition.methods.viewportInput = { input: object, output: object }
  handlers.viewportInput = async (input) => {
    const { sessionID } = (input ?? {}) as Record<string, unknown>
    if (typeof sessionID !== "string") return { status: "unavailable" }
    return workspace.panel(sessionID, "remote_view", input)
  }
  handlers.viewportState = async (input) => {
    const { sessionID, live } = (input ?? {}) as Record<string, unknown>
    if (typeof sessionID !== "string") return { status: "unavailable" }
    return workspace.panel(sessionID, live === true ? "stream" : "stream_off", input)
  }
  handlers.viewportFrame = async (input) => {
    const { sessionID, streamID, commands } = (input ?? {}) as Record<string, unknown>
    if (typeof sessionID === "string" && typeof streamID === "string" && Array.isArray(commands))
      return workspace.panel(sessionID, "remote_frame", input)
    return workspace.frame(String(sessionID), streamID)
  }
  rpc.definition.events.panel_changed = { schema: object }
  handlers.panelBundle = async () => panelBundle()
  handlers.panelAction = async (input) => {
    const { sessionID, action, panelID, payload } = (input ?? {}) as Record<string, unknown>
    if (panelID !== "neuralnomads.blender" || typeof sessionID !== "string" || typeof action !== "string")
      throw new Error("Expected a Blender panel and conversation.")
    try {
      if (
        ![
          "start",
          "start_factory",
          "select",
          "status",
          "restore",
          "prefer_factory",
          "render_auto",
          "render_scene",
          "budget",
          "prefer_user",
          "preview",
          "viewport",
          "preview_render",
          "cancel",
          "open",
          "transfer",
          "interactive",
          "resume",
          "save",
          "incremental",
          "apply_camera",
          "key_camera",
          "snapshot",
          "save_close",
          "discard_close",
          "stop",
        ].includes(action)
      )
        throw new Error("Unknown panel action.")
      const task = (payload as { task?: string } | null)?.task
      // The SDK validates nested JSON before serializing: omit absent optional fields.
      const close = action === "save_close" || action === "discard_close" ? action : undefined
      const state = await workspace.panel(sessionID, close ? "stop" : action, payload, task, close)
      if (action === "transfer") workspace.panelChoice(sessionID)
      return JSON.parse(JSON.stringify(state))
    } catch (error) {
      return { error: error instanceof Error ? error.message : "Blender unavailable." }
    }
  }
  // A fixed program through the host's code execution, read only (programs.ts).
  const programRun = async (context: ToolContext, name: ProgramName, params: unknown, timeoutMs?: number) => {
    context.signal.throwIfAborted()
    const out = (await callHost(
      context,
      "execute_code",
      {
        code: programCode(name, params),
        read_only: true,
        ...(name === "save" || name === "render" ? { guard_write: true } : {}),
      },
      timeoutMs,
    )) as ProgramRun & { status?: string; message?: string; traceback?: string }
    if (out.status === "failed")
      throw new Error(`blender_${name}: ${String(out.message ?? "")}\n${String(out.traceback ?? "").slice(-1200)}`)
    return out
  }
  const program = async (context: ToolContext, name: ProgramName, params: unknown, timeoutMs?: number) =>
    (await programRun(context, name, params, timeoutMs)).result

  // A save, and what it wrote: the OpenCode steps now in the file, and what the open document still lacks
  // (a copy leaves the open file as it was).
  const save = async (context: ToolContext, args: Record<string, unknown>) => {
    const out = await programRun(context, "save", args)
    const result = out.result as Record<string, unknown> & { saved: string }
    return {
      ...result,
      // A save of the open file always says what it wrote of OpenCode's (none: an empty list).
      ...(out.saved ? { wrote_steps: out.saved_steps ?? [] } : {}),
      ...(out.unsaved ? { unsaved: out.unsaved } : {}),
      check: verifySavedHint(result.copy === true ? String(result.saved) : true),
    }
  }

  // Replays of a command_id without its revision answer the first result (the host replays its own).
  const commandLog = new Map<string, string>()
  async function iterate(
    context: ToolContext,
    edit: Record<string, unknown>,
    config: Record<string, unknown>,
    background = false,
  ) {
    if (edit.status === "failed") return edit
    const path =
      typeof config.path === "string"
        ? resolve(ctx.location.directory, config.path)
        : join(ctx.location.directory, "renders", "iterations", `${randomUUID()}.blend`)
    const preview = path.replace(/\.blend$/i, ".png")
    const record: Record<string, unknown> = { path, note: String(config.note ?? "").slice(0, 1000) }
    try {
      context.signal.throwIfAborted()
      if (preview === path || existsSync(path) || (config.render !== false && existsSync(preview)))
        throw new Error("Use a new .blend and preview path.")
      await mkdir(dirname(path), { recursive: true })
      await save(context, { path, copy: true })
      record.saved = true
      context.signal.throwIfAborted()
      // Assess the actual deliverable in one isolated process, including dependency health.
      const { image_base64, health, ...checks } = (await renderSlot(async () => {
        // Aborting the RPC alone does not interrupt the verification subprocess.
        const lease = background ? await mkdtemp(join(tmpdir(), "opencode-iteration-")) : undefined
        try {
          return await program(
            context,
            "quality",
            {
              saved: path,
              iteration_lease: lease,
              criteria: config.criteria,
              visible: config.visible,
              size: config.size ?? 512,
              render: config.render !== false,
              reference:
                typeof config.reference === "string" ? resolve(ctx.location.directory, config.reference) : undefined,
            },
            VERIFY_TIMEOUT_MS,
          )
        } finally {
          if (lease) await rmdir(lease)
        }
      })) as Record<string, unknown> & { health: { ok: boolean } }
      context.signal.throwIfAborted()
      record.health = health
      record.verification = checks
      if (typeof image_base64 === "string") {
        await writeFile(preview, Buffer.from(image_base64, "base64"), { flag: "wx", signal: context.signal })
        record.preview = preview
      }
      const visible = visibilityPassed(config.visible, checks.visible)
      const facts = checks.facts as { comparison?: { mean_absolute_error: number } }
      const matches =
        config.max_mae === undefined || (facts.comparison?.mean_absolute_error ?? Infinity) <= Number(config.max_mae)
      record.passed =
        health.ok && visible && matches && checks.all_passed !== false && (config.render === false || !!record.preview)
    } catch (error) {
      record.passed = false
      record.error = String(error)
    }
    if (context.signal.aborted) Object.assign(record, { cancelled: true, passed: false })
    await workspace.record(context.sessionID, "iteration", record)
    if (context.signal.aborted) return { ...edit, committed: true, iteration: record }
    return { ...edit, iteration: record }
  }

  const executors: Record<
    string,
    (args: Record<string, unknown>, context: ToolContext) => Promise<string | ToolContent[]>
  > = {
    async blender_hosts(args, context) {
      if (args.headless !== undefined) {
        const action = String(args.headless)
        const unchanged = workspace.fence(context.sessionID)
        const p = (args.params ?? {}) as Record<string, unknown>
        if (isProjectAction(action)) {
          if (!(await bindings.snapshot(context.sessionID, context.signal)))
            throw new Error("Cannot verify conversation ownership.")
          if (action === "budget") return json(await workspace.agentBudget(context.sessionID, p))
          if (action === "index") {
            await assert(context, PERMISSIONS.import, [resolve(ctx.location.directory, String(p.root ?? "."))])
            return json(await project.index(p, context.signal))
          }
          if (action === "quality") {
            await assert(context, PERMISSIONS.executeCode, ["blender.quality"], p)
            unchanged()
            return workspace.run(context.sessionID, async () => {
              const { artifacts, strict, ...checks } = p
              const report = (await renderSlot(() =>
                program(
                  context,
                  "quality",
                  { render: false, ...checks, saved: p.saved ?? true, timeout_s: 540 },
                  VERIFY_TIMEOUT_MS,
                ),
              )) as {
                health: { ok: boolean; counts: { warning?: number } }
                all_passed?: boolean
                visible?: unknown
                image_base64?: string
              }
              delete report.image_base64
              const files = await project.files(artifacts, context.signal)
              const passed =
                visibilityPassed(p.visible, report.visible) &&
                report.health.ok &&
                (!strict || !report.health.counts.warning) &&
                report.all_passed !== false &&
                files.every((f) => f.passed)
              await workspace.record(context.sessionID, "quality", { passed, files })
              return json({ ...report, files, passed })
            })
          }
          if (p.value !== undefined) await assert(context, PERMISSIONS.executeCode, [`project:${action}`], p)
          return json(await project.library(action, p))
        }
        if (action === "jobs") {
          const params = (args.params ?? {}) as Record<string, unknown>
          if (params.action === "cancel") await assert(context, PERMISSIONS.attach, [`cancel:${String(params.id)}`])
          return json(await jobs.control(context.sessionID, params, Number(args.wait_s ?? 30), context.signal))
        }
        if (action === "health" || action === "dependencies") {
          return workspace.run(context.sessionID, async () =>
            json(await program(context, "health", { ...(args.params as object), files: action === "dependencies" })),
          )
        }
        if (action === "passes" || action === "motion") {
          return workspace.run(context.sessionID, async () => {
            if (action === "motion")
              return json(
                await program(context, "motion", { ...(args.params as object), objects: args.objects }, 320000),
              )
            const params = (args.params ?? {}) as Record<string, unknown>
            if (typeof params.saved === "string")
              await assert(context, PERMISSIONS.executeCode, ["blender.passes"], { saved: params.saved })
            const { image_base64, ...info } = (await renderSlot(() =>
              program(context, "passes", { ...params, timeout_s: 540 }, VERIFY_TIMEOUT_MS),
            )) as { image_base64: string }
            return [
              { type: "text", text: json(info) },
              { type: "file", uri: `data:image/png;base64,${image_base64}`, mime: "image/png", name: "passes.png" },
            ]
          })
        }
        if (["align", "optimize", "bmesh", "spatial", "generate"].includes(action) || args.background === true) {
          if (action === "generate" && p.layout) {
            const entry = await project.library("layout", { name: p.layout })
            if (!("value" in entry) || !entry.value) throw new Error("Unknown layout.")
            args.params = { ...entry.value, ...p }
          }
          const name =
            action === "bmesh" || action === "spatial" || action === "generate"
              ? action
              : action === "align" || action === "optimize"
                ? "align"
                : "studio"
          const params = {
            ...(args.params as Record<string, unknown>),
            ...(action === "spatial" ? { objects: args.objects } : {}),
            operation: action,
            apply: args.apply === true,
          }
          if (name === "studio" && !["export", "physics"].includes(action))
            throw new Error("Unsupported background operation.")
          if (name === "align") {
            for (const key of ["reference", "render"] as const) {
              const input = (args.params as Record<string, unknown>)?.[key]
              if (typeof input === "string") Object.assign(params, { [key]: resolve(ctx.location.directory, input) })
            }
          }
          if ((name !== "spatial" && name !== "generate") || params.apply || args.background === true)
            await assert(context, PERMISSIONS.executeCode, [`blender.${action}`], JSON.parse(JSON.stringify(params)))
          const run = (signal?: AbortSignal, commit?: () => void) => {
            unchanged()
            return workspace.run(context.sessionID, async () => {
              const live = workspace.fence(context.sessionID)
              signal?.throwIfAborted()
              if ((name === "align" || name === "spatial" || name === "generate") && !params.apply && !signal)
                return program(context, name, params, 3605000)
              const out = await workspace.transaction(
                context.sessionID,
                async () => {
                  live()
                  return (await callHost(
                    signal ? { ...context, signal } : context,
                    "execute_code",
                    { code: programCode(name, params) },
                    3605000,
                  )) as Record<string, unknown>
                },
                3600,
                [],
                undefined,
                signal,
                commit,
              )
              return out.status === "failed" ? out : out.result
            })
          }
          if (args.background === true) {
            if (workspace.host(context.sessionID) === hostSession)
              throw new Error("Background jobs require a selected private worker.")
            unchanged()
            return json(jobs.start(context.sessionID, action, run, workspace.origin(context.sessionID)))
          }
          return json(await run())
        }
        if (action === "extension")
          await assert(context, PERMISSIONS.executeCode, [`extension:${String(args.module)}`], {
            operation: args.operation ?? "status",
            params: args.params ?? {},
          })
        if (["auto", "background", "interactive"].includes(action)) {
          if (
            args.file !== undefined ||
            args.attach !== undefined ||
            args.detach !== undefined ||
            args.discard !== undefined ||
            args.name !== undefined
          )
            throw new Error("Use start with a file or select by name, or choose one routing mode.")
          const state = await (action === "auto" ? auto(context) : route(context, action))
          context.signal.throwIfAborted()
          return json(state)
        }
        if (["overlaps", "solve", "diff", "export", "assets", "physics"].includes(action)) {
          return workspace.run(context.sessionID, async () => {
            const params = {
              ...(args.params as object),
              operation: action,
              objects: args.objects,
              apply: args.apply === true,
            }
            if (action === "overlaps") return json(await program(context, "overlaps", params, 120000))
            if (action === "solve" && !params.apply) return json(await program(context, "solve", params))
            await assert(context, PERMISSIONS.executeCode, [`blender.${action}`], JSON.parse(JSON.stringify(params)))
            if (action === "diff") return json(await program(context, "diff", params, 240000))
            const operation = (args.params as { action?: string })?.action
            if (
              (action === "assets" && ["libraries", "list", "catalog"].includes(operation ?? "libraries")) ||
              (action === "physics" && ["status", "validate"].includes(operation ?? "status"))
            )
              return json(await program(context, "studio", params, 120000))
            const code = programCode(action === "solve" ? "solve" : "studio", params)
            const run = async () =>
              (await callHost(context, "execute_code", { code }, 3605000)) as Record<string, unknown>
            const out = await workspace.transaction(context.sessionID, run, 3600)
            return json(out.status === "failed" ? out : out.result)
          })
        }
        if (action === "camera") {
          return workspace.run(context.sessionID, async () => {
            const code = programCode("camera", args)
            if (args.apply !== true) return json(await program(context, "camera", { ...args, apply: false }))
            await assert(context, PERMISSIONS.executeCode, ["camera.fit"], {
              objects: args.objects ?? [],
              fill: args.fill ?? 0.8,
            })
            const out = await workspace.transaction(
              context.sessionID,
              async () => (await callHost(context, "execute_code", { code })) as Record<string, unknown>,
            )
            return json(out.status === "failed" ? out : out.result)
          })
        }
        if (["stream", "stream_off", "remote_view", "remote_frame"].includes(action))
          throw new Error("Use the panel for live view.")
        const starting = action === "start" || action === "start_factory"
        if (
          args.attach !== undefined ||
          args.detach !== undefined ||
          (args.file !== undefined && !starting) ||
          (args.discard !== undefined && action !== "stop")
        )
          throw new Error("Use one Blender host action at a time.")
        if (
          starting ||
          (action === "lookup" &&
            (args.include_scene === true || (Array.isArray(args.sources) && args.sources.length > 0))) ||
          [
            "open",
            "transfer",
            "recovery",
            "restore",
            "publish",
            "snapshot",
            "plan",
            "claim",
            "release",
            "assign",
            "submit",
            "comment",
            "approve",
            "reject",
          ].includes(action) ||
          args.discard === true
        )
          await assert(context, PERMISSIONS.attach, [String(args.file ?? `headless:${action}`)], {
            action,
            ...(Array.isArray(args.sources) ? { sources: args.sources } : {}),
            ...(Array.isArray(args.artifacts) ? { artifacts: args.artifacts } : {}),
            discard: args.discard === true,
          })
        if (context.signal.aborted) throw new Error("Cancelled.")
        const choice = ["start", "start_factory", "resume", "select"].includes(action)
        const result = await workspace.control(
          context.sessionID,
          action,
          args.file as string | undefined,
          args.discard === true,
          undefined,
          args,
          context.signal,
          undefined,
          () => {
            unchanged()
            if (!choice) workspace.guard(context.sessionID)
          },
        )
        if (choice || action === "transfer" || action === "restore") workspace.pin(context.sessionID)
        return json(result)
      }
      if (args.file !== undefined || args.discard !== undefined) throw new Error("Specify a headless action.")
      const current = workspace.host(context.sessionID)
      const listing = args.attach === undefined && args.detach === undefined
      const host =
        args.attach || (listing && workspace.status(context.sessionID).worker?.phase === "closed")
          ? hostSession
          : current
      if (current !== hostSession && args.detach) throw new Error("Switch to headless:interactive first.")
      const out = await host.hosts(args, context, {
        allow: (held, offer) => assert(held, PERMISSIONS.attach, [offer.label], { label: offer.label }),
        status: async () => {
          void legacy.refresh()
          return rpc.status()
        },
        list: "blenders",
      })
      if (out.attached === "attached" && current === hostSession) workspace.pin(context.sessionID)
      if (args.detach === true) workspace.forgetTarget(context.sessionID)
      if (current === hostSession || args.attach) return json(out)
      return json({
        ...out,
        ...workspace.status(context.sessionID),
        desktops: registry
          .hosts()
          .offers.map(({ offerID, label, document, protocol }) => ({ offerID, label, document, protocol })),
      })
    },

    async blender_install_host(_args, context) {
      await assert(context, PERMISSIONS.install, ["*"])
      return json(await handlers.installHost?.({}))
    },

    async blender_context(args, context) {
      const { release_quarantine: release, ...query } = args
      if (release === undefined)
        return json({
          ...((await callHost(context, "scene", query)) as object),
          attached_to: attachedTo(context.sessionID),
        })
      // After a failed change whose undo could not be proven: the agent read the scene (this revision) and
      // lifts the quarantine; the scene is read again with it.
      const released = (await callHost(context, "release", { revision: release })) as { released?: boolean }
      return json({
        ...((await callHost(context, "scene", query)) as object),
        attached_to: attachedTo(context.sessionID),
        released: released.released === true,
      })
    },

    async blender_apply(args, context) {
      const { plan, commandId } = validatePlan(args)
      const held = await ticket(context)
      const key =
        commandId &&
        JSON.stringify([
          context.sessionID,
          workspace.origin(context.sessionID)?.instanceID,
          held.bound.offerID,
          held.bound.scriptHandle,
          commandId,
        ])
      const replay = key ? commandLog.get(key) : undefined
      if (replay) return json({ ...JSON.parse(replay), replayed: true })
      const expect = plan.expect.map((clause) => {
        if ("type" in clause || "bone" in clause)
          throw new Error("expect: OpenCode Link checks exists and absent only (type and bone are not supported).")
        return { ref: `object:${clause.ref}`, predicate: clause.exists === false ? "absent" : "exists" }
      })
      // Without if_revision, the change applies to the document as it is now (FAM-3).
      const prior = revisions.get(context.sessionID)
      const revision =
        plan.if_revision ??
        (prior?.key === held.bound.scriptHandle ? prior.revision : (await hello(held.bound, context.signal)).revision)
      const result = await callHost(
        context,
        "apply",
        {
          command_id: commandId ?? `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
          if_revision: revision,
          ...(plan.summary ? { summary: plan.summary } : {}),
          ...(expect.length ? { expect } : {}),
          operations: plan.operations.map(({ op, ...opArgs }) => ({ op, args: opArgs })),
        },
        undefined,
        held,
      )
      if (key) commandLog.set(key, JSON.stringify(result))
      await workspace.record(context.sessionID, "apply", {
        summary: plan.summary,
        status: (result as { status?: string }).status,
      })
      return json(result)
    },

    // The dangerous method (SEC-3): listed by the add-on while it is enabled; every run asks permission.
    async blender_execute_code(args, context) {
      const admission = workspace.fence(context.sessionID)
      // A script file is read here, byte for byte: no escaping of the code through a JSON or JavaScript string.
      const script =
        typeof args.path === "string" && args.path ? readScript(args.path, ctx.location?.directory) : undefined
      if (script && args.code !== undefined) throw new Error("Give code or path, not both.")
      const source = script?.code ?? String(args.code ?? "")
      const prefix = await project.helpers(args.helpers, args.style === true)
      const code = prefix ? `${prefix}\n${source}` : source
      const privateEdit = workspace.host(context.sessionID) !== hostSession && args.read_only !== true
      if ((args.iteration || args.background || args.audit) && !privateEdit)
        throw new Error("Iterations and jobs require a writable private worker.")
      if (!code.trim()) throw new Error(script ? `${script.path} is empty.` : "code or path is required.")
      const held = args.background === true ? undefined : await ticket(context)
      if (!held && !(await bindings.snapshot(context.sessionID, context.signal)))
        throw new Error("Cannot verify conversation ownership.")
      if (held && !held.bound.methods.includes("execute_code")) throw new HostError("method_disabled", "")
      const checkTarget = held ? workspace.fence(context.sessionID) : admission
      const outputs = Array.isArray(args.rollback_files) ? args.rollback_files.map(String) : []
      if (outputs.length && args.read_only) throw new Error("Read-only scripts cannot use rollback_files.")
      await assert(context, PERMISSIONS.executeCode, [script?.path ?? "*", ...outputs], {
        ...(script ? { path: script.path } : {}),
        ...(args.iteration ? { iteration: args.iteration } : {}),
        ...(prefix ? { helpers: args.helpers ?? [], project_source: prefix } : {}),
        code: source.length > 4_000 ? `${source.slice(0, 4_000)}\n…` : source,
      })
      const seconds = typeof args.timeout_s === "number" ? Math.min(Math.max(args.timeout_s, 1), 3_600) : undefined
      const run = async (live: Awaited<ReturnType<typeof ticket>>, signal?: AbortSignal) =>
        (await callHost(
          signal ? { ...context, signal } : context,
          "execute_code",
          {
            code: privateEdit ? auditedCode(code, args.audit) : code,
            ...(script ? { filename: script.path } : {}),
            ...(args.read_only === true ? { read_only: true } : {}),
          },
          seconds
            ? seconds * 1_000 + (workspace.host(context.sessionID) !== hostSession ? 5000 : 0)
            : workspace.host(context.sessionID) !== hostSession
              ? 125000
              : undefined,
          live,
        )) as Record<string, unknown>
      if (args.read_only && (args.memory_mb !== undefined || args.validate))
        throw new Error("Limits and postconditions require a writable edit.")
      const checked = async (live: Awaited<ReturnType<typeof ticket>>, signal?: AbortSignal) => {
        const edit = await run(live, signal)
        const envelope = edit.result as { _oc_audit?: unknown; value?: unknown }
        if (privateEdit && envelope?._oc_audit) {
          edit.audit = envelope._oc_audit
          edit.result = envelope.value
          if ((args.audit as { strict?: boolean })?.strict && (edit.audit as { problems: number }).problems)
            return { ...edit, status: "failed", message: "RNA audit failed" }
        }
        if (!args.validate || edit.status === "failed") return edit
        try {
          const validation = (await program(signal ? { ...context, signal } : context, "validate", args.validate)) as {
            passed: boolean
          }
          return validation.passed
            ? { ...edit, validation }
            : { ...edit, status: "failed", message: "Postcondition failed", validation }
        } catch (error) {
          return { status: "failed", message: String(error) }
        }
      }
      const execute = async (signal?: AbortSignal, commit?: () => void) => {
        const ctx = signal ? { ...context, signal } : context
        const live = held ?? (await ticket(ctx))
        if (!live.bound.methods.includes("execute_code")) throw new HostError("method_disabled", "")
        const current = workspace.fence(context.sessionID)
        const out =
          args.read_only === true
            ? await run(live)
            : await workspace.transaction(
                context.sessionID,
                () => {
                  current()
                  return checked(live, signal)
                },
                seconds ?? 120,
                outputs,
                args.memory_mb as number | undefined,
                signal,
                commit,
              )
        return args.iteration ? iterate(ctx, out, args.iteration as Record<string, unknown>, !!signal) : out
      }
      checkTarget()
      if (args.background === true)
        return json(
          jobs.start(
            context.sessionID,
            "script",
            (signal, commit) => {
              checkTarget()
              return workspace.run(context.sessionID, () => execute(signal, commit))
            },
            workspace.origin(context.sessionID),
          ),
        )
      const out = await execute()
      // A run that saved the open file: how to read back what the file now holds (a fact, not a step to take).
      return json(out.saved === true ? { ...out, check: verifySavedHint(true) } : out)
    },

    async blender_lab(args, context) {
      const name = String(args.tool)
      if (!(LAB_TOOLS as readonly string[]).includes(name)) throw new Error(`Unknown Lab tool ${name}.`)
      const reply = (await callHost(context, "lab_tool", { tool: name, args: args.args ?? {} })) as Record<
        string,
        unknown
      >
      if (reply.status !== "ok") throw new Error(String(reply.message ?? "Blender Lab tool failed").slice(0, 3_000))
      const result = (reply.result ?? {}) as Record<string, unknown>
      if (typeof result.image_base64 !== "string") return json(reply)
      const { image_base64, ...rest } = result
      return [
        { type: "text", text: json({ ...reply, result: rest }) },
        { type: "file", uri: `data:image/png;base64,${image_base64}`, mime: "image/png", name: `${name}.png` },
      ]
    },

    async blender_inspect(args, context) {
      if (
        args.type === undefined &&
        args.operator === undefined &&
        args.data === undefined &&
        args.search === undefined
      )
        throw new Error("Give type, operator, data and/or search.")
      if (args.data || args.operator || args.tree || workspace.host(context.sessionID) === hostSession)
        return json(await program(context, "inspect", args))
      const held = await ticket(context)
      const key =
        `${workspace.origin(context.sessionID)?.instanceID}:` +
        JSON.stringify([held.bound.offerID, held.bound.scriptHandle, args])
      const cached = inspections.get(key)
      if (cached) return cached
      const text = json(await program(context, "inspect", args))
      if (text.length < 65536) {
        if (inspections.size >= 64) inspections.delete(inspections.keys().next().value as string)
        inspections.set(key, text)
      }
      return text
    },

    async blender_verify(args, context) {
      if (typeof args.reference === "string")
        args = { ...args, reference: resolve(ctx.location.directory, args.reference), render: true }
      // saved: the file as written on disk, read by a background Blender, instead of the open document.
      const saved = args.saved !== undefined && args.saved !== false
      if (saved && args.saved !== true && typeof args.saved !== "string")
        throw new Error("saved: true (the open file as saved) or a .blend path.")
      const run = saved
        ? await renderSlot(() => programRun(context, "verify_saved", args, VERIFY_TIMEOUT_MS))
        : await programRun(context, "verify", args, VERIFY_TIMEOUT_MS)
      const { image_base64, ...rest } = run.result as { image_base64?: string } & Record<string, unknown>
      // Criteria first: what passed and failed, measured, then what the saved file lacks, then the facts.
      const { blender, facts, ...checks } = rest
      const text = json({ blender, ...checks, ...(run.unsaved ? { unsaved: run.unsaved } : {}), facts })
      if (!image_base64) return text
      return [
        { type: "text", text },
        { type: "file", uri: `data:image/png;base64,${image_base64}`, mime: "image/png", name: "verify.png" },
      ]
    },

    async blender_render(args, context) {
      const { task: id, wait_s, cancel, ...params } = args
      if (id !== undefined) {
        const task = getTask(String(id))
        if (!task || (task.owner && task.owner !== context.sessionID))
          throw new Error(`No render task ${String(id)} in this OpenCode.`)
        if (cancel === true) return json(cancelTask(task))
        // A whole render can be waited for in one call (the tool call itself has no time limit).
        const until = Date.now() + Math.min(Math.max(Number(wait_s ?? 0), 0), RENDER_WAIT_MAX_S) * 1_000
        return json(await waitTask(task, until, context.signal))
      }
      if (typeof params.output !== "string" || !params.output)
        throw new Error("output is required to start a render (or give task).")
      const renderMode = await workspace.renderMode(context.sessionID)
      const privateWorker = workspace.host(context.sessionID) !== hostSession
      const unchanged = workspace.fence(context.sessionID)
      const { task, preflight } = await renderSlot(
        async (transfer) => {
          unchanged()
          const budget = workspace.budget.remaining(context.sessionID)
          const request = {
            ...params,
            budget,
            renderMode,
            private_worker: privateWorker,
            persistent: params.persistent === true && privateWorker,
          }
          let output: unknown
          if (
            request.persistent &&
            renderMode === "auto" &&
            (params.unsaved ?? "refuse") === "refuse" &&
            typeof params.output === "string" &&
            /\.png$/i.test(params.output) &&
            !params.output.includes("#")
          ) {
            const held = await ticket(context)
            if (!held.bound.methods.includes("execute_code")) throw new HostError("method_disabled", "")
            if (context.signal.aborted) throw context.signal.reason
            output = await workspace.savedStill(context.sessionID, held.bound.scriptHandle, request)
          }
          const { preflight, ...started } = (output ?? (await program(context, "render", request))) as RenderStart & {
            preflight?: unknown
          }
          const job = addTask(started, context.sessionID, workspace.origin(context.sessionID))
          transfer()
          job.directory = ctx.location.directory
          workspace.follow(context.sessionID, job)
          try {
            await workspace.budget.spend(
              context.sessionID,
              1,
              started.end - started.start + 1,
              started.pixel_samples ?? 0,
            )
          } catch {
            await workspace.record(context.sessionID, "budget_storage_error", { task: job.id })
          }
          return { task: job, preflight }
        },
        { owner: context.sessionID, signal: AbortSignal.any([context.signal, workspace.closed]) },
      )
      await workspace.record(context.sessionID, "render", { task: task.id, output: task.output, renderMode })
      return json({ ...taskStatus(task), preflight, ...(task.saved_first ? { saved_first: true } : {}) })
    },

    async blender_import(args, context) {
      // A task from an earlier import: its state, waited for up to wait_s, or cancelled.
      const follow = async (id: string) => {
        const origin = imports.get(`${context.sessionID}:${id}`)
        if (!origin || origin.instanceID !== workspace.origin(context.sessionID)?.instanceID)
          throw new Error("Unknown import for this Blender instance. Select its original scene.")
        const until = Date.now() + Math.min(Math.max(Number(args.wait_s ?? 0), 0), RENDER_WAIT_MAX_S) * 1_000
        let task = (await callHost(context, "tasks", {
          task_id: id,
          ...(args.cancel === true ? { cancel: true } : {}),
        })) as { state?: string }
        while (task.state === "running" && Date.now() < until && !context.signal.aborted && args.cancel !== true) {
          const seconds = Math.max(1, Math.min(60, Math.ceil((until - Date.now()) / 1_000)))
          task = (await callHost(context, "tasks", { task_id: id, wait_seconds: seconds }, (seconds + 30) * 1_000)) as {
            state?: string
          }
        }
        return { ...task, origin }
      }
      if (typeof args.task === "string") return json(await follow(args.task))
      const source = args.source
      if (source === "mesh_npz") {
        if (typeof args.path !== "string" || !args.path.toLowerCase().endsWith(".npz"))
          throw new Error("Provide a local .npz mesh.")
        const path = resolve(ctx.location.directory, args.path)
        const held = await ticket(context)
        await assert(context, PERMISSIONS.import, [path], { source, path })
        const out = await workspace.transaction(
          context.sessionID,
          async () =>
            (await callHost(context, "execute_code", { code: programCode("mesh", { path }) }, 120000, held)) as Record<
              string,
              unknown
            >,
        )
        return json(out.status === "failed" ? out : out.result)
      }
      if (source !== "blenderkit" && source !== "sketchfab" && source !== "file")
        throw new Error("source is required: blenderkit, sketchfab or file (or give task).")
      const searching = args.action === "search"
      let op: string
      let opArgs: Record<string, unknown>
      let resource: string
      if (searching) {
        if (source === "file") throw new Error("search is for blenderkit and sketchfab; a file is imported by path.")
        if (typeof args.query !== "string" || !args.query.trim()) throw new Error("search needs query.")
        const page = Number.isInteger(args.page) ? (args.page as number) : 1
        op = source === "blenderkit" ? "addons.search_blenderkit_assets" : "addons.search_sketchfab_models"
        opArgs =
          source === "blenderkit"
            ? {
                query: args.query,
                page,
                asset_type: args.asset_type ?? "model",
                ...(args.free_only === true ? { free_only: true } : {}),
              }
            : { query: args.query, page, downloadable: true }
        resource = ""
      } else if (source === "file") {
        if (typeof args.path !== "string" || !args.path) throw new Error("import from file needs path.")
        const remote = /^https:\/\//i.test(args.path)
        const path = remote ? args.path : resolve(ctx.location?.directory ?? process.cwd(), args.path)
        op = "assets.import_file"
        opArgs = { source: path }
        resource = path
      } else {
        if (typeof args.id !== "string" || !args.id) throw new Error(`import from ${source} needs id (from a search).`)
        if (source === "blenderkit") {
          op = "addons.import_blenderkit_asset"
          opArgs = {
            asset_base_id: args.id,
            ...(args.asset_type ? { asset_type: args.asset_type } : {}),
            ...(typeof args.target_object === "string" ? { target_object: args.target_object } : {}),
            ...(Array.isArray(args.location) ? { model_location: args.location } : {}),
          }
        } else {
          op = "addons.import_sketchfab_model"
          opArgs = { uid: args.id }
        }
        resource = `${source}:${args.id}`
      }
      const held = await ticket(context)
      if (!searching) await assert(context, PERMISSIONS.import, [resource], { source, id: args.id, path: args.path })
      const result = (await callHost(
        context,
        "apply",
        {
          command_id: `i-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
          if_revision:
            revisions.get(context.sessionID)?.key === held.bound.scriptHandle
              ? revisions.get(context.sessionID)?.revision
              : (
                  await hello(held.bound, context.signal)
                ).revision,
          operations: [{ op, args: opArgs }],
        },
        undefined,
        held,
      )) as { status?: string; message?: string; results?: Array<{ result?: Record<string, unknown> }> }
      if (result.status !== "applied") throw new Error(`blender_import: ${String(result.message ?? result.status)}`)
      const out = result.results?.[0]?.result ?? {}
      // The add-on's task snapshot names its task task_id; wait_s holds on this first call too.
      const task = out.task as { task_id?: string; state?: string } | undefined
      const origin = workspace.origin(context.sessionID)
      if (origin && task?.task_id) {
        if (imports.size >= 128) imports.delete(imports.keys().next().value as string)
        imports.set(`${context.sessionID}:${task.task_id}`, origin)
        out.task = { ...task, origin }
      }
      if (!searching && typeof task?.task_id === "string" && task.state === "running" && Number(args.wait_s ?? 0) > 0)
        return json({ ...out, task: await follow(task.task_id) })
      return json(out)
    },

    async blender_save(args, context) {
      try {
        const saved = await save(context, args)
        await workspace.record(context.sessionID, args.incremental ? "incremental" : "save", {
          path: saved.saved,
          copy: !!args.copy,
        })
        return json(saved)
      } catch (error) {
        // Blender renames the file aside while saving; another process holding it a moment (a background render
        // reading it) fails that rename, and the save changed nothing: once more, a second later, and said.
        const message = error instanceof Error ? error.message : String(error)
        if (!TRANSIENT_SAVE.test(message)) throw error
        await new Promise((done) => setTimeout(done, SAVE_RETRY_MS))
        return json({ ...(await save(context, args)), retried: message.split("\n")[0]?.slice(0, 300) })
      }
    },
  }

  const catalog = manifests.list().filter((manifest) => manifest.domain === "tools")
  const allTools = buildPluginTools(
    options.domainTools ? catalog : catalog.filter((m) => !isDomainTool(m.name)),
    APP,
    async (manifest, args, context) => {
      // Normalize before scheduling: Code Mode can drop keys absent from the schema.
      if (manifest.name === "blender_execute_code" && args.readonly !== undefined) {
        if (args.read_only !== undefined && args.read_only !== args.readonly)
          throw new Error("Conflicting read_only and readonly flags.")
        args.read_only = args.readonly
      }
      if (["blender_execute_code", "blender_import"].includes(manifest.name) || args.headless === "extension") {
        const instance = workspace.origin(context.sessionID)?.instanceID
        if (instance) for (const key of inspections.keys()) if (key.startsWith(`${instance}:`)) inspections.delete(key)
      }
      const domain =
        manifest.name === "blender_hosts" && args.headless === "production"
          ? productionRequest((args.params ?? {}) as Record<string, unknown>)
          : domainRequest(manifest.name, args)
      if (domain?.help) return json({ tool: manifest.name, params: domain.help })
      if (domain?.args) args = domain.args
      const name = domain ? "blender_hosts" : manifest.name
      const executor = executors[name]
      if (!executor) throw new Error(`No executor for ${manifest.name}`)
      try {
        const sceneTool =
          (!domain && manifest.kind === "host-backed" && !(name === "blender_render" && args.task !== undefined)) ||
          (name === "blender_hosts" &&
            [
              "passes",
              "quality",
              "generate",
              "motion",
              "spatial",
              "camera",
              "overlaps",
              "diff",
              "solve",
              "assets",
              "export",
              "physics",
              "bmesh",
              "align",
              "optimize",
              "health",
              "dependencies",
            ].includes(String(args.headless)))
        if (sceneTool) workspace.guard(context.sessionID)
        if (sceneTool && !routed.has(context.sessionID)) {
          if (!workspace.hasWorker(context.sessionID) && !registry.hosts().offers.length) {
            await auto(context)
            context.signal.throwIfAborted()
          }
          if (!workspace.hasWorker(context.sessionID)) routed.add(context.sessionID)
        }
        const read =
          name === "blender_inspect" ||
          (name === "blender_context" && args.release_quarantine === undefined) ||
          (name === "blender_hosts" && args.attach === undefined && args.detach === undefined) ||
          (name === "blender_verify" &&
            !args.render &&
            !args.reference &&
            (args.render === false ||
              (!args.view && (!!args.visible || (Array.isArray(args.criteria) && args.criteria.length > 0))))) ||
          (name === "blender_execute_code" && args.read_only === true)
        if (name === "blender_hosts" && args.attach && workspace.host(context.sessionID) !== hostSession) {
          const id = context.sessionID
          const check = workspace.fence(id)
          const answer = await workspace.run(id, () => executor(args, context))
          await workspace.control(
            id,
            "interactive",
            undefined,
            false,
            undefined,
            undefined,
            context.signal,
            undefined,
            () => {
              check()
              if (registry.binding(id)?.offerID !== args.attach) throw new Error("Desktop attachment not confirmed.")
            },
          )
          workspace.pin(id)
          return answer
        }
        return (name === "blender_render" && args.task !== undefined) ||
          (name === "blender_hosts" &&
            (args.headless !== undefined || (args.attach === undefined && args.detach === undefined))) ||
          (manifest.name === "blender_execute_code" && args.background === true)
          ? await executor(args, context)
          : await workspace.run(
              context.sessionID,
              async () => {
                const result = await executor(args, context)
                if (["blender_apply", "blender_save"].includes(name)) await workspace.capture(context.sessionID)
                return result
              },
              read ? context.signal : undefined,
            )
      } catch (error) {
        throw hostError(error)
      }
    },
  )

  // Keep the full manifest for legacy callers, expose only lifecycle options to models.
  const hosts = allTools.find((t) => t.name === "hosts")
  if (hosts) {
    const fields = (hosts.input as { properties: Record<string, { description?: string; enum?: string[] }> }).properties
    const allowed = [
      "auto",
      "background",
      "interactive",
      "start",
      "start_factory",
      "select",
      "status",
      "resources",
      ...(options.domainTools ? [] : ["production"]),
      "recovery",
      "idle",
      "resume",
      "snapshot",
      "restore",
      "history",
      "open",
      "transfer",
      "extensions",
      "extension",
      "stop",
    ]
    allTools[allTools.indexOf(hosts)] = {
      ...hosts,
      description:
        "Discover or attach Blender windows. auto keeps the current target; background forces private, interactive requires desktop. Manage workers and snapshots here. Read blender_context after switching.",
    }
    for (const key of Object.keys(fields))
      if (
        ![
          "headless",
          "attach",
          "detach",
          "enabled",
          "name",
          "file",
          "snapshot",
          "note",
          "preview",
          "module",
          "operation",
          "params",
          "discard",
        ].includes(key)
      )
        delete fields[key]
    fields.headless = {
      ...fields.headless,
      enum: allowed,
      description:
        "Select worker by name. recovery: enabled boolean. idle: params.seconds. transfer: move saved scene to desktop.",
    }
    if (fields.params)
      fields.params.description = options.domainTools
        ? "Idle settings or extension adapter arguments."
        : "Idle or extension settings. production: {action:'help'} for jobs, budgets, diagnostics and deliveries; then {action,params}."
    if (fields.name) fields.name.description = "Worker name."
    if (fields.note) fields.note.description = "Snapshot annotation."
  }
  // Renews or forgets the stored attachments and attaches back the conversations whose Blender offers itself
  // again (the host session's maintain).
  const { maintain } = hostSession

  const registrations: Array<{ dispose: () => Promise<void> }> = []
  let disconnect = () => {}
  let unsubscribe = () => {}
  const cleanup = async () => {
    unsubscribe()
    await jobs.close()
    await workspace.dispose()
    disconnect()
    for (const registration of registrations.splice(0).reverse()) await registration.dispose().catch(() => {})
  }
  try {
    await attachments.load()
    if (ctx.session?.hook)
      registrations.push(
        await ctx.session.hook("prompt", async ({ sessionID, prompt }) => {
          await workspace.beginPrompt(sessionID)
          const view = await workspace.visual(sessionID).catch(() => undefined)
          if (view) prompt.files = [...(prompt.files ?? []), view]
        }),
      )
    const registration = await ctx.rpc.register(rpc.definition as never, handlers as never)
    registrations.push(registration)
    workspace.connect((sessionID) => {
      void registration.events.emit("panel_changed" as never, { sessionID } as never).catch(() => {})
    })
    disconnect = rpc.connect(registration as never)
    emitStatus = () => void registration.events.emit("status_changed" as never, {} as never).catch(() => {})
    registrations.push(
      await ctx.tool.transform((editor) => registerPluginTools(editor, APP, NAMESPACE_DESCRIPTION, allTools)),
    )
    unsubscribe = registry.onChange(() => void maintain())
    void maintain()
  } catch (error) {
    await cleanup()
    throw error
  }
  return Object.assign(cleanup, {
    internals: { registry, rpc, handlers, tools: allTools, executors, legacy, options, attachments, maintain },
  })
}
