// OpenCode for Fyrox: RPC status contract and tools that build games in the Fyrox editor.
// Loading has no side effect: no socket, process or installation; the editor is reached only once a
// session is attached to an offer validated by hello.

import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import type { Plugin } from "@opencode/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"

import { runCargo } from "./cargo.ts"
import { closedMessage, crashReport, silentMessage } from "./closed.ts"
import { fyroxProject, inspectHost, installHost } from "./host-install.ts"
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
  isRecord,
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
import { type EntryPut, methodAttacher } from "./method.ts"
import { type FyroxOptions, readOptions } from "./options.ts"
import { methodsDir, packageRoot, panelDir } from "./paths.ts"
import { encodePng } from "./png.ts"

export const APP = "fyrox"
const NAMESPACE_DESCRIPTION =
  "Fyrox game editor: read and change scenes through reflection with the editor's undo, add scripts, build and run the game."

export const PERMISSIONS = {
  attach: "fyrox_attach",
  install: "fyrox_install_host",
  edit: "fyrox_edit",
  build: "fyrox_build",
} as const

const MAX_TEXT = 100_000

const HINTS: Record<string, string> = {
  stale_handle: "Another scene is open in the attached editor: call fyrox_context.",
  stale_revision: "The scene changed since your last read: call fyrox_context and use its revision.",
  busy: "The Fyrox editor did not answer in time: it may be loading or building. Try again shortly.",
  method_not_found:
    "The attached editor's OpenCode Link lacks this method: run fyrox_install_host and rebuild the editor.",
  method_disabled: "The current scene is not a game scene: open one with fyrox_open_scene.",
  invalid_args: "The editor refused the request.",
  unreachable: "The attached Fyrox editor is unreachable: it may have closed.",
  timeout: "The Fyrox editor did not answer in time: call fyrox_context before retrying.",
  cancelled: "The request was cancelled: call fyrox_context before acting again.",
}

const hostError = hostErrorWith(HINTS, "Fyrox", (error: HostError) =>
  error.message.replace(/^Host refused the request \([^)]*\)[.:]?\s*/, ""),
)

