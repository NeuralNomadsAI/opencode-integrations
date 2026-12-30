import assert from "node:assert/strict"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { runInNewContext } from "node:vm"
import { startFakeHost } from "../../../packages/testing/src/index.ts"
import { readPackage } from "../plugin/src/integration.ts"
import { production } from "../plugin/src/production.ts"
import { resources } from "../plugin/src/resources.ts"
import { announcement, loadPlugin, memoryStorage } from "./helpers/plugin.ts"

it("accepts alternate Windows project casing but rejects a redirected delivery folder", {
  skip: process.platform !== "win32",
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "blender-case-"))
  try {
    const project = join(root, "Project")
    mkdirSync(project)
    const board = production(join(root, "PROJECT"))
    const spec = { name: "asset", recipe: "mesh:1" }
    await board("a", "plan", spec)
    await board("a", "claim", spec)
    const snapshot = join(root, "PROJECT", ".private", "blender-production", "test.blend")
    writeFileSync(snapshot, "snapshot")
    writeFileSync(join(project, "mesh.glb"), "geometry")
    await board("a", "publish", { ...spec, artifacts: ["mesh.glb"] }, snapshot)
    const lookup = async () => (await board("b", "lookup", spec)) as { hit: boolean; file: string }
    const cached = await lookup()
    assert.equal(cached.hit, true)
    const folder = `${cached.file}.files`
    rmSync(folder, { recursive: true })
    const replacement = join(root, "replacement")
    mkdirSync(replacement)
    writeFileSync(join(replacement, "mesh.glb"), "geometry")
    symlinkSync(replacement, folder, "junction")
    assert.equal((await lookup()).hit, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it("reuses only intact deliveries built with identical project inputs", async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-cache-"))
  try {
    const board = production(directory)
    const spec = { name: "tree", recipe: "maple:1", sources: ["model.py"] }
    const script = join(directory, "model.py")
    await board("a", "plan", spec)
    await board("a", "claim", spec)
    const snapshot = join(directory, ".private", "blender-production", "test.blend")
    writeFileSync(snapshot, "snapshot")
    writeFileSync(script, "first")
    writeFileSync(join(directory, "mesh.glb"), "geometry")
    await board("a", "publish", { ...spec, artifacts: ["mesh.glb"] }, snapshot)
    const lookup = async () =>
      (await board("b", "lookup", spec)) as { hit: boolean; file: string; artifacts: { file: string }[] }
    const cached = await lookup()
    assert.ok(cached.hit)
    assert.ok(cached.artifacts[0])
    writeFileSync(cached.artifacts[0].file, "bad")
    assert.equal((await lookup()).hit, false)
    writeFileSync(cached.artifacts[0].file, "geometry")
    writeFileSync(script, "second")
    assert.equal((await lookup()).hit, false)
    writeFileSync(script, "first")
    writeFileSync(cached.file, "corrupted")
    assert.equal((await lookup()).hit, false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

const panelID = "neuralnomads.blender"
const sessionID = "ses_test"
it("recovers a generated layout after process loss and checks project deliveries and quotas", {
  skip: !process.env.NEURALNOMADS_BLENDER_EXECUTABLE,
  timeout: 120000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-studio-"))
  const p = await loadPlugin({
    location: { directory },
    options: { blenderExecutable: process.env.NEURALNOMADS_BLENDER_EXECUTABLE, domainTools: true },
  })
  const call = async (name: string, args: Record<string, unknown>) =>
    JSON.parse(String((await p.tool(`blender_${name}`, args)).content))
  const production = (action: string, params = {}) => call("production", { action, params })
  try {
    await production("style", { value: { height: 4 } })
    await production("helper", { name: "elevate", value: "def elevate(o): o.location.z=STYLE['height']" })
    await production("layout", { name: "ring", value: { kind: "radial", source: "Cube", count: 12, radius: 8 } })
    await call("hosts", { headless: "start_factory" })
    const active = await call("hosts", { headless: "recovery", enabled: true })
    assert.ok(active.recovery.bytes > 0, JSON.stringify(active.recovery))
    const edit = await call("execute_code", {
      style: true,
      helpers: ["elevate"],
      code: "import bpy\nelevate(bpy.data.objects['Cube'])",
    })
    assert.equal(edit.recovery.reused_checkpoint, true)
    const preview = await call("geometry", { action: "generate", params: { layout: "ring" } })
    assert.equal(preview.applied, false)
    const layout = await call("geometry", { action: "generate", params: { layout: "ring", apply: true } })
    assert.equal(layout.count, 12)
    process.kill(active.worker.pid)
    await delay(700)
    const read = await call("execute_code", {
      read_only: true,
      code: "import bpy\nresult=[len(bpy.context.scene.objects),bpy.data.objects['Cube'].location.z]",
    })
    assert.deepEqual(read.result, [15, 4])
    const audit = await call("execute_code", {
      audit: { strict: true, protect: [{ object: "Cube", path: "location", evaluated: true }] },
      code: `import bpy
setattr(bpy.context.scene.render,'resolution_'+'x',-4)
exec("bpy.data.objects['Cube'].location.x=9")`,
    })
    assert.ok(audit.rollback?.restored, JSON.stringify(audit))
    assert.deepEqual(
      audit.audit.mismatches.map((m: { code: string }) => m.code),
      ["readback", "protected_change"],
    )
    await call("save", { path: join(directory, "Ring.blend") })
    assert.equal((await production("index", { query: "ring", kind: "library" })).total, 1)
    const check = await production("quality", { artifacts: ["Ring.blend"], visible: "Cube" })
    assert.equal(check.health.objects, 15)
    assert.equal(check.files[0].passed, true)
    assert.equal((await production("quality", { artifacts: ["absent.mp4"] })).passed, false)
    await production("budget", { frames: 1, pixel_samples: 4096, renders: 1 })
    await assert.rejects(
      call("render", { output: join(directory, "bad.png"), resolution: [128, 128], samples: 1 }),
      /budget exceeded/,
    )
    const job = await call("render", {
      output: join(directory, "good.png"),
      resolution: [64, 64],
      samples: 1,
      engine: "cycles",
      device: "CPU",
    })
    assert.equal((await call("render", { task: job.task, wait_s: 60 })).state, "done")
    assert.equal((await production("budget")).pixel_samples, 0)
    assert.ok((await call("hosts", { headless: "resources" })).workers >= 1)
  } finally {
    await p.cleanup()
    rmSync(directory, { recursive: true, force: true })
  }
})
it("detects evaluated overrides, places meshes, checks motion and renders isolated diagnostic passes", {
  skip: !process.env.NEURALNOMADS_BLENDER_EXECUTABLE,
  timeout: 120000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-domains-"))
  const p = await loadPlugin({
    location: { directory },
    options: { blenderExecutable: process.env.NEURALNOMADS_BLENDER_EXECUTABLE, domainTools: true },
  })
  const call = async (name: string, args: Record<string, unknown>) =>
    JSON.parse(String((await p.tool(`blender_${name}`, args)).content))
  const spatial = (params: Record<string, unknown>) =>
    call("geometry", { action: "spatial", params: { objects: ["Cube"], target: "Plane", ...params } })
  try {
    await call("hosts", { headless: "start_factory" })
    const keywords = await call("execute_code", {
      code: `import bpy
class TEST_OT_keywords(bpy.types.Operator):
    bl_idname = "test.audit_keywords"
    bl_label = "Test audited keywords"
    line: bpy.props.IntProperty()
    fn: bpy.props.StringProperty()
    def execute(self, context):
        return {'FINISHED'} if (self.line,self.fn)==(7,"ok") else {'CANCELLED'}
bpy.utils.register_class(TEST_OT_keywords)
try:
    result = "FINISHED" in bpy.ops.test.audit_keywords(line=7, fn="ok")
finally:
    bpy.utils.unregister_class(TEST_OT_keywords)`,
    })
    assert.equal(keywords.result, true, JSON.stringify(keywords))
    const audit = await call("execute_code", {
      audit: { strict: true, frames: [3] },
      code: `import bpy
o=bpy.data.objects["Cube"]
o.keyframe_insert("location",frame=1)
bpy.context.scene.frame_set(2)
o.location[0]+=3
o.driver_add("scale",1).driver.expression="1"
o.scale.y=2
c=o.constraints.new("COPY_LOCATION")
c.target=bpy.data.objects["Light"]
o.location.z=4
tree=o.active_material.node_tree
socket=next(n for n in tree.nodes if n.type=="BSDF_PRINCIPLED").inputs["Roughness"]
tree.links.new(tree.nodes.new("ShaderNodeValue").outputs[0],socket)
socket.default_value=.2`,
    })
    assert.ok(audit.rollback?.restored, JSON.stringify(audit))
    for (const code of ["driven", "unkeyed", "constrained", "overridden", "linked_input"])
      assert.ok(
        audit.audit?.mismatches.some((x: { code: string }) => x.code === code),
        JSON.stringify(audit),
      )
    const scene = await call("execute_code", {
      code: `import bpy
s=bpy.context.scene
s.frame_set(2)
bpy.ops.mesh.primitive_plane_add(size=100,location=(0,0,-1.25))
o=bpy.data.objects["Cube"]
o.pass_index=42
result=[o.location.x,s.render.engine]`,
    })
    assert.equal(scene.result[0], 0)
    const proposal = await spatial({ action: "place", gap: 0.1 })
    assert.ok(Math.abs(proposal.objects[0].translation[2] + 0.15) < 1e-5)
    await spatial({ action: "place", gap: 0.1, apply: true })
    const placed = await spatial({ action: "measure" })
    assert.ok(Math.abs(placed.objects[0].contact.vertical_gap - 0.1) < 1e-5)
    const follow = await spatial({
      action: "follow",
      gap: 0.25,
      path: [
        [1, 0, 0],
        [2, 1, 0],
        [3, 15, 0],
      ],
      apply: true,
    })
    assert.ok(follow.applied, JSON.stringify(follow))
    assert.ok(follow.objects[0].max_key_error < 0.0001)
    const motion = await call("animation", {
      action: "motion",
      params: {
        objects: ["Cube"],
        start: 1,
        end: 3,
        ground_z: 0,
        feet: [{ object: "Cube" }],
        max_speed: 10,
        collisions: true,
      },
    })
    for (const flag of ["below_ground", "speed", "acceleration", "foot_slip", "outside_camera", "disappeared"])
      assert.ok(motion.counts[flag], JSON.stringify(motion))
    const passes = await p.tool("blender_validate", { action: "passes", params: { size: 160, samples: 1 } })
    assert.match(JSON.stringify(passes), /data:image\/png;base64,iVBOR/)
    for (const item of ["near", "normal", "legend", "material", "ao", "max_pixels", "silhouette", "wire"])
      assert.ok(JSON.stringify(passes).includes(item), item)
    const state = await call("execute_code", {
      read_only: true,
      code: `import bpy
s=bpy.context.scene
result=[s.frame_current,bpy.data.objects["Cube"].pass_index,s.render.engine]`,
    })
    assert.deepEqual(state.result, [2, 42, scene.result[1]])
  } finally {
    await p.cleanup()
    rmSync(directory, { recursive: true, force: true })
  }
})
it("limits look development and keeps the best measured material only on apply", {
  skip: !process.env.NEURALNOMADS_BLENDER_EXECUTABLE,
  timeout: 120000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-look-"))
  const p = await loadPlugin({
    location: { directory },
    options: { blenderExecutable: process.env.NEURALNOMADS_BLENDER_EXECUTABLE, domainTools: true },
  })
  const call = async (name: string, args: Record<string, unknown>) =>
    JSON.parse(String((await p.tool(`blender_${name}`, args)).content))
  try {
    await call("hosts", { headless: "start_factory" })
    const reference = join(directory, "reference.png")
    const setup = await call("execute_code", {
      code: `import bpy
s=bpy.context.scene
s.render.engine="BLENDER_WORKBENCH"
s.display.shading.color_type="MATERIAL"
s.display.shading.light="FLAT"
s.render.resolution_x=256
s.render.resolution_y=144
s.render.resolution_percentage=100
s.render.filepath=${JSON.stringify(reference)}
m=bpy.data.objects["Cube"].active_material
m.diffuse_color=(.62,.3,.2,1)
bpy.ops.render.render(write_still=True)
m.diffuse_color=(.5,.3,.2,1)
result=m.name`,
    })
    const params = {
      reference,
      camera: false,
      tune: ["materials"],
      materials: [setup.result],
      size: 256,
      max_renders: 3,
      target_mae: 0,
    }
    const read = async () =>
      (
        await call("execute_code", {
          read_only: true,
          code: "import bpy\nresult=bpy.data.objects['Cube'].active_material.diffuse_color[0]",
        })
      ).result
    const proposal = await call("material", { action: "optimize", params })
    assert.equal(proposal.renders, 3)
    assert.equal(await read(), 0.5)
    const best = await call("material", { action: "optimize", params: { ...params, apply: true } })
    assert.ok(best.applied && best.mae < best.initial_mae, JSON.stringify(best))
    assert.ok(Math.abs((await read()) - 0.62) < 1e-5)
  } finally {
    await p.cleanup()
    rmSync(directory, { recursive: true, force: true })
  }
})
it("audits private iterations, matches images, fits motion and cancels jobs", {
  skip: !process.env.NEURALNOMADS_BLENDER_EXECUTABLE,
  timeout: 120000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-iteration-"))
  const p = await loadPlugin({
    location: { directory },
    options: { blenderExecutable: process.env.NEURALNOMADS_BLENDER_EXECUTABLE },
  })
  const call = async (name: string, args: Record<string, unknown>) =>
    JSON.parse(String((await p.tool(`blender_${name}`, args)).content))
  const host = (headless: string, params = {}, extra = {}) => call("hosts", { headless, params, ...extra })
  try {
    await host("start_factory")
    const reference = join(directory, "reference.png"),
      render = join(directory, "input.png")
    const edit = await call("execute_code", {
      iteration: { size: 384, reference, max_mae: 1, visible: { object: "Cube" } },
      code: `import bpy
s=bpy.context.scene
s.render.engine='BLENDER_WORKBENCH'
s.render.resolution_x=384
s.render.resolution_y=216
s.render.resolution_percentage=0
s.render.resolution_percentage=100
for i in range(10):
 bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=2,radius=.25+.02*i,location=(i%3*1.6-1.6,i%2*1.5-1,i//3-1.5))
s.render.filepath=${JSON.stringify(reference)}
bpy.ops.render.render(write_still=True)
s.camera.location.x+=.12
s.render.filepath=${JSON.stringify(render)}
bpy.ops.render.render(write_still=True)`,
    })
    assert.equal(edit.audit.mismatches[0].actual, 1)
    assert.ok(edit.iteration.passed, JSON.stringify(edit.iteration).slice(-600))
    assert.ok(statSync(edit.iteration.preview).size > 500)
    const fit = await host("align", { reference, render })
    assert.ok(fit.rmse_px < fit.initial_rmse_px)
    const optimized = await host("optimize", { reference, iterations: 2, exposure: true }, { apply: true })
    assert.ok(optimized.applied && optimized.mae < optimized.initial_mae, JSON.stringify(optimized))
    const mesh = await host("bmesh", { object: "Cube", steps: [{ op: "triangulate" }] })
    assert.equal(mesh.after.faces, 12)
    await call("execute_code", {
      code: `import bpy
o=bpy.data.objects["Cube"]
o.keyframe_insert("location",frame=1)
o.location.x=12
o.keyframe_insert("location",frame=4)
bpy.context.scene.frame_set(2)`,
    })
    const range = await host("camera", { start: 1, end: 4 }, { objects: ["Cube"], exact: true, fit: true })
    assert.equal(range.sampled_frames.length, 4)
    assert.deepEqual(range.objects[0].outside_frames, [])
    const job = await call("execute_code", {
      background: true,
      code: "import time,bpy\nbpy.context.scene.frame_end=7\ntime.sleep(15)",
    })
    await delay(700)
    await host("jobs", { action: "cancel", id: job.id })
    const done = await host("jobs", { action: "wait", id: job.id })
    assert.equal(done.state, "cancelled", JSON.stringify(done))
    assert.ok(done.result.rollback.restored)
    assert.equal(done.committed, undefined)
    const state = await call("execute_code", {
      read_only: true,
      code: "import bpy\nresult=[bpy.context.scene.frame_current,bpy.context.scene.frame_end]",
    })
    assert.deepEqual(state.result, [2, 250])
  } finally {
    await p.cleanup()
    rmSync(directory, { recursive: true, force: true })
  }
})
it("keeps user budget limits across reloads and protects them from agent resets", async () => {
  const storage = memoryStorage()
  for (const reload of [false, true]) {
    const p = await loadPlugin({ storage, options: { domainTools: true } })
    const panel = async (payload?: object, id = sessionID) =>
      (await p.rpc("panelAction", { sessionID: id, panelID, action: payload ? "budget" : "status", payload })) as {
        budget: { active: boolean; renders?: number; frames?: number; until?: number }
        error?: string
      }
    try {
      assert.equal((await panel()).budget.active, reload)
      if (!reload) {
        assert.equal((await panel({ enabled: true })).budget.active, true)
        const start = await panel({ seconds: 600, renders: 3, frames: 90 })
        assert.equal((await panel({ renders: 5 })).budget.until, start.budget.until)
        assert.match((await panel({ frames: -1 })).error ?? "", /frames/)
        assert.equal((await panel(undefined, "ses_one")).budget.active, false)
      } else {
        assert.equal((await panel()).budget.renders, 5)
        assert.equal((await panel()).budget.frames, 90)
        await assert.rejects(p.tool("blender_production", { action: "budget", params: { reset: true } }), /panel/)
        assert.equal((await panel({ frames: null })).budget.frames, undefined)
        assert.equal((await panel({ enabled: false })).budget.active, false)
      }
    } finally {
      await p.cleanup()
    }
  }
})
it("keeps the panel render choice across reloads and isolated by conversation", async () => {
  const storage = memoryStorage()
  for (const expected of ["auto", "scene"]) {
    const p = await loadPlugin({ storage })
    const mode = async (action: string, id = sessionID) =>
      ((await p.rpc("panelAction", { sessionID: id, panelID, action })) as { renderMode: string }).renderMode
    try {
      assert.equal(await mode("status"), expected)
      assert.equal(await mode("render_scene"), "scene")
      assert.equal(await mode("status", "ses_one"), "auto")
      if (expected === "scene") assert.equal(await mode("render_auto"), "auto")
    } finally {
      await p.cleanup()
    }
  }
})
it("offers the Rune bundle but refuses unowned sessions and denied launches", async () => {
  const p = await loadPlugin({ answer: () => "deny" })
  try {
    const bundle = (await p.rpc("panelBundle")) as { manifest: { id: string }; files: Record<string, string> }
    assert.equal(bundle.manifest.id, panelID)
    assert.ok(bundle.files["init.ts"])
    assert.match(
      JSON.stringify(await p.rpc("panelAction", { sessionID: "ses_unknown", panelID, action: "start" })),
      /ownership/,
    )
    await assert.rejects(p.tool("blender_hosts", { headless: "start" }), /rejected/)
    await assert.rejects(p.tool("blender_hosts", { headless: "start_factory" }), /rejected/)
    await assert.rejects(p.tool("blender_hosts", { headless: "start", attach: "other" }), /one Blender/)
    assert.equal(p.registry.counts().offers, 0)
  } finally {
    await p.cleanup()
  }
})

const blender = process.env.NEURALNOMADS_BLENDER_EXECUTABLE
async function waitFor(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 500; i++) {
    if (await check()) return
    await delay(20)
  }
  assert.fail("Timed out waiting for Blender test barrier")
}

it("shares an in-flight wake with panel selection and admits first edits without a context read", {
  skip: !blender,
  timeout: 90000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-wake-"))
  const baseline = resources().workers
  let gate: Promise<void> | undefined
  let release!: () => void
  let asked = false
  const p = await loadPlugin({
    location: { directory },
    options: { blenderExecutable: blender },
    answer: async (action) => {
      if (gate && action === "blender_execute_code") {
        asked = true
        await gate
      }
      return "allow" as const
    },
  })
  const call = async (name: string, args = {}) => JSON.parse(String((await p.tool(`blender_${name}`, args)).content))
  const host = (headless: string, params = {}) => call("hosts", { headless, params })
  const panel = (action: string, name: string) =>
    p.rpc("panelAction", { sessionID, panelID, action, payload: { name } })
  try {
    const first = await host("start_factory")
    await panel("start_factory", "B")
    await host("idle", { seconds: 1 })
    await waitFor(async () => !!(await host("status")).suspended && resources().workers === baseline + 1)
    assert.ok((await call("hosts")).suspended)
    assert.equal(resources().workers, baseline + 1)
    const select = panel("select", "main")
    await waitFor(() => resources().workers === baseline + 2)
    const [selected, mesh] = await Promise.all([
      select,
      host("bmesh", { object: "Cube", steps: [{ op: "triangulate" }] }),
    ])
    assert.equal(mesh.after.faces, 12)
    const resumed = await host("status")
    assert.notEqual(resumed.worker.pid, first.worker.pid)
    assert.equal((selected as typeof resumed).worker.pid, resumed.worker.pid)
    assert.equal((selected as typeof resumed).instanceID, resumed.instanceID)
    assert.equal(resources().workers, baseline + 2)
    await waitFor(async () => !!(await host("status")).suspended && resources().workers === baseline + 1)
    await host("idle", { seconds: 0 })
    const job = await call("execute_code", {
      background: true,
      iteration: { path: join(directory, "resumed.blend"), render: false },
      code: "import bpy\nresult=len(bpy.data.objects['Cube'].data.polygons)",
    })
    const done = await host("jobs", { action: "wait", id: job.id })
    assert.equal(done.state, "done", JSON.stringify(done))
    assert.equal(done.result.result, 12)
    assert.ok(done.result.iteration.saved && done.result.iteration.verification)
    gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const pending = host("bmesh", { object: "Cube", steps: [{ op: "triangulate" }] })
    await waitFor(() => asked)
    await call("hosts", { headless: "select", name: "B" })
    release()
    await assert.rejects(pending, /target changed/)
    const untouched = await call("execute_code", {
      read_only: true,
      code: "import bpy\nresult=len(bpy.data.objects['Cube'].data.polygons)",
    })
    assert.equal(untouched.result, 6)
  } finally {
    release?.()
    await p.cleanup()
    rmSync(directory, { recursive: true, force: true })
    assert.equal(resources().workers, baseline)
  }
})

it("drains the actual draw before edits on either side of preparing without replaying input", {
  skip: !blender,
  timeout: 70000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-draw-"))
  const p = await loadPlugin({ location: { directory }, options: { blenderExecutable: blender } })
  const script = async (code: string) => JSON.parse(String((await p.tool("blender_execute_code", { code })).content))
  try {
    await p.tool("blender_hosts", { headless: "start_factory" })
    const setup = await script(`import live,time,pathlib
folder=pathlib.Path(${JSON.stringify(directory)})
original=live.Live.pull
def hold(self,commands,*args):
    if commands:
        with (folder/'draws').open('a') as log: log.write(commands[0]['kind'][0])
        for _ in range(1500):
            if (folder/'release').exists(): break
            time.sleep(.01)
    return original(self,commands,*args)
live.Live.pull=hold`)
    assert.equal(setup.status, "executed", JSON.stringify(setup))
    const { streamID } = (await p.rpc("viewportState", { sessionID, live: true })) as { streamID: string }
    const draw = async (commands: object[], resume = false) =>
      (await p.rpc("viewportInput", { sessionID, streamID, commands, resume })) as { status: string }
    const release = join(directory, "release"),
      draws = join(directory, "draws")
    for (const late of [false, true]) {
      rmSync(release, { force: true })
      const request = draw([{ kind: "grid" }])
      await waitFor(() => existsSync(draws) && statSync(draws).size === (late ? 2 : 1))
      if (late) assert.equal((await request).status, "preparing")
      const edit = script("import bpy\nbpy.context.scene['edited']=True")
      try {
        await waitFor(
          async () =>
            !!((await p.rpc("panelAction", { sessionID, panelID, action: "status" })) as { viewPending: boolean })
              .viewPending,
        )
        assert.deepEqual(await draw([], true), { status: "paused", accepted: true })
      } finally {
        writeFileSync(release, "")
      }
      assert.equal((await edit).status, "executed")
      assert.equal((late ? await draw([], true) : await request).status, "ready")
      assert.equal((await draw([])).status, "ready")
    }
    assert.equal(readFileSync(draws, "utf8"), "gg")
    // Run the real panel against the worker, including Rune's binary frame
    // summary (no JSON status or custom fields survive this transport).
    const changed = { Connect() {} }
    const cn = {
      context: () => ({ sessionId: sessionID }),
      contextChanged: changed,
      plugin: {
        changed,
        action: async () => ({ result: await p.rpc("panelAction", { sessionID, panelID, action: "status" }) }),
      },
      viewport: {
        input: (args: object) => p.rpc("viewportInput", { sessionID, ...args }),
        frame: async (args: object) => {
          const { width, frame_seq } = (await p.rpc("viewportFrame", { sessionID, ...args })) as {
            width: number
            frame_seq: number
          }
          return { width, frame_seq }
        },
      },
    }
    const source = readFileSync(new URL("../plugin/panel/init.ts", import.meta.url), "utf8")
    const panel = runInNewContext(
      `${stripTypeScriptTypes(source)}
      ;({start() {
        live=true; liveInstance=state.instanceID; streamID=${JSON.stringify(streamID)}
        clock={quality:640}; remote={combined:true,commands:[]}
      },input,refresh:()=>act("status"),idle:()=>!busy && !remote?.busy,paused:()=>remote?.paused})`,
      { module: {}, require: () => cn },
    )
    await waitFor(panel.idle)
    panel.start()
    for (const kind of ["pause", "grid"]) {
      const count = statSync(draws).size
      rmSync(release, { force: true })
      const marker = join(directory, kind)
      const edit = script(`import pathlib,time
pathlib.Path(${JSON.stringify(marker)}).touch()
for _ in range(1500):
    if pathlib.Path(${JSON.stringify(release)}).exists(): break
    time.sleep(.01)`)
      try {
        await waitFor(() => existsSync(marker))
        panel.input(kind)
        await waitFor(() => panel.idle() && panel.paused())
        assert.equal(statSync(draws).size, count)
      } finally {
        writeFileSync(release, "")
      }
      assert.equal((await edit).status, "executed")
      await panel.refresh()
      await waitFor(panel.idle)
      assert.equal(statSync(draws).size, count + 1)
    }
    assert.equal(readFileSync(draws, "utf8"), "ggpg")
  } finally {
    await p.cleanup()
    rmSync(directory, { recursive: true, force: true })
  }
})

it("recovers the scene and retains backups when a failed postcondition loses the output directory", {
  skip: !blender,
  timeout: 60000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-partial-"))
  const p = await loadPlugin({ location: { directory }, options: { blenderExecutable: blender } })
  const folder = join(directory, "outputs")
  mkdirSync(folder)
  writeFileSync(join(folder, "note.txt"), "original")
  try {
    await p.tool("blender_hosts", { headless: "start_factory" })
    const failed = JSON.parse(
      String(
        (
          await p.tool("blender_execute_code", {
            code: `import bpy,shutil\nbpy.data.objects['Cube'].location.x=9\nshutil.rmtree(${JSON.stringify(folder)})`,
            rollback_files: ["outputs/note.txt"],
            validate: { checks: [{ object: "Cube", path: "location[0]", value: 0 }] },
          })
        ).content,
      ),
    )
    assert.equal(failed.message, "Postcondition failed")
    assert.equal(failed.rollback.restored, false)
    assert.ok(failed.rollback.scene.restored && existsSync(failed.rollback.path))
    assert.equal(failed.rollback.outputs.restored, false)
    assert.ok(failed.rollback.outputs.error)
    assert.equal(readFileSync(join(failed.rollback.outputs.backups, "0"), "utf8"), "original")
    const check = await p.tool("blender_execute_code", {
      read_only: true,
      code: "import bpy\nresult=bpy.data.objects['Cube'].location.x",
    })
    assert.equal(JSON.parse(String(check.content)).result, 0)
  } finally {
    await p.cleanup()
    rmSync(directory, { recursive: true, force: true })
  }
})

it("reports late cancellation during recovery capture for scripts and unwrapped mesh results", {
  skip: !blender,
  timeout: 60000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-commit-"))
  const p = await loadPlugin({ location: { directory }, options: { blenderExecutable: blender } })
  const call = async (name: string, args: Record<string, unknown>) =>
    JSON.parse(String((await p.tool(`blender_${name}`, args)).content))
  const marker = join(directory, "saving"),
    release = join(directory, "release")
  try {
    await call("hosts", { headless: "start_factory" })
    await call("hosts", { headless: "recovery", enabled: true })
    const code = `import bpy,pathlib,time
def hold(*args):
    pathlib.Path(${JSON.stringify(marker)}).touch()
    for _ in range(1500):
        if pathlib.Path(${JSON.stringify(release)}).exists(): break
        time.sleep(.01)
bpy.app.handlers.save_pre.append(hold)
bpy.data.objects['Cube'].location.x += 1`
    for (const mesh of [false, true]) {
      rmSync(marker, { force: true })
      rmSync(release, { force: true })
      const { id } = mesh
        ? await call("hosts", {
            headless: "bmesh",
            background: true,
            params: { object: "Cube", steps: [{ op: "triangulate" }] },
          })
        : await call("execute_code", { background: true, code })
      const control = (action: string) => call("hosts", { headless: "jobs", params: { action, id } })
      try {
        await waitFor(() => existsSync(marker))
        assert.equal((await control("cancel")).committed, true)
      } finally {
        writeFileSync(release, "")
      }
      const done = await control("wait")
      assert.equal(done.state, "cancelled")
      assert.equal(done.committed, true)
      if (mesh) assert.equal(done.result.after.faces, 12)
      const check = await call("execute_code", {
        read_only: true,
        code: "import bpy\no=bpy.data.objects['Cube']\nresult=[o.location.x,len(o.data.polygons)]",
      })
      assert.deepEqual(check.result, [1, mesh ? 12 : 6])
    }
  } finally {
    await p.cleanup()
    rmSync(directory, { recursive: true, force: true })
  }
})

it("cancels iteration during save and during isolated quality without undoing committed edits", {
  skip: !blender,
  timeout: 60000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-cancel-"))
  const p = await loadPlugin({ location: { directory }, options: { blenderExecutable: blender } })
  const marker = join(directory, "saving")
  const jobAction = async (action: string, id: string) =>
    JSON.parse(String((await p.tool("blender_hosts", { headless: "jobs", params: { action, id } })).content))
  try {
    await p.tool("blender_hosts", { headless: "start_factory" })
    for (const stage of ["save", "quality"]) {
      rmSync(marker, { force: true })
      const pause =
        stage === "save"
          ? `def hold(*args):
    bpy.app.handlers.save_pre.remove(hold)
    pathlib.Path(${JSON.stringify(marker)}).touch()
    time.sleep(1)
bpy.app.handlers.save_pre.append(hold)`
          : `import subprocess
launch = subprocess.Popen
def hold(command, **kwargs):
    subprocess.Popen = launch
    script = command.index("--python")
    wait = ${JSON.stringify(`import pathlib,time; pathlib.Path(${JSON.stringify(marker)}).touch(); time.sleep(20)`)}
    return launch(command[:script]+["--python-expr",wait]+command[script:], **kwargs)
subprocess.Popen = hold`
      const job = JSON.parse(
        String(
          (
            await p.tool("blender_execute_code", {
              background: true,
              iteration: { path: join(directory, `${stage}.blend`) },
              code: `import bpy,pathlib,time
bpy.data.objects['Cube'].location.x=17
${pause}`,
            })
          ).content,
        ),
      )
      await waitFor(() => existsSync(marker))
      assert.equal(JSON.parse(String((await p.tool("blender_hosts", {})).content)).worker.phase, "ready")
      const start = Date.now()
      await jobAction("cancel", job.id)
      const done = await jobAction("wait", job.id)
      assert.equal(done.state, "cancelled", JSON.stringify(done))
      assert.ok(done.result.committed && done.result.iteration.cancelled)
      assert.equal(done.result.rollback, undefined)
      assert.equal(done.result.iteration.verification, undefined)
      const check = await p.tool("blender_execute_code", {
        read_only: true,
        code: "import bpy\nresult=bpy.data.objects['Cube'].location.x",
      })
      assert.equal(JSON.parse(String(check.content)).result, 17)
      assert.ok(Date.now() - start < 10000, "Verification child kept the worker busy after cancellation")
    }
  } finally {
    await p.cleanup()
    rmSync(directory, { recursive: true, force: true })
  }
})
it("pins private targets across auto, panel switches, closure and reused names", {
  skip: !blender,
  timeout: 60000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-target-"))
  const p = await loadPlugin({ location: { directory }, options: { blenderExecutable: blender } })
  const host = async (headless: string, name?: string) =>
    JSON.parse(String((await p.tool("blender_hosts", { headless, ...(name ? { name } : {}) })).content))
  const panel = async (action: string, name: string) =>
    p.rpc("panelAction", { sessionID, panelID, action, payload: { name } })
  const write = () => p.tool("blender_execute_code", { code: "import bpy\nbpy.context.scene['wrong']=True" })
  const desktop = await startFakeHost({ appVersion: "5.3.0", methods: { scene: () => ({ revision: 1 }) } })
  try {
    const first = await host("start_factory", "A")
    await p.rpc("advertise", announcement(desktop.endpoint, desktop.scriptHandle))
    assert.equal((await host("auto")).worker.pid, first.worker.pid)
    const second = (await panel("start_factory", "B")) as {
      label: string
      instanceID: string
      agent: { instanceID: string }
    }
    assert.equal(first.label, "Untitled · 1")
    assert.equal(second.label, "Untitled · 2")
    assert.equal(second.agent.instanceID, first.instanceID)
    assert.equal((await host("auto")).instanceID, first.instanceID)
    await p.tool("blender_execute_code", { code: "import bpy\nbpy.data.objects['Cube'].location.z=17" })
    const height = async () =>
      JSON.parse(
        String(
          (
            await p.tool("blender_execute_code", {
              read_only: true,
              code: "import bpy\nresult=bpy.data.objects['Cube'].location.z",
            })
          ).content,
        ),
      ).result
    assert.equal(await height(), 17)
    await p.prompt()
    assert.equal((await host("auto")).instanceID, second.instanceID)
    assert.equal(await height(), 0)
    const clean = async () =>
      assert.equal(
        JSON.parse(
          String(
            (
              await p.tool("blender_execute_code", {
                read_only: true,
                code: "import bpy\nresult='wrong' in bpy.context.scene",
              })
            ).content,
          ),
        ).result,
        false,
      )
    await clean()
    await panel("select", "A")
    assert.equal(await height(), 0)
    const old = await host("select", "B")
    await host("stop")
    await assert.rejects(write(), /target changed/)
    await assert.rejects(host("auto"), /target changed/)
    await host("select", "A")
    assert.equal(await height(), 17)
    await p.tool("blender_save", { path: join(directory, "left", "Scene.blend") })
    await clean()
    await host("start_factory", "B")
    await p.tool("blender_save", { path: join(directory, "right", "Scene.blend") })
    assert.deepEqual(
      (await host("status")).workers.map((w: { label: string }) => w.label),
      ["Scene.blend · left", "Scene.blend · right"],
    )
    const journal = await host("history")
    assert.equal(journal.entries.find((e: { action: string }) => e.action === "edit").instanceID, first.instanceID)
    await clean()
    const stale = await p.rpc("panelAction", {
      sessionID,
      panelID,
      action: "stop",
      payload: { expectedInstance: old.instanceID },
    })
    assert.match(JSON.stringify(stale), /instance has changed/)
    const offerID = p.registry.hosts().offers[0]?.offerID
    assert.ok(offerID)
    await p.tool("blender_hosts", { attach: offerID })
    assert.equal((await host("auto")).mode, "interactive")
    await p.rpc("withdraw", { offer_key: "test-offer", token: desktop.endpoint.token })
    await assert.rejects(host("auto"), /target changed/)
    await assert.rejects(write(), /target changed/)
    await host("select", "A")
    await clean()
  } finally {
    await p.cleanup()
    await desktop.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

it("keeps a pending edit, live frames, jobs and renders attached to their own scene", {
  skip: !blender,
  timeout: 90000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-view-"))
  let release!: () => void, enter!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const waiting = new Promise<void>((resolve) => {
    enter = resolve
  })
  const p = await loadPlugin({
    location: { directory },
    options: { blenderExecutable: blender },
    answer: async (action) => {
      if (action === "blender_execute_code") {
        enter()
        await gate
      }
      return "allow" as const
    },
  })
  const tool = async (name: string, args: Record<string, unknown>) =>
    JSON.parse(String((await p.tool(`blender_${name}`, args)).content))
  const panel = async (action: string, payload = {}) =>
    (await p.rpc("panelAction", { sessionID, panelID, action, payload })) as {
      instanceID: string
      agent: { instanceID: string }
      render?: { origin: { instanceID: string } }
      error?: string
    }
  const live = async () => (await p.rpc("viewportState", { sessionID, live: true })) as { streamID: string }
  try {
    const a = await tool("hosts", { headless: "start_factory", name: "A" })
    const { streamID: old } = await live()
    const edit = tool("execute_code", { code: "import bpy\nbpy.data.objects['Cube'].location.z=31" })
    await waiting
    const b = await panel("start_factory", { name: "B" })
    assert.equal(b.error, undefined)
    assert.equal(b.agent.instanceID, a.instanceID)
    const { streamID } = await live()
    const draw = (streamID: string) =>
      p.rpc("viewportInput", { sessionID, streamID, commands: [{ kind: "end" }] }) as Promise<{ status: string }>
    assert.equal((await draw(old)).status, "unavailable")
    assert.equal((await draw(streamID)).status, "ready")
    assert.equal((await panel("save", { expectedInstance: b.instanceID })).error, undefined)
    assert.match((await panel("stop", { expectedInstance: a.instanceID })).error ?? "", /instance has changed/)
    assert.deepEqual(await p.prompt(), [])
    release()
    assert.equal((await edit).status, "executed")
    const read = () =>
      tool("execute_code", {
        read_only: true,
        code: "import bpy\nresult=[bpy.context.scene.frame_current,bpy.data.objects['Cube'].location.z]",
      })
    assert.deepEqual((await read()).result, [1, 31])
    const history = await tool("hosts", { headless: "history" })
    assert.equal(history.entries.find((row: { action: string }) => row.action === "save").instanceID, b.instanceID)
    await tool("save", { path: join(directory, "SceneA.blend") })
    const job = await tool("execute_code", { background: true, code: "result=42" })
    assert.equal(job.origin.instanceID, a.instanceID)
    const jobs = async (id: string) =>
      tool("hosts", { headless: "production", params: { action: "jobs", params: { id, action: "wait" } } })
    assert.equal((await jobs(job.id)).state, "done")
    const render = await tool("render", {
      output: join(directory, "A.png"),
      device: "CPU",
      engine: "cycles",
      samples: 1,
      resolution: [64, 64],
      unsaved: "copy",
    })
    assert.equal((await panel("status")).render?.origin.instanceID, a.instanceID)
    const [image] = await p.prompt()
    assert.ok(image?.description?.includes(b.instanceID))
    assert.deepEqual((await read()).result, [250, 0])
    assert.equal((await jobs(job.id)).origin.instanceID, a.instanceID)
    const done = await tool("render", { task: render.task, wait_s: 60 })
    assert.equal(done.state, "done")
    assert.equal(done.origin.instanceID, a.instanceID)
    assert.equal((await panel("status")).instanceID, b.instanceID)
  } finally {
    release()
    await p.cleanup()
    rmSync(directory, { recursive: true, force: true })
  }
})

it("rejects stale .blend writes, cache keys and desktop transfers from another worker", {
  skip: !blender,
  timeout: 60000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-disk-"))
  const p = await loadPlugin({ location: { directory }, options: { blenderExecutable: blender } })
  const file = join(directory, "same.blend")
  try {
    await p.tool("blender_hosts", { headless: "start_factory" })
    await p.tool("blender_save", { path: file })
    await p.tool("blender_hosts", { headless: "start_factory", file }, "ses_one")
    await p.tool("blender_execute_code", { code: "import bpy\nbpy.context.scene['owner']='A'" })
    await p.tool("blender_save")
    const saved = readFileSync(file)
    const stale = (headless: string, args = {}) => p.tool("blender_hosts", { headless, ...args }, "ses_one")
    const spec = { name: "shared", recipe: "v1", include_scene: true }
    await stale("plan", spec)
    await stale("claim", spec)
    await assert.rejects(stale("publish", spec), /changed on disk/)
    await assert.rejects(stale("lookup", spec), /changed on disk/)
    await stale("recovery", { enabled: true })
    await assert.rejects(stale("transfer"), /changed on disk/)
    const state = JSON.parse(String((await stale("status")).content))
    assert.equal(state.worker.phase, "ready")
    assert.equal(state.recovery.enabled, true)
    await assert.rejects(p.tool("blender_save", {}, "ses_one"), /changed on disk/)
    assert.match(
      JSON.stringify(await p.rpc("panelAction", { sessionID: "ses_one", panelID, action: "save" })),
      /changed on disk/,
    )
    assert.deepEqual(readFileSync(file), saved)
    await p.tool("blender_save", { path: join(directory, "copy.blend") }, "ses_one")
  } finally {
    await p.cleanup()
    rmSync(directory, { recursive: true, force: true })
  }
})
it("holds rollback outputs across a failed edit and lets the other worker save afterwards", {
  skip: !blender,
  timeout: 60000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-lock-"))
  const p = await loadPlugin({ location: { directory }, options: { blenderExecutable: blender } })
  const file = join(directory, "shared.blend")
  const started = join(directory, "editing")
  const finish = join(directory, "finish")
  try {
    await p.tool("blender_hosts", { headless: "start_factory" })
    await p.tool("blender_hosts", { headless: "start_factory" }, "ses_one")
    const save = () => p.tool("blender_save", {}, "ses_one")
    await p.tool("blender_save", { path: file }, "ses_one")
    const before = readFileSync(file)
    await p.tool("blender_execute_code", { code: "import bpy\nbpy.context.scene['owner']='B'" }, "ses_one")
    const edit = p.tool("blender_execute_code", {
      rollback_files: ["shared.blend"],
      code: `import pathlib,time
pathlib.Path(${JSON.stringify(started)}).touch()
for _ in range(500):
    if pathlib.Path(${JSON.stringify(finish)}).exists(): break
    time.sleep(.02)
raise ValueError("failed A")`,
    })
    try {
      for (let i = 0; i < 200 && !existsSync(started); i++) await delay(25)
      assert.ok(existsSync(started))
      await assert.rejects(save(), /Another Blender is writing/)
    } finally {
      writeFileSync(finish, "")
      assert.ok(JSON.parse(String((await edit).content)).rollback.restored)
    }
    assert.deepEqual(readFileSync(file), before)
    await save()
    assert.notDeepEqual(readFileSync(file), before)
  } finally {
    await p.cleanup()
    rmSync(directory, { recursive: true, force: true })
  }
})

it("does not start an edit when a slow checkpoint consumes the conversation deadline", {
  skip: !blender,
  timeout: 30000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-deadline-"))
  const p = await loadPlugin({ location: { directory }, options: { blenderExecutable: blender } })
  const marker = join(directory, "ran")
  try {
    await p.tool("blender_hosts", { headless: "start_factory" })
    await p.tool("blender_execute_code", {
      code: `import bpy,time
def slow(*args):
    bpy.app.handlers.save_pre.remove(slow)
    time.sleep(1.2)
bpy.app.handlers.save_pre.append(slow)`,
    })
    await p.rpc("panelAction", { sessionID: "ses_test", panelID, action: "budget", payload: { seconds: 1 } })
    await assert.rejects(
      p.tool("blender_execute_code", { code: `import pathlib\npathlib.Path(${JSON.stringify(marker)}).touch()` }),
      /deadline reached before/,
    )
    assert.equal(existsSync(marker), false)
  } finally {
    await p.cleanup()
    rmSync(directory, { recursive: true, force: true })
  }
})
it("queues parallel saved checks and readonly scripts", {
  skip: !blender,
  timeout: 60000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-checks-"))
  const p = await loadPlugin({ location: { directory }, options: { blenderExecutable: blender } })
  try {
    await p.tool("blender_hosts", { headless: "start_factory" })
    await p.tool("blender_save", { path: join(directory, "checks.blend") })
    await assert.rejects(
      p.tool("blender_execute_code", { readonly: true, read_only: false, code: "result=1" }),
      /Conflicting read_only/,
    )
    const mixed = await Promise.allSettled([
      p.tool("blender_inspect", { operator: "mesh.bevel" }),
      p.tool("blender_inspect", { data: { collection: "objects", name: "Cube", path: "data" } }),
      p.tool("blender_execute_code", { readonly: true, code: "import bmesh\nresult=bmesh.ops.bevel.__doc__" }),
    ])
    const saved = await Promise.allSettled(
      ["Cube", "Camera", "Light"].map((name) =>
        p.tool("blender_verify", {
          saved: true,
          ...(name === "Cube" ? {} : { render: false }),
          criteria: [{ expr: `ev('${name}').name`, op: "==", value: name }],
        }),
      ),
    )
    assert.deepEqual(
      [mixed, saved].map((group) => group.filter((r) => r.status === "rejected").map((r) => String(r.reason))),
      [[], []],
    )
    for (const result of saved) {
      assert.equal(result.status, "fulfilled")
      assert.equal(JSON.parse(String(result.value.content)).all_passed, true)
    }
    const checks = JSON.parse(
      String(
        (
          await p.tool("blender_verify", {
            render: false,
            criteria: [
              { expr: "ev('Cube').type", op: "!=", value: 0 },
              { expr: "ev('Cube').data", op: "!=", value: null },
              { expr: "world('Camera').inverted()", op: "==", value: 0 },
              { expr: "len(scene.objects)", op: "<", value: "3" },
              { expr: "len(scene.objects)", op: "==", value: 3 },
            ],
          })
        ).content,
      ),
    )
    assert.deepEqual(
      checks.criteria.map((c: { passed: boolean }) => c.passed),
      [true, true, false, false, true],
    )
    assert.match(checks.criteria[2].error, /matrix_world/)
    assert.equal(checks.criteria[3].measured, 3)
    assert.equal(checks.all_passed, false)
    await assert.rejects(
      p.tool("blender_verify", { criteria: [{ expr: "(lambda: 1)()", op: "==", value: 1 }] }),
      /criteria\[0\].*lambda/,
    )
  } finally {
    await p.cleanup()
    rmSync(directory, { recursive: true, force: true })
  }
})
it("serializes parallel private reads without queuing writes or blocking another conversation", {
  skip: !blender,
  timeout: 60000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-read-"))
  let release!: () => void
  let entered!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const waiting = new Promise<void>((resolve) => {
    entered = resolve
  })
  const p = await loadPlugin({
    location: { directory },
    options: { blenderExecutable: blender },
    answer: async (action) => {
      if (action === "blender_execute_code") {
        entered()
        await gate
      }
      return "allow" as const
    },
  })
  try {
    await p.rpc("panelAction", { sessionID, panelID, action: "prefer_factory" })
    const cold = await Promise.all([
      p.tool("blender_context"),
      p.tool("blender_inspect", { type: "Camera", match: "lens" }),
      p.tool("blender_inspect", { type: "Object", match: "location" }),
    ])
    assert.match(String(cold[0].content), /Cube/)
    assert.match(String(cold[1].content), /lens/)
    assert.match(String(cold[2].content), /location/)
    assert.equal(p.permissions.filter((x) => x.resources.includes("headless:start")).length, 1)
    await p.tool("blender_hosts", { headless: "start_factory" }, "ses_one")
    const first = p.tool("blender_execute_code", { read_only: true, code: "result=42" })
    await waiting
    const controller = new AbortController()
    const inspect = p.internals.tools.find((t) => t.name === "inspect")
    assert.ok(inspect)
    const cancelled = inspect.execute({ type: "Object" } as never, { ...p.context(), signal: controller.signal })
    const failure = assert.rejects(p.tool("blender_inspect", {}), /Give type/)
    const pending = Promise.all([
      p.tool("blender_hosts"),
      p.tool("blender_context"),
      p.tool("blender_inspect", { operator: "mesh.bevel" }),
      p.tool("blender_verify", { render: false }),
    ])
    controller.abort()
    await assert.rejects(cancelled, /abort/i)
    await assert.rejects(p.tool("blender_save", { path: join(directory, "wrong.blend") }), /busy/)
    await assert.rejects(p.tool("blender_hosts", { headless: "stop" }), /Wait for the current/)
    assert.match(String((await p.tool("blender_context", {}, "ses_one")).content), /Cube/)
    release()
    await failure
    assert.match(String((await first).content), /42/)
    const results = await pending
    assert.match(String(results[1].content), /Cube/)
    assert.match(String(results[2].content), /bevel/i)
    assert.ok(!readdirSync(directory).includes("wrong.blend"))
  } finally {
    release()
    await p.cleanup()
    rmSync(directory, { recursive: true, force: true })
  }
})
it("pauses the live view only for in-session renders and resumes the same stream", {
  skip: !blender,
  timeout: 90000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-draft-"))
  const p = await loadPlugin({ location: { directory }, options: { blenderExecutable: blender } })
  const status = async () =>
    (await p.rpc("panelAction", { sessionID, panelID, action: "status" })) as { rendering: boolean }
  try {
    await p.tool("blender_hosts", { headless: "start_factory" })
    await p.tool("blender_execute_code", {
      code: `import bpy,time
s=bpy.context.scene
s.render.engine='CYCLES'
s.cycles.samples=1
s.render.resolution_x=s.render.resolution_y=128
bpy.app.handlers.render_pre.append(lambda *_:time.sleep(.4))`,
    })
    await p.tool("blender_save", { path: join(directory, "source.blend") })
    const { streamID } = (await p.rpc("viewportState", { sessionID, live: true })) as { streamID: string }
    const draw = async (commands: object[] = []) =>
      (await p.rpc("viewportInput", { sessionID, streamID, commands })) as { status: string; clock: { frame: number } }
    const first = await draw()
    assert.equal(first.status, "ready")
    const draft = p.tool("blender_verify", { render: true, size: 128 })
    for (let i = 0; i < 100 && !(await status()).rendering; i++) await delay(20)
    assert.equal((await status()).rendering, true)
    assert.equal((await draw([{ kind: "end" }])).status, "paused")
    await draft
    for (let i = 0; i < 50 && (await status()).rendering; i++) await delay(10)
    assert.equal((await status()).rendering, false)
    assert.equal((await draw()).clock.frame, first.clock.frame)
    const job = JSON.parse(
      String((await p.tool("blender_render", { output: join(directory, "final.png"), device: "CPU" })).content),
    )
    assert.equal((await status()).rendering, false)
    assert.equal((await draw([{ kind: "end" }])).clock.frame, 250)
    assert.equal(
      JSON.parse(String((await p.tool("blender_render", { task: job.task, wait_s: 60 })).content)).state,
      "done",
    )
  } finally {
    await p.cleanup()
    rmSync(directory, { recursive: true, force: true })
  }
})
it("reuses only compatible saved stills and refuses stale or over-budget renders", {
  skip: !blender,
  timeout: 90000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-stills-"))
  const p = await loadPlugin({ location: { directory }, options: { blenderExecutable: blender, domainTools: true } })
  const call = async (name: string, args: Record<string, unknown>) =>
    JSON.parse(String((await p.tool(`blender_${name}`, args)).content))
  const still = (name: string, samples = 1) =>
    call("render", {
      output: join(directory, `${name}.png`),
      persistent: true,
      resolution: [128, 72],
      engine: "cycles",
      device: "CPU",
      samples,
    })
  try {
    await call("hosts", { headless: "start_factory" })
    await call("save", { path: join(directory, "source.blend") })
    for (const [name, samples, reused] of [
      ["initial", 1, false],
      ["warm", 1, true],
      ["changed", 2, false],
    ] as const) {
      const start = await still(name, samples)
      assert.equal(start.reused, reused)
      assert.equal(start.preflight.objects, 3)
      const result = await call("render", { task: start.task, wait_s: 60 })
      assert.equal(result.state, "done", JSON.stringify(result))
      assert.equal(result.settings.samples, samples)
    }
    await call("production", { action: "budget", params: { pixel_samples: 9 } })
    await assert.rejects(still("blocked", 2), /budget exceeded/)
    await call("production", { action: "budget", params: { reset: true } })
    await call("execute_code", { code: "import bpy\nbpy.data.objects['Cube'].location.x=1" })
    await assert.rejects(still("dirty", 2), /unsaved changes/)
    assert.ok(!readdirSync(directory).some((f) => ["dirty.png", "blocked.png"].includes(f)))
  } finally {
    await p.cleanup()
    rmSync(directory, { recursive: true, force: true })
  }
})
it("closes only the confirmed revision and distinguishes save from discard", {
  skip: !blender,
  timeout: 90000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-close-"))
  const p = await loadPlugin({ location: { directory }, options: { blenderExecutable: blender } })
  const panel = async (action: string, payload = {}) =>
    (await p.rpc("panelAction", { sessionID, panelID, action, payload })) as {
      worker?: { pid: number; file: string; revision: number; dirty: boolean }
      error?: string
    }
  const edit = async (name: string) => {
    const edit = await p.tool("blender_execute_code", { code: `import bpy\nbpy.context.active_object.name='${name}'` })
    assert.match(String(edit.content), /"status":"executed"/)
    // A plain stop refreshes the worker before checking its unsaved flag.
    assert.match((await panel("stop")).error ?? "", /Save first/)
    const { worker } = await panel("status")
    assert.ok(worker?.dirty)
    return worker
  }
  try {
    await panel("start_factory")
    const stale = await edit("First")
    const latest = await edit("KeepThis")
    assert.match((await panel("discard_close", stale)).error ?? "", /scene changed/)
    assert.equal((await panel("status")).worker?.pid, latest.pid)
    assert.deepEqual((await panel("save_close", latest)).error, undefined)
    assert.equal((await panel("status")).worker, undefined)
    const files = readdirSync(directory).filter((name) => name.endsWith(".blend"))
    assert.equal(files.length, 1)
    assert.ok(files[0])
    const file = join(directory, files[0])
    const before = readFileSync(file)
    await p.tool("blender_hosts", { headless: "start_factory", file })
    assert.match(String((await p.tool("blender_context")).content), /KeepThis/)
    const discard = await edit("DiscardThis")
    assert.equal((await panel("discard_close", discard)).error, undefined)
    assert.equal((await panel("status")).worker, undefined)
    assert.deepEqual(readFileSync(file), before)
  } finally {
    await p.cleanup()
    rmSync(directory, { recursive: true, force: true })
  }
})
it("checks geometry, solves a camera, exports native formats and resumes a suspended edit", {
  skip: !blender,
  timeout: 180000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-studio-"))
  const p = await loadPlugin({ location: { directory }, options: { blenderExecutable: blender } })
  const run = async (name: string, args: Record<string, unknown>) =>
    JSON.parse(String((await p.tool(`blender_${name}`, args)).content))
  const host = async (headless: string, params = {}) => run("hosts", { headless, params })
  try {
    await host("start_factory")
    const before = (await host("snapshot")).snapshot
    const edit = await run("execute_code", {
      memory_mb: 8192,
      validate: { checks: [{ object: "Cube", path: "location[0]", value: 1 }] },
      code: `import bpy
from bpy_extras.object_utils import world_to_camera_view
from mathutils import Vector
s=bpy.context.scene
o=bpy.data.objects["Cube"]
o.location.x=1
bpy.ops.mesh.primitive_cube_add(location=(2,0,0))
s.frame_end=3
result=[]
for v in o.bound_box:
 q=world_to_camera_view(s,s.camera,Vector(v))
 result.append([*v,q.x*800,(1-q.y)*450])
s.camera.location.x+=.2
s.camera.data.lens=47`,
    })
    assert.ok(edit.validation?.passed, JSON.stringify(edit))
    const geometry = await host("overlaps", { ground_z: -2 })
    assert.equal(geometry.pairs[0].state, "intersection_or_contact")
    assert.equal(geometry.pairs[0].classification, "penetration")
    assert.equal(geometry.ground[0].state, "floating")
    const solve = await host("solve", { points: edit.result, width: 800, height: 450 })
    assert.ok(solve.rmse_px < 0.01 && Math.abs(solve.lens_mm - 50) < 0.01, JSON.stringify(solve))
    const diff = await host("diff", { before })
    assert.ok(
      diff.added.includes("objects/Cube.001") && diff.changed["objects/Cube"],
      JSON.stringify(diff).slice(0, 600),
    )
    for (const ext of ["glb", "gltf", "obj", "stl", "fbx", "usd", "abc"]) {
      const out = await host("export", { path: join(directory, `out.${ext}`) })
      assert.ok(out.bytes > 0, JSON.stringify(out))
    }
    assert.ok((await host("assets", { action: "list", path: before })).includes("Cube"))
    const linked = await host("assets", { action: "link", path: before, names: ["Cube"] })
    assert.ok(linked[0]?.linked, JSON.stringify(linked))
    const deps = await host("dependencies")
    assert.ok(deps.files.some((f: { path: string }) => f.path === before))
    await run("execute_code", { code: "import bpy\nbpy.ops.rigidbody.object_add()" })
    const baked = await host("physics", { action: "bake", system: "rigid", start: 1, end: 3 })
    assert.ok(baked[0]?.verified, JSON.stringify(baked))
    const incomplete = await host("physics", { action: "validate", system: "all", start: 1, end: 4 })
    assert.ok(!incomplete[0].verified && incomplete[0].problems.includes("range_incomplete"))
    const keys = await host("physics", { action: "keyframes", system: "rigid", object: "Cube.001" })
    assert.ok(keys.max_matrix_error < 0.0001, JSON.stringify(keys))
    await host("idle", { seconds: 1 })
    await delay(2400)
    assert.ok((await host("status")).suspended)
    await host("idle", { seconds: 0 })
    assert.match(String((await p.tool("blender_context")).content), /Cube.001/)
    const failed = await run("execute_code", {
      code: "import bpy\nbpy.context.scene.render.resolution_percentage=0",
      validate: { checks: [{ path: "render.resolution_percentage", value: 0 }] },
    })
    assert.ok(failed.rollback?.restored && failed.validation?.checks[0].actual === 1, JSON.stringify(failed))
  } finally {
    await p.cleanup()
    rmSync(directory, { recursive: true, force: true })
  }
})
it("imports bulk geometry, checks the active scene cache, compares frames and recovers a timed-out write", {
  skip: !blender,
  timeout: 160000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-workflow-"))
  const p = await loadPlugin({ location: { directory }, options: { blenderExecutable: blender } })
  const run = async (name: string, args: Record<string, unknown>) =>
    JSON.parse(String((await p.tool(`blender_${name}`, args)).content))
  const host = async (headless: string, args: Record<string, unknown> = {}) => run("hosts", { headless, ...args })
  try {
    await host("start_factory")
    assert.ok((await host("extensions")).result.length)
    const npz = join(directory, "grid.npz")
    const made = await run("execute_code", {
      code: `import numpy as np
x,y=np.meshgrid(np.arange(201),np.arange(201))
q=(y[:-1,:-1]*201+x[:-1,:-1]).ravel()
np.savez(${JSON.stringify(npz)},positions=np.column_stack([x.ravel(),y.ravel(),np.zeros(x.size)])*.01,face_vertices=np.column_stack([q,q+1,q+202,q+201]).ravel(),face_sizes=np.full(q.size,4))`,
    })
    assert.equal(made.status, "executed")
    const mesh = await run("import", { source: "mesh_npz", path: npz })
    assert.equal(mesh.faces, 40000, JSON.stringify(mesh))
    const file = join(directory, "scene.blend")
    await run("save", { path: file })
    const spec = { name: "grid", recipe: "grid-v1", include_scene: true }
    await host("plan", spec)
    await host("claim", spec)
    await host("publish", spec)
    assert.equal((await host("lookup", spec)).hit, true)
    await run("execute_code", { code: "import bpy\nbpy.data.objects['Cube'].location.x=1" })
    assert.equal((await host("lookup", spec)).hit, false)
    const started = await run("render", {
      output: join(directory, "view_####.png"),
      frame_start: 1,
      frame_end: 3,
      analyze: true,
      resolution: [160, 100],
      engine: "workbench",
      unsaved: "copy",
    })
    const finished = await run("render", { task: started.task, wait_s: 60 })
    assert.match(readFileSync(finished.log, "utf8"), /OPENCODE_PROGRESS \{"count": 3,/)
    assert.equal(finished.frames.done, 3)
    assert.equal(finished.remaining_s, undefined)
    assert.equal(finished.result?.analysis?.frames, 3, JSON.stringify(finished).slice(-600))
    const verified = await p.tool("blender_verify", { reference: join(directory, "view_0001.png"), size: 160 })
    assert.match(JSON.stringify(verified), /mean_absolute_error/)
    assert.match(JSON.stringify(verified), /move_render_xy_px/)
    const sidecar = join(directory, "notes.txt")
    writeFileSync(sidecar, "before")
    if (process.platform !== "win32") chmodSync(sidecar, 0o664)
    const failed = await run("execute_code", {
      timeout_s: 1,
      rollback_files: ["notes.txt"],
      code: `import bpy,time,pathlib
pathlib.Path(${JSON.stringify(sidecar)}).write_text("edited")
bpy.data.objects['Cube'].name='PartialEdit'
time.sleep(10)`,
    })
    assert.equal(failed.rollback?.restored, true)
    assert.equal(readFileSync(sidecar, "utf8"), "before")
    if (process.platform !== "win32") assert.equal(statSync(sidecar).mode & 0o777, 0o664)
    assert.doesNotMatch(JSON.stringify(await run("context", {})), /PartialEdit/)
    assert.equal((await host("history")).entries.at(-1).action, "recovery")
  } finally {
    await p.cleanup()
    rmSync(directory, { recursive: true, force: true })
  }
})
it("keeps an active scene stable and chooses desktop or background for the next task", {
  skip: !blender,
  timeout: 60000,
}, async () => {
  const p = await loadPlugin({ options: { blenderExecutable: blender } })
  const gui = await startFakeHost({
    hostVersion: readPackage().version,
    appVersion: "5.3.0",
    scriptHandle: "desktop",
    capabilities: { methods: ["hello", "scene"], operations: [], undo: "grouped_best_effort", background: false },
    methods: { scene: () => ({ revision: 0, objects: ["DesktopScene"] }) },
  })
  const host = async (headless: string) => JSON.parse(String((await p.tool("blender_hosts", { headless })).content))
  try {
    const first = await host("auto")
    assert.equal(first.mode, "headless")
    await p.rpc("advertise", announcement(gui.endpoint, gui.scriptHandle))
    assert.doesNotMatch(String((await p.tool("blender_context")).content), /DesktopScene/)
    assert.equal((await host("auto")).worker.pid, first.worker.pid)
    assert.equal((await host("interactive")).mode, "interactive")
    assert.equal((await host("auto")).mode, "interactive")
    assert.match(String((await p.tool("blender_context")).content), /DesktopScene/)
    const back = await host("background")
    assert.equal(back.mode, "headless")
    assert.equal(back.worker.pid, first.worker.pid)
    assert.equal((await host("interactive")).mode, "interactive")
  } finally {
    await p.cleanup()
    await gui.close()
  }
})
it("serves remote JPEG views, handles touch commands and expires stale stream IDs", {
  skip: !blender,
  timeout: 90000,
}, async () => {
  const p = await loadPlugin({ options: { blenderExecutable: blender } })
  try {
    await p.tool("blender_hosts", { headless: "start_factory" })
    const { streamID, combined } = (await p.rpc("viewportState", { sessionID, live: true })) as {
      streamID: string
      combined: boolean
    }
    assert.ok(streamID)
    assert.ok(combined)
    const request = { sessionID, streamID }
    async function draw(...commands: object[]) {
      let result = (await p.rpc("viewportInput", { ...request, commands })) as {
        status: string
        clock: { frame: number; quality: number }
        playing: boolean
      }
      while (result.status === "preparing")
        result = (await p.rpc("viewportInput", { ...request, commands: [], resume: true })) as typeof result
      assert.equal(result.status, "ready")
      const image = (await p.rpc("viewportFrame", request)) as {
        width: number
        height: number
        mime: string
        data_base64: string
      }
      assert.equal(image.mime, "image/jpeg")
      assert.deepEqual([image.width, image.height], [result.clock.quality, result.clock.quality * 0.65])
      const bytes = Buffer.from(image.data_base64, "base64")
      assert.equal(bytes.readUInt16BE(0), 0xffd8)
      assert.equal(bytes.readUInt16BE(bytes.length - 2), 0xffd9)
      return { ...result, bytes }
    }
    const first = await draw()
    assert.equal(first.clock.quality, 640)
    assert.deepEqual(await p.prompt("ses_one"), [])
    const [context] = await p.prompt()
    assert.match(context?.uri ?? "", /^data:image\/jpeg;base64,\/9j/)
    assert.match(context?.description ?? "", /Cube/)
    assert.deepEqual(await p.prompt(), [])
    const moved = (await p.rpc("viewportFrame", {
      ...request,
      commands: [
        { kind: "orbit", dx: 35, dy: 15 },
        { kind: "pan", x: 0.1, y: 0 },
        { kind: "zoom", factor: 1.2 },
      ],
    })) as { data_base64: string }
    const movedBytes = Buffer.from(moved.data_base64, "base64")
    assert.equal(movedBytes.readUInt16BE(0), 0xffd8)
    assert.ok(!first.bytes.equals(movedBytes))
    assert.notEqual((await p.prompt())[0]?.uri, context?.uri)
    const focused = await draw({ kind: "pick", x: 0.5, y: 0.5 }, { kind: "focus" }, { kind: "grid" })
    assert.ok(!focused.bytes.equals(movedBytes))
    const last = await draw(
      { kind: "seek", x: 1 },
      { kind: "quality", quality: 960 },
      { kind: "shading", mode: "WIREFRAME" },
    )
    assert.equal(last.clock.frame, 250)
    assert.equal(last.clock.quality, 960)
    assert.ok((await draw({ kind: "reverse" })).playing)
    const playing = await draw()
    assert.ok(playing.clock.frame < 250)
    const paused = (await p.rpc("viewportInput", { ...request, commands: [{ kind: "pause" }], freeze: true })) as {
      playing: boolean
      clock: { frame: number }
      frozen: boolean
    }
    assert.equal(paused.playing, false)
    assert.equal(paused.frozen, true)
    assert.equal(paused.clock.frame, playing.clock.frame)
    const cached = (await p.rpc("viewportFrame", request)) as { data_base64: string }
    assert.ok(playing.bytes.equals(Buffer.from(cached.data_base64, "base64")))
    await p.rpc("viewportState", { ...request, live: false })
    assert.deepEqual(await p.prompt(), [])
    assert.deepEqual(await p.rpc("viewportFrame", request), { status: "unavailable" })
    assert.deepEqual(await p.rpc("viewportInput", { ...request, commands: [] }), { status: "unavailable" })
  } finally {
    await p.cleanup()
  }
})
it("streams a draft and a resolved frame, restores checkpoints and hands off a version between sessions", {
  skip: !blender,
  timeout: 140000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-team-"))
  const p = await loadPlugin({ location: { directory }, options: { blenderExecutable: blender } })
  const host = async (headless: string, args: Record<string, unknown> = {}, session = sessionID) =>
    JSON.parse(String((await p.tool("blender_hosts", { headless, ...args }, session)).content))
  try {
    const first = await host("start_factory", { name: "set" })
    await p.tool("blender_execute_code", {
      code: "import bpy\ns=bpy.context.scene\ns.frame_start=11\ns.frame_end=96\ns.frame_set(11)\nbpy.ops.mesh.primitive_cube_add(location=(5,5,0))",
    })
    const { direct_stream } = (await p.rpc("viewportState", { sessionID, live: true })) as {
      direct_stream: { port: number; token: string }
    }
    const socket = connect(direct_stream.port, "127.0.0.1")
    socket.setTimeout(15000, () => socket.destroy(new Error("stream timeout")))
    socket.write(`${JSON.stringify({ token: direct_stream.token })}\n`)
    let bytes = Buffer.alloc(0)
    let frames = 0
    let reversing = false
    let paused = false
    let seeking = false
    let clockSeen = false
    playback: for await (const chunk of socket) {
      bytes = Buffer.concat([bytes, chunk])
      while (bytes.length >= 5 && bytes.length >= 5 + bytes.readUInt32LE(1)) {
        const size = 5 + bytes.readUInt32LE(1)
        if (bytes[0] === 2) {
          const clock = JSON.parse(bytes.toString("utf8", 5, size))
          assert.deepEqual([clock.first, clock.last, clock.fps], [11, 96, 24])
          clockSeen = true
          bytes = bytes.subarray(size)
          continue
        }
        assert.equal(bytes[0], 1)
        const width = frames < 2 ? 960 : frames < 4 ? 1280 : 640
        const height = width * 0.65
        assert.deepEqual([bytes.readUInt32LE(13), bytes.readUInt32LE(17)], [width, height])
        assert.equal(size, 30 + width * height * 4)
        if (frames < 6) {
          assert.equal(bytes[29], frames % 2)
          frames++
          if (frames === 2) socket.write('{"kind":"quality","quality":1280}\n')
          if (frames === 4) socket.write('{"kind":"quality","quality":640}\n{"kind":"end"}\n')
          if (frames === 6) {
            assert.equal((await host("status")).worker.frame, 96)
            socket.write('{"kind":"reverse"}\n')
          }
        } else if (!reversing && ++frames >= 12) {
          const w = (await host("status")).worker
          assert.ok(w.reverse && w.playing)
          reversing = true
          socket.write('{"kind":"pause"}\n')
        } else if (reversing && bytes[29]) {
          const w = (await host("status")).worker
          assert.equal(w.playing, false)
          if (paused) {
            if (seeking) {
              assert.equal(w.frame, 54)
              assert.equal(w.cameraView, true)
              assert.equal(w.selectedCount, 2)
              const applied = (await p.rpc("panelAction", { sessionID, panelID, action: "apply_camera" })) as {
                worker: { dirty: boolean }
                checkpoints: unknown[]
              }
              assert.ok(applied.worker?.dirty && applied.checkpoints.length, JSON.stringify(applied))
              frames++
              break playback
            }
            assert.equal(w.frame, 11)
            seeking = true
            socket.write(
              '{"kind":"seek","x":0.51}\n{"kind":"camera"}\n{"kind":"pick","extend":true,"x":0.5,"y":0.5}\n{"kind":"pan","x":0.1,"y":0.1}\n',
            )
          } else {
            assert.ok(w.frame < 96 && w.frame > 11)
            paused = true
            socket.write('{"kind":"rewind"}\n')
          }
        }
        bytes = bytes.subarray(size)
      }
    }
    assert.ok(paused && frames === 13)
    assert.ok(clockSeen)
    await p.rpc("viewportState", { sessionID, live: false })
    await p.rpc("panelAction", { sessionID, panelID, action: "prefer_user" })
    const second = await host("start", { name: "lights" })
    assert.equal(second.workers.length, 2)
    assert.deepEqual(
      second.workers.map((w: { profile: string }) => w.profile),
      ["factory", "user"],
    )
    await p.rpc("panelAction", { sessionID, panelID, action: "prefer_factory" })
    assert.equal((await host("status")).useUserSettings, false)
    assert.equal((await host("select", { name: "set" })).worker.pid, first.worker.pid)
    await host("snapshot")
    await p.tool("blender_execute_code", { code: "import bpy\nbpy.data.objects['Cube'].name='Edited'" })
    await host("restore")
    assert.doesNotMatch(String((await p.tool("blender_context")).content), /Edited/)
    const failed = await p.tool("blender_execute_code", {
      code: "import bpy\nbpy.data.objects['Cube'].name='Broken'\nraise ValueError('rollback')",
    })
    assert.match(String(failed.content), /"restored":true/)
    assert.doesNotMatch(String((await p.tool("blender_context")).content), /Broken/)
    await host("plan", { name: "trees" })
    await host("plan", { name: "layout", depends: ["trees"] })
    await host("claim", { name: "trees" })
    await assert.rejects(host("claim", { name: "trees" }, "ses_one"), /another conversation/)
    await assert.rejects(host("claim", { name: "layout" }, "ses_one"), /Dependencies/)
    const board = await host("publish", { name: "trees", recipe: "maple-v1" })
    assert.ok(statSync(board.tasks[0].versions[0].file).size > 0)
    const cached = await host("lookup", { name: "trees", recipe: "maple-v1" })
    assert.equal(cached.file, board.tasks[0].versions[0].file)
    assert.equal((await host("lookup", { name: "trees", recipe: "maple-v2" })).hit, false)
    const waiting = host("wait", { cursor: board.cursor, wait_s: 3 })
    await host("assign", { name: "layout", assignee: "ses_one" })
    assert.notEqual((await waiting).cursor, board.cursor)
    await assert.rejects(host("claim", { name: "layout" }), /assigned/)
    await host("claim", { name: "layout" }, "ses_one")
    assert.equal((await host("board")).tasks[1].owner, "ses_one")
    await host("plan", { name: "lights", review: true, depends: ["trees"] })
    await host("claim", { name: "lights" })
    await host("submit", { name: "lights", recipe: "lights-v1" })
    await assert.rejects(host("approve", { name: "lights" }), /different conversation/)
    await host("comment", { name: "lights", note: "checked" }, "ses_one")
    const reviewed = await host("approve", { name: "lights" }, "ses_one")
    assert.equal(reviewed.tasks[2].status, "done")
    assert.equal((await host("lookup", { name: "lights", recipe: "lights-v1" })).hit, true)
    await p.tool("blender_execute_code", { code: "import bpy\nbpy.data.objects['Cube'].location.x=1" })
    await host("claim", { name: "trees" })
    await host("publish", { name: "trees" })
    assert.equal((await host("lookup", { name: "lights", recipe: "lights-v1" })).hit, false)
    assert.equal((await host("board")).tasks[2].status, "stale")
  } finally {
    await p.cleanup()
    rmSync(directory, { recursive: true, force: true })
  }
})
it("edits, previews, saves, switches and reopens a private official Blender", {
  skip: !blender,
  timeout: 150000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-session-"))
  const p = await loadPlugin({ location: { directory }, options: { blenderExecutable: blender } })
  const panel = async (action: string) => {
    const result = (await p.rpc("panelAction", { sessionID, panelID, action })) as {
      error?: string
      useUserSettings: boolean
      worker?: { file: string; pid: number; profile: string; addons: string[]; dirty: boolean }
      preview?: number
      rendering?: boolean
      previewError?: string
      snapshot?: string
    }
    assert.ok(!result.error, result.error)
    return result
  }
  try {
    assert.equal((await panel("status")).useUserSettings, true)
    assert.equal((await panel("prefer_factory")).useUserSettings, false)
    const started = await panel("start")
    assert.ok(started.worker?.pid)
    assert.equal(started.worker.profile, "factory")
    const camera = async (args: Record<string, unknown>) =>
      JSON.parse(
        String(
          (await p.tool("blender_hosts", { headless: "camera", objects: ["Cube"], exact: true, ...args })).content,
        ),
      )
    const proposed = await camera({ fit: true, fill: 0.75 })
    assert.equal(proposed.applied, false)
    assert.equal(proposed.objects[0].occluded_fraction, 0)
    const applied = await camera({ apply: true, fill: 0.75 })
    assert.equal(applied.applied, true)
    const actual = await camera({})
    const [x0, y0, x1, y1] = actual.objects[0].pixels
    assert.ok(Math.abs(Math.max((x1 - x0) / 1920, (y1 - y0) / 1080) - 0.75) < 0.001)
    await p.tool("blender_execute_code", {
      code: `import bpy
camera=bpy.context.scene.camera
bpy.ops.mesh.primitive_cube_add(size=1.5,location=camera.location*.5)
bpy.context.object.name='Obstacle'`,
    })
    const hidden = await camera({})
    assert.equal(hidden.objects[0].occluded_fraction, 1)
    assert.equal(hidden.objects[0].occluders.Obstacle, hidden.objects[0].samples)
    await p.tool("blender_execute_code", {
      code: "import bpy\nbpy.data.objects.remove(bpy.data.objects['Obstacle'],do_unlink=True)",
    })
    assert.equal(p.registry.counts().offers, 0)
    await p.tool("blender_context", {}, "ses_one")
    const other = JSON.parse(String((await p.tool("blender_hosts", { headless: "auto" }, "ses_one")).content))
    assert.notEqual(other.worker.pid, started.worker.pid)
    await p.tool("blender_hosts", { headless: "stop" }, "ses_one")
    await p.tool("blender_execute_code", {
      code: "import bpy\nbpy.data.objects['Cube'].name='PrivateBox'\nbpy.context.scene.render.engine='CYCLES'\nbpy.context.scene.cycles.samples=1",
    })
    await assert.rejects(p.tool("blender_hosts", { headless: "stop" }), /Save first/)
    assert.match(String((await p.tool("blender_context")).content), /PrivateBox/)
    await panel("preview")
    let result = await panel("status")
    for (let i = 0; result.rendering && i < 120; i++) {
      await delay(500)
      result = await panel("status")
    }
    assert.ok(result.preview, result.previewError)
    const image = (await p.rpc("viewportFrame", { sessionID })) as { data_base64: string }
    assert.match(image.data_base64, /^iVBOR/)
    assert.deepEqual(await p.rpc("viewportFrame", { sessionID: "ses_one" }), { status: "unavailable" })
    const orbit = { yaw: 0.6, pitch: 0.2, zoom: 1.4 }
    await p.rpc("panelAction", { sessionID, panelID, action: "viewport", payload: orbit })
    for (let i = 0; i < 120; i++) {
      result = await panel("status")
      if (!result.rendering) break
      await delay(250)
    }
    assert.ok(!result.previewError, result.previewError)
    const view = (await p.rpc("viewportFrame", { sessionID })) as typeof image & { width: number; height: number }
    assert.deepEqual([view.width, view.height], [640, 400])
    assert.notEqual(view.data_base64, image.data_base64)
    assert.match(String((await p.tool("blender_context")).content), /PrivateBox/)
    const saved = await panel("save")
    const file = saved.worker?.file
    assert.ok(file && statSync(file).size > 0)
    await p.tool("blender_execute_code", { code: "import bpy\nbpy.context.scene['saved_twice'] = True" })
    const updated = await panel("save")
    assert.equal(updated.worker?.file, file)
    assert.equal(updated.worker?.dirty, false)
    const copy = await panel("snapshot")
    assert.ok(copy.snapshot && copy.snapshot !== file && statSync(copy.snapshot).size > 0)
    const base = join(directory, "Toboggan")
    await p.tool("blender_save", { path: `${base}.blend` })
    const first = await panel("incremental")
    assert.equal(first.worker?.file, `${base}_001.blend`)
    assert.equal(first.worker?.pid, started.worker.pid)
    assert.equal((await panel("incremental")).worker?.file, `${base}_002.blend`)
    writeFileSync(`${base}_003.blend`, "occupied")
    const next = await panel("incremental")
    assert.equal(next.worker?.file, `${base}_004.blend`)
    assert.equal(readFileSync(`${base}_003.blend`, "utf8"), "occupied")
    assert.equal((await panel("save")).worker?.file, `${base}_004.blend`)
    await panel("interactive")
    await assert.rejects(p.tool("blender_context"), /target changed/)
    assert.equal((await panel("resume")).worker?.pid, started.worker.pid)
    await panel("stop")
    assert.equal((await panel("prefer_user")).useUserSettings, true)
    await p.tool("blender_hosts", { headless: "start", file })
    const reopened = await panel("status")
    assert.equal(reopened.worker?.profile, "user")
    const check = await p.tool("blender_execute_code", {
      read_only: true,
      code: "import bpy\nresult = bpy.context.scene.get('saved_twice')",
    })
    assert.equal(JSON.parse(String(check.content)).result, true)
    assert.ok(reopened.worker.addons.includes("cycles"))
    const cameraView = await panel("preview")
    for (let i = 0; i < 120 && cameraView.rendering; i++) {
      await delay(250)
      if (!(await panel("status")).rendering) break
    }
    const ready = await panel("status")
    assert.ok(ready.preview, ready.previewError)
    assert.equal(ready.worker?.dirty, false)
    assert.ok(!reopened.worker.addons.some((name) => name.endsWith("opencode_link")))
    assert.equal(p.registry.counts().offers, 0)
    assert.match(String((await p.tool("blender_context")).content), /PrivateBox/)
    const output = join(directory, "frame.png")
    const device = process.env.BLENDER_TEST_DEVICE ?? "CPU"
    const render = JSON.parse(
      String(
        (
          await p.tool("blender_render", {
            output,
            device,
            resolution: [160, 90],
            samples: 1,
            engine: "cycles",
            unsaved: "copy",
          })
        ).content,
      ),
    )
    const done = JSON.parse(String((await p.tool("blender_render", { task: render.task, wait_s: 60 })).content))
    assert.equal(done.state, "done", JSON.stringify(done))
    assert.equal(done.settings.device, device)
    assert.ok(statSync(output).size > 0)
    await panel("render_scene")
    await p.tool("blender_execute_code", {
      code: `import bpy
s=bpy.context.scene
s.render.engine='CYCLES'
s.render.resolution_x=144
s.render.resolution_y=96
s.render.resolution_percentage=100
s.cycles.device='CPU'
s.cycles.samples=2
s.cycles.use_denoising=False
s.render.use_persistent_data=False`,
    })
    const job = JSON.parse(
      String(
        (
          await p.tool("blender_render", {
            output: join(directory, "scene_####.png"),
            frame_start: 1,
            frame_end: 2,
            engine: "workbench",
            resolution: [64, 64],
            samples: 7,
            device: "HIP",
          })
        ).content,
      ),
    )
    const sceneRender = JSON.parse(String((await p.tool("blender_render", { task: job.task, wait_s: 60 })).content))
    assert.equal(sceneRender.state, "done", JSON.stringify(sceneRender))
    assert.ok(sceneRender.working_copy)
    assert.equal(sceneRender.settings.mode, "scene")
    assert.equal(sceneRender.settings.engine, "CYCLES")
    assert.equal(sceneRender.settings.device, "CPU")
    assert.deepEqual(sceneRender.settings.size, [144, 96])
    assert.equal(sceneRender.settings.samples, 2)
    assert.equal(sceneRender.settings.denoiser, null)
    assert.equal(sceneRender.settings.persistent_data, false)
    assert.equal((await panel("status")).worker?.dirty, true)
    await panel("save")
    await panel("stop")
  } finally {
    await p.cleanup()
    rmSync(directory, { recursive: true, force: true })
  }
})
