import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { fileURLToPath } from "node:url"
import { startFakeHost } from "../../../packages/testing/src/index.ts"
import {
  defaultBinaryPath,
  defaultRuntimeDir,
  hasValidRuntime,
  inspectHost,
  installHost,
  runInstallRuntimeProcess,
} from "../plugin/src/host-install.ts"
import { readPackage } from "../plugin/src/integration.ts"
import { listProjectScenes } from "../plugin/src/launcher.ts"
import { announcement, loadPlugin } from "./helpers.ts"

// Minimal 1x1 PNG base64
const ONE_PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="

it("drives camera, raycasts screen, applies transactional USD ops with undo, and returns RTX snapshot", async () => {
  let revision = 1
  let cameraMode: "agent" | "user" = "agent"
  let focused: string | null = null
  const appliedOps: unknown[] = []

  const host = await startFakeHost({
    hostVersion: readPackage().version,
    appVersion: "0.1.0",
    capabilities: {
      methods: [
        "hello",
        "context",
        "tree",
        "inspect",
        "apply",
        "undo",
        "redo",
        "save",
        "camera",
        "pick_screen",
        "focus",
        "viewport_settings",
        "snapshot",
        "viewport_frame",
        "viewport_input",
        "open_scene",
        "reload",
      ],
      operations: [
        { name: "prim.create", undoable: true },
        { name: "prim.set_transform", undoable: true },
        { name: "material.create", undoable: true },
      ],
      undo: "transactional",
      background: false,
    },
    methods: {
      context: () => ({
        document: "previs_demo.usda",
        revision,
        camera_mode: cameraMode,
        visible_prims: [{ path: "/World/Set/HeroMonolith", screen_x: 0.5, screen_y: 0.5, depth: 6.5 }],
        agent_focus_prim: focused,
      }),
      pick_screen: (params) => ({
        hit: true,
        prim_path: "/World/Set/HeroMonolith",
        world_pos: [0, 1.2, 0],
        world_normal: [0, 0, 1],
        x: params.x,
        y: params.y,
      }),
      focus: (params) => {
        focused = String(params.prim_path ?? "")
        return { agent_focus_prim: focused, agent_status: params.status ?? null, markers: params.markers ?? [] }
      },
      camera: (params) => {
        if (cameraMode === "user" && !params.force) {
          throw Object.assign(new Error("User holds camera"), { code: "mode_conflict" })
        }
        return { camera_mode: "agent", frame_prim: params.frame_prim ?? null }
      },
      apply: (params) => {
        revision += 1
        appliedOps.push(params.operations)
        return { revision, command_id: params.command_id, replayed: false, applied_count: 1, undo_depth: 1 }
      },
      undo: () => {
        revision += 1
        return { revision, summary: "chrome", undo_depth: 0, redo_depth: 1 }
      },
      snapshot: () => ({
        mime: "image/png",
        width: 1,
        height: 1,
        render_ms: 12.3,
        revision,
        camera_mode: cameraMode,
        data_base64: ONE_PIXEL_PNG,
      }),
      viewport_frame: (params) =>
        params.format === "rgba_local"
          ? {
              mime: "application/octet-stream",
              format: "rgba_local",
              width: 2,
              height: 2,
              frame_seq: 8,
              local_rgba: { port: 47900, path: "/api/link/frame.rgba", token: "tok-test-1234" },
            }
          : {
              mime: "image/png",
              width: 1,
              height: 1,
              frame_seq: 7,
              data_base64: ONE_PIXEL_PNG,
            },
      viewport_input: (params) => ({
        camera_mode: params.kind === "return_to_agent" ? "agent" : "user",
        revision,
      }),
    },
  })

  const plugin = await loadPlugin()
  try {
    assert.deepEqual(await plugin.rpc("advertise", announcement(host.endpoint, host.scriptHandle)), {
      outcome: "accepted",
    })

    const ctxOut = await plugin.tool("usd_context")
    const ctxData = JSON.parse(String(ctxOut.content))
    assert.equal(ctxData.camera_mode, "agent")
    assert.equal(ctxData.visible_prims[0].path, "/World/Set/HeroMonolith")

    const pickOut = await plugin.tool("usd_pick_screen", { x: 0.5, y: 0.5 })
    const pickData = JSON.parse(String(pickOut.content))
    assert.equal(pickData.hit, true)
    assert.equal(pickData.prim_path, "/World/Set/HeroMonolith")

    await plugin.tool("usd_focus", { prim_path: "/World/Set/HeroMonolith", status: "Chrome material" })
    assert.equal(focused, "/World/Set/HeroMonolith")

    const applyOut = await plugin.tool("usd_apply", {
      if_revision: 1,
      command_id: "cmd-chrome-1",
      summary: "chrome",
      operations: [{ op: "material.create", path: "/World/Looks/Chrome", bind_to: "/World/Set/HeroMonolith" }],
    })
    assert.equal(JSON.parse(String(applyOut.content)).revision, 2)
    assert.equal(appliedOps.length, 1)
    assert.ok(plugin.permissions.includes("usd_apply"))

    const undoOut = await plugin.tool("usd_undo", { direction: "undo" })
    assert.equal(JSON.parse(String(undoOut.content)).revision, 3)

    const snapOut = await plugin.tool("usd_viewport", { action: "snapshot", samples: 4 })
    assert.ok(Array.isArray(snapOut.content))
    const filePart = snapOut.content.find((p) => p.type === "file")
    assert.ok(filePart && filePart.type === "file")
    assert.equal(filePart.mime, "image/png")
    assert.ok(existsSync(fileURLToPath(filePart.uri)))

    // Viewport RPC bridge (used by CodeNomad server-rs -> ui.viewport)
    const vpFrame = (await plugin.rpc("viewportFrame", { sessionID: "ses_test", format: "png" })) as {
      frame_seq: number
      data_base64: string
    }
    assert.equal(vpFrame.frame_seq, 7)
    assert.equal(vpFrame.data_base64, ONE_PIXEL_PNG)
    const vpLocal = (await plugin.rpc("viewportFrame", {
      sessionID: "ses_test",
      format: "rgba_local",
    })) as {
      format: string
      frame_seq: number
      local_rgba?: { port: number; path: string; token: string }
    }
    assert.equal(vpLocal.format, "rgba_local")
    assert.equal(vpLocal.frame_seq, 8)
    assert.equal(vpLocal.local_rgba?.path, "/api/link/frame.rgba")

    const bundle = (await plugin.rpc("panelBundle", {})) as {
      manifest: Record<string, unknown>
      files: Record<string, string>
    }
    assert.equal(bundle.manifest.id, "neuralnomads.usd")
    assert.equal("integration" in bundle.manifest, false)
    assert.ok(typeof bundle.files["init.js"] === "string" && bundle.files["init.js"].includes("ui.viewport"))

    const vpInput = (await plugin.rpc("viewportInput", { sessionID: "ses_test", kind: "orbit", dx: 5, dy: 2 })) as {
      camera_mode: string
    }
    assert.equal(vpInput.camera_mode, "user")

    // Ensure mode_conflict hint surfaces when user takes over camera
    cameraMode = "user"
    await assert.rejects(() => plugin.tool("usd_camera", { preset: "hero" }), /camera_mode: user/)
  } finally {
    await plugin.cleanup()
    await host.close()
  }
})