export type FyroxDeps = {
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

const json = (value: unknown) => {
  const text = JSON.stringify(value)
  return text.length > MAX_TEXT
    ? `${text.slice(0, MAX_TEXT)}\n[truncated: ${text.length - MAX_TEXT} more characters]`
    : text
}

const PANEL_MODULE = /^[a-z][a-z0-9_-]{0,39}\.(?:js|json)$/

// The panel CodeNomad shows next to the conversation: its manifest and its modules.
function readPanelBundle() {
  const manifest = JSON.parse(readFileSync(join(panelDir, "manifest.json"), "utf8")) as Record<string, unknown>
  const files: Record<string, string> = {}
  for (const name of readdirSync(panelDir)) {
    if (name !== "manifest.json" && PANEL_MODULE.test(name)) files[name] = readFileSync(join(panelDir, name), "utf8")
  }
  return { manifest, description: NAMESPACE_DESCRIPTION, files }
}

export async function setupFyrox(ctx: Plugin.Context, deps: FyroxDeps = {}) {
  const env = deps.env ?? process.env
  const options: FyroxOptions = readOptions(ctx.options as Record<string, unknown> | undefined, env)
  const pkg = readPackage()
  const marker = pkg.opencodeIntegration
  const registry = deps.registry ?? createRegistry(marker)
  const manifests = loadMethodRegistry(methodsDir)
  const folder = () => ctx.location?.directory
  const projectArg = (value: unknown) =>
    typeof value === "string" && value ? (isAbsolute(value) ? value : resolve(folder() ?? ".", value)) : folder()

  const rpc = createIntegrationRpc({
    marker,
    version: pkg.version,
    registry,
    nativeSession: {
      location: ctx.location,
      get: ctx.session?.get ? (input) => ctx.session.get(input as Parameters<typeof ctx.session.get>[0]) : undefined,
    },
    inspectHost: async () => inspectHost(folder()),
    installHost: async () => installHost(marker, folder()),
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
    // CodeNomad's ui.viewport: the state (with the direct stream's port and token), a frame, a command.
    viewportState: (input) => callViewport("context", input),
    viewportFrame: (input) => callViewport("viewport_frame", input),
    viewportInput: (input) => callViewport("viewport_input", input),
    panelBundle: async () => readPanelBundle(),
  }

  async function callViewport(method: string, input: unknown) {
    const {
      sessionID,
      integration: _integration,
      ...params
    } = (isRecord(input) ? input : {}) as Record<string, unknown>
    if (typeof sessionID !== "string") return { status: "unavailable" }
    // Through the tools' path, so opening the panel attaches the only free editor like a first tool call.
    const context = { sessionID, agent: "panel", messageID: "panel", id: "panel", signal: AbortSignal.timeout(15_000) }
    try {
      return await callHost(context as unknown as ToolContext, method, params, 10_000)
    } catch {
      return { status: "unavailable" }
    }
  }

  const assert = async (context: ToolContext, action: string, resources: string[]) => {
    await ctx.permission.assert({
      sessionID: context.sessionID,
      agent: context.agent,
      action,
      resources,
      source: { type: "tool", messageID: context.messageID, id: context.id },
    } as Parameters<typeof ctx.permission.assert>[0])
  }

  const instructions = (ctx as unknown as { session?: { instructions?: { entry?: { put?: EntryPut } } } }).session
  const put = instructions?.instructions?.entry?.put
  const attachMethod = methodAttacher(put ? (input) => put.call(instructions?.instructions?.entry, input) : undefined)

  const hostSession = createHostSession({
    texts: {
      appName: "Fyrox",
      app: APP,
      part: "OpenCode Link",
      partKind: "editor plugin",
      noneOffered:
        "No Fyrox editor is offered: open the game project's editor (cargo run --package editor --release); if it has no OpenCode Link, run fyrox_install_host first.",
      installHint: "run fyrox_install_host and rebuild the editor",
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
  const { callHost, maintain } = hostSession
  const call = (context: ToolContext, method: string, params: Record<string, unknown> = {}) =>
    callHost(context, method, params)
  const edit = async (context: ToolContext, what: string, method: string, params: Record<string, unknown>) => {
    await assert(context, PERMISSIONS.edit, [what])
    return json(await call(context, method, params))
  }

  const executors: Record<
    string,
    (args: Record<string, unknown>, context: ToolContext) => Promise<string | ToolContent[]>
  > = {
    async fyrox_hosts(args, context) {
      const out = await hostSession.hosts(args, context, {
        allow: (held, offer) => assert(held, PERMISSIONS.attach, [offer.label]),
        status: () => rpc.status(),
        list: "hosts",
      })
      return json(out)
    },
    async fyrox_install_host(args, context) {
      const project = projectArg(args.project)
      await assert(context, PERMISSIONS.install, [project ?? "(no folder)"])
      return json(installHost(marker, project))
    },
    fyrox_context: async (_args, context) => {
      // The stream's port and token are for CodeNomad's view, not for the agent.
      const { direct_stream: _stream, ...out } = (await call(context, "context")) as Record<string, unknown>
      return json(out)
    },
    async fyrox_viewport(args, context) {
      const { action = "snapshot", ...rest } = args
      let result: unknown
      if (action !== "snapshot") result = await call(context, "viewport_input", { kind: action, ...rest })
      const frame = (await call(context, "viewport_frame", { max_width: 1280 })) as {
        width: number
        height: number
        rgba_base64: string
      }
      const file = join(tmpdir(), `fyrox-view-${context.sessionID.replace(/\W/g, "_")}-${Date.now()}.png`)
      writeFileSync(file, encodePng(frame.width, frame.height, Buffer.from(frame.rgba_base64, "base64")))
      return [
        { type: "text", text: json({ width: frame.width, height: frame.height, ...(result ? { result } : {}) }) },
        { type: "file", uri: pathToFileURL(file).href, mime: "image/png", name: "fyrox-view.png" },
      ]
    },
    fyrox_tree: async (args, context) => json(await call(context, "tree", args)),
    fyrox_inspect: async (args, context) => json(await call(context, "inspect", args)),
    fyrox_types: async (_args, context) => json(await call(context, "types")),
    fyrox_set: (args, context) => edit(context, `set ${args.path}`, "set", args),
    fyrox_create: (args, context) => edit(context, `create ${args.kind}`, "create", args),
    fyrox_delete: (args, context) => edit(context, `delete ${args.node}`, "delete", args),
    fyrox_reparent: (args, context) => edit(context, `move ${args.node}`, "reparent", args),
    fyrox_add_script: (args, context) => edit(context, `add script ${args.script}`, "add_script", args),
    fyrox_undo: (args, context) => edit(context, args.redo ? "redo" : "undo", args.redo ? "redo" : "undo", {}),
    fyrox_save: (args, context) => edit(context, "save scene", "save", args),
    fyrox_open_scene: (args, context) => edit(context, `open ${args.path}`, "open_scene", args),
    fyrox_play: (args, context) => {
      const stop = args.action === "stop"
      return edit(context, stop ? "stop the game" : "run the game", stop ? "stop" : "play", {})
    },
    async fyrox_build(args, context) {
      let project = typeof args.project === "string" && args.project ? projectArg(args.project) : undefined
      if (!project) {
        const attached = await call(context, "context").catch(() => undefined)
        project = (attached as { project?: string } | undefined)?.project ?? folder()
      }
      const root = fyroxProject(project)
      if (!root) throw new Error("No Fyrox game project here: name one with project.")
      await assert(context, PERMISSIONS.build, [root])
      const hotReload = args.hot_reload === true
      const result = await runCargo(root, { hotReload, timeoutMs: options.buildTimeoutMs, signal: context.signal })
      // An unfocused editor sleeps: a request wakes it so it reloads the new library now.
      if (hotReload && result.ok) await call(context, "context").catch(() => undefined)
      return json(result)
    },
  }

  const allTools = buildPluginTools(
    manifests.list().filter((manifest) => manifest.domain === "tools"),
    APP,
    async (manifest, args, context) => {
      const fn = executors[manifest.name]
      if (!fn) throw new Error(`Missing Fyrox executor for ${manifest.name}`)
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
    for (const registration of registrations.splice(0).reverse()) await registration.dispose().catch(() => {})
  }

  try {
    await attachments.load()
    const object = { type: "object" }
    const viewportMethods = Object.fromEntries(
      ["viewportState", "viewportFrame", "viewportInput", "panelBundle"].map((name) => [
        name,
        { input: object, output: object },
      ]),
    )
    const definition = { ...rpc.definition, methods: { ...rpc.definition.methods, ...viewportMethods } }
    const registration = await ctx.rpc.register(definition as never, handlers as never)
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

  return Object.assign(cleanup, {
    internals: { registry, rpc, handlers, tools: allTools, executors, options, attachments, maintain },
  })
}
