import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { it } from "node:test"
import { fileURLToPath } from "node:url"
import { startFakeHost } from "../../../packages/testing/src/index.ts"
import { readPackage } from "../plugin/src/integration.ts"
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