it("installs usd-previs binary and NVIDIA runtime atomically and reports inspectHost", async () => {
  const root = mkdtempSync(join(tmpdir(), "usd-install-test-"))
  try {
    const env = {
      USD_PREVIS_DATA_DIR: root,
      USD_PREVIS_RELEASE_BASE_URL: "https://example.test/releases/download",
      PATH: "",
    }
    const marker = readPackage().opencodeIntegration

    assert.deepEqual(inspectHost(env, "win32"), { kind: "not-found" })

    const unsupported = await installHost(marker, "0.1.1", env, { platform: "darwin", arch: "arm64" })
    assert.equal(unsupported.outcome, "refused")

    const downloadedUrls: string[] = []
    let runtimeCalled = false
    const fakeBinary = Buffer.alloc(4096, 0x4d)
    const installed = await installHost(marker, "0.1.1", env, {
      platform: "win32",
      arch: "x64",
      fetch: (async (url: string | URL) => {
        downloadedUrls.push(String(url))
        return new Response(fakeBinary, { status: 200 })
      }) as typeof globalThis.fetch,
      runInstallRuntime: async (_bin, runtimeDir) => {
        runtimeCalled = true
        mkdirSync(join(runtimeDir, "ovstage", "bin"), { recursive: true })
        writeFileSync(join(runtimeDir, "ovstage", ".complete"), "0.4.0\n")
        mkdirSync(join(runtimeDir, "ovrtx", "bin", "library", "mdl", "Base"), { recursive: true })
        mkdirSync(join(runtimeDir, "ovrtx", "bin", "cache", "shadercache", "vulkan", "gpu_foundation", "common"), {
          recursive: true,
        })
        writeFileSync(join(runtimeDir, "ovrtx", "bin", "library", "mdl", "Base", "OmniPBR.mdl"), "")
        writeFileSync(
          join(runtimeDir, "ovrtx", "bin", "cache", "shadercache", "vulkan", "gpu_foundation", "common", "version"),
          "1",
        )
      },
    })

    assert.equal(installed.outcome, "installed")
    assert.equal(runtimeCalled, true)
    assert.deepEqual(downloadedUrls, [
      "https://example.test/releases/download/usd-v0.1.1/usd-previs-windows-x86_64.exe",
    ])
    assert.ok(existsSync(defaultBinaryPath(env, "win32")))
    assert.ok(existsSync(defaultRuntimeDir(env, "win32")))
    assert.deepEqual(inspectHost(env, "win32"), { kind: "found", version: "0.1.1" })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it("rejects an empty ovstage/bin as incomplete and times out stalled runtime installation cleanly", async () => {
  const root = mkdtempSync(join(tmpdir(), "usd-runtime-guard-"))
  try {
    const env = { USD_PREVIS_DATA_DIR: root, PATH: "" }
    const binPath = defaultBinaryPath(env, process.platform)
    const runtimeDir = defaultRuntimeDir(env, process.platform)
    mkdirSync(join(root, "bin"), { recursive: true })
    writeFileSync(binPath, Buffer.alloc(2048, 0x4d))
    mkdirSync(join(runtimeDir, "ovstage", "bin"), { recursive: true })
    mkdirSync(join(runtimeDir, "ovrtx", "bin", "library", "mdl", "Base"), { recursive: true })
    mkdirSync(join(runtimeDir, "ovrtx", "bin", "cache", "shadercache", "vulkan", "gpu_foundation", "common"), {
      recursive: true,
    })
    writeFileSync(join(runtimeDir, "ovrtx", "bin", "library", "mdl", "Base", "OmniPBR.mdl"), "")
    writeFileSync(
      join(runtimeDir, "ovrtx", "bin", "cache", "shadercache", "vulkan", "gpu_foundation", "common", "version"),
      "1",
    )

    assert.equal(hasValidRuntime(runtimeDir), false)
    assert.deepEqual(inspectHost(env, process.platform), { kind: "not-found" })

    // A partial legacy ovstage/bin with only plugins/ must also be rejected.
    mkdirSync(join(runtimeDir, "ovstage", "bin", "plugins"), { recursive: true })
    assert.equal(hasValidRuntime(runtimeDir), false)

    // A mismatched .complete version must fail even when legacy ovstage DLLs exist.
    writeFileSync(join(runtimeDir, "ovstage", "bin", "ovstage.dll"), "")
    writeFileSync(join(runtimeDir, "ovstage", "bin", "ovstage-dynamic.dll"), "")
    writeFileSync(join(runtimeDir, "ovstage", "bin", "ovstage_history.dll"), "")
    assert.equal(hasValidRuntime(runtimeDir), true)
    writeFileSync(join(runtimeDir, "ovstage", ".complete"), "0.3.0\n")
    assert.equal(hasValidRuntime(runtimeDir), false)

    // A mismatched ovrtx .complete version must also be rejected.
    writeFileSync(join(runtimeDir, "ovstage", ".complete"), "0.4.0\n")
    assert.equal(hasValidRuntime(runtimeDir), true)
    writeFileSync(join(runtimeDir, "ovrtx", ".complete"), "0.6.0\n")
    assert.equal(hasValidRuntime(runtimeDir), false)

    const started = Date.now()
    await assert.rejects(
      runInstallRuntimeProcess(process.execPath, runtimeDir, env, 150, ["-e", "setTimeout(() => {}, 30000)"]),
      /NVIDIA runtime download timed out/,
    )
    assert.ok(Date.now() - started < 5000)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it("auto-attaches the only free host when opening the panel, never auto-attaches on commands, lists multiple offers, and stops via shutdown RPC", async () => {
  const project = mkdtempSync(join(tmpdir(), "usd-scenes-test-"))
  let shutdownCalled = false
  let host1Inputs = 0
  let host2Inputs = 0
  const makeHost = (doc: string, instanceID: string | undefined, onInput?: () => void) =>
    startFakeHost({
      hostVersion: readPackage().version,
      appVersion: readPackage().version,
      capabilities: {
        methods: ["hello", "context", "viewport_input", "shutdown"],
        operations: [],
        undo: "transactional",
        background: false,
      },
      methods: {
        context: () => ({
          ...(instanceID ? { instance_id: instanceID } : {}),
          document: doc,
          revision: 1,
          camera_mode: "agent",
          direct_stream: { port: 1, token: "t" },
        }),
        viewport_input: () => {
          onInput?.()
          return { camera_mode: "user", revision: 1 }
        },
        shutdown: () => {
          shutdownCalled = true
          return { status: "stopping" }
        },
      },
    })
  const host = await makeHost("hero.usda", "usd_host_1", () => {
    host1Inputs += 1
  })
  const host2 = await makeHost("alt.usda", "usd_host_2", () => {
    host2Inputs += 1
  })
  // Like a 0.1.1 engine: no instance_id.
  const host3 = await makeHost("set.usda", undefined)
  const plugin = await loadPlugin()
  try {
    mkdirSync(join(project, "scenes"), { recursive: true })
    mkdirSync(join(project, "node_modules", "ignored"), { recursive: true })
    writeFileSync(join(project, "scenes", "hero.usda"), "#usda 1.0\n")
    writeFileSync(join(project, "scenes", ".usd-previs-live.usda"), "#usda 1.0\n")
    writeFileSync(join(project, "node_modules", "ignored", "skip.usda"), "#usda 1.0\n")

    const scenes = listProjectScenes(project)
    assert.deepEqual(
      scenes.map((s) => s.label),
      ["scenes/hero.usda"],
    )

    // Single free offer: opening the panel attaches it immediately without a prior tool call.
    assert.deepEqual(
      await plugin.rpc("advertise", announcement(host.endpoint, host.scriptHandle, { offer_key: "usd-1" })),
      { outcome: "accepted" },
    )

    const autoAttached = (await plugin.rpc("viewportState", { sessionID: "ses_test" })) as {
      document: string
      offer_id: string
      instance_id: string
      direct_stream: { inputs: string[] }
    }
    assert.equal(autoAttached.document, "hero.usda")
    assert.ok(autoAttached.offer_id)
    assert.equal(autoAttached.instance_id, "usd_host_1")
    // Lifecycle and scene edits never travel over the unverified direct stream.
    assert.ok(autoAttached.direct_stream.inputs.includes("orbit"))
    for (const kind of ["stop", "launch", "attach_offer", "undo", "redo", "settings", "focus", "open_scene"]) {
      assert.ok(!autoAttached.direct_stream.inputs.includes(kind), kind)
    }

    const stopped = (await plugin.rpc("viewportInput", {
      sessionID: "ses_test",
      kind: "stop",
      expected_offer_id: autoAttached.offer_id,
      expected_instance_id: autoAttached.instance_id,
    })) as { status: string }
    assert.equal(stopped.status, "unavailable")
    assert.equal(shutdownCalled, true)

    // A refresh right after Stop never re-attaches the stopping host while its offer is still advertised.
    const afterStop = (await plugin.rpc("viewportState", { sessionID: "ses_test" })) as {
      status: string
      offers: unknown[]
    }
    assert.equal(afterStop.status, "unavailable")
    assert.deepEqual(afterStop.offers, [])

    // Commands on an unbound session must never silently auto-attach a free offer.
    const unboundCmd = (await plugin.rpc("viewportInput", {
      sessionID: "ses_other",
      kind: "undo",
    })) as { status: string }
    assert.equal(unboundCmd.status, "unavailable")
    assert.equal(host1Inputs, 0)
    assert.equal(host2Inputs, 0)

    // Multiple free offers (the stopping host stays hidden): panel stays idle and lists both.
    assert.deepEqual(
      await plugin.rpc(
        "advertise",
        announcement(host3.endpoint, host3.scriptHandle, { label: "set.usda", offer_key: "usd-3" }),
      ),
      { outcome: "accepted" },
    )
    assert.deepEqual(
      await plugin.rpc(
        "advertise",
        announcement(host2.endpoint, host2.scriptHandle, { label: "alt.usda", offer_key: "usd-2" }),
      ),
      { outcome: "accepted" },
    )

    const idle = (await plugin.rpc("viewportState", { sessionID: "ses_other" })) as {
      status: string
      offers: Array<{ offerID: string; label: string }>
    }
    assert.equal(idle.status, "unavailable")
    assert.equal(idle.offers.length, 2)

    const altOffer = idle.offers.find((o) => o.label === "alt.usda")
    assert.ok(altOffer)
    const attached = (await plugin.rpc("viewportInput", {
      sessionID: "ses_other",
      kind: "attach_offer",
      offer_id: altOffer.offerID,
    })) as { document: string; offer_id: string }
    assert.equal(attached.document, "alt.usda")
    assert.equal(attached.offer_id, altOffer.offerID)

    // Commands carrying a stale expected_offer_id or expected_instance_id are rejected before reaching the new host.
    const staleCmd = (await plugin.rpc("viewportInput", {
      sessionID: "ses_other",
      kind: "undo",
      expected_offer_id: autoAttached.offer_id,
    })) as { status: string }
    assert.equal(staleCmd.status, "unavailable")
    assert.equal(host2Inputs, 0)

    const staleInstanceCmd = (await plugin.rpc("viewportInput", {
      sessionID: "ses_other",
      kind: "undo",
      expected_instance_id: "usd_host_1",
    })) as { status: string }
    assert.equal(staleInstanceCmd.status, "unavailable")
    assert.equal(host2Inputs, 0)

    // Unowned sessions never receive project scenes or host offers in viewportState fallback.
    const foreign = (await plugin.rpc("viewportState", { sessionID: "ses_foreign" })) as Record<string, unknown>
    assert.deepEqual(foreign, { status: "unavailable" })

    // Bound session receives viewport_input when expected_offer_id and expected_instance_id match.
    const boundCmd = (await plugin.rpc("viewportInput", {
      sessionID: "ses_other",
      kind: "undo",
      expected_offer_id: attached.offer_id,
      expected_instance_id: "usd_host_2",
    })) as { camera_mode: string }
    assert.equal(boundCmd.camera_mode, "user")
    assert.equal(host2Inputs, 1)

    // Engines before 0.1.2 accept edits on their stream, so they never get one: RPC only.
    const legacyOffer = idle.offers.find((o) => o.label === "set.usda")
    assert.ok(legacyOffer)
    const legacy = (await plugin.rpc("viewportInput", {
      sessionID: "ses_test",
      kind: "attach_offer",
      offer_id: legacyOffer.offerID,
    })) as Record<string, unknown>
    assert.equal(legacy.document, "set.usda")
    assert.equal(legacy.direct_stream, undefined)
  } finally {
    await plugin.cleanup()
    await host.close()
    await host2.close()
    await host3.close()
    rmSync(project, { recursive: true, force: true })
  }
})
