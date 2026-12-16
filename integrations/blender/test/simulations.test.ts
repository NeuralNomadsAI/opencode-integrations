import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, renameSync } from "node:fs"
import { join, resolve } from "node:path"
import { it } from "node:test"
import { loadPlugin } from "./helpers/plugin.ts"

const blender = process.env.NEURALNOMADS_BLENDER_EXECUTABLE
const setups = {
  particles: `bpy.ops.object.particle_system_add()
p=o.particle_systems[0].settings
p.count=20
p.frame_start=1
p.frame_end=2
p.lifetime=20`,
  soft_body: `o.modifiers.new("Soft","SOFT_BODY").settings.use_goal=False`,
  cloth: `o.modifiers.new("Cloth","CLOTH")`,
  fluid: `m=o.modifiers.new("Domain","FLUID")
m.fluid_type="DOMAIN"
bpy.context.view_layer.update()
d=m.domain_settings
d.domain_type="GAS"
d.resolution_max=16
d.cache_directory=cache
d.cache_type="ALL"
d.cache_frame_start=1
d.cache_frame_end=3
bpy.ops.mesh.primitive_cube_add(size=.5)
flow=bpy.context.object.modifiers.new("Flow","FLUID")
flow.fluid_type="FLOW"
bpy.context.view_layer.update()
flow.flow_settings.flow_type="SMOKE"
bpy.context.view_layer.objects.active=o`,
  nodes: `g=bpy.data.node_groups.new("Simulation","GeometryNodeTree")
for direction in ("INPUT","OUTPUT"):
 g.interface.new_socket(name="Geometry",in_out=direction,socket_type="NodeSocketGeometry")
src=g.nodes.new("NodeGroupInput")
dst=g.nodes.new("NodeGroupOutput")
enter=g.nodes.new("GeometryNodeSimulationInput")
leave=g.nodes.new("GeometryNodeSimulationOutput")
enter.pair_with_output(leave)
move=g.nodes.new("GeometryNodeTransform")
move.inputs["Translation"].default_value=(0,0,.1)
for a,b in [(src,enter),(enter,move),(move,leave),(leave,dst)]:
 g.links.new(a.outputs["Geometry"],b.inputs["Geometry"])
m=o.modifiers.new("Nodes","NODES")
m.node_group=g
m.bake_target="DISK"
m.bake_directory=cache
bpy.context.view_layer.update()`,
}
for (const [system, setup] of Object.entries(setups)) {
  it(`bakes, checks range and frees ${system} on official Blender`, { skip: !blender, timeout: 120000 }, async () => {
    const root = resolve("renders", "simulations")
    mkdirSync(root, { recursive: true })
    const directory = mkdtempSync(join(root, `${system}-`))
    const cache = join(directory, "cache")
    const p = await loadPlugin({ location: { directory }, options: { blenderExecutable: blender } })
    const call = async (name: string, args: Record<string, unknown>) => {
      const out = JSON.parse(String((await p.tool(`blender_${name}`, args)).content))
      assert.notEqual(out.status, "failed", JSON.stringify(out).slice(-1000))
      return out
    }
    const physics = async (action: string, end = 3) => {
      const rows = await call("hosts", {
        headless: "physics",
        params: { action, object: "Cube", system, start: 1, end },
      })
      assert.equal(rows.length, 1, JSON.stringify(rows))
      return rows[0]
    }
    try {
      await call("hosts", { headless: "start_factory" })
      await call("execute_code", {
        code: `import bpy
s=bpy.context.scene
s.frame_start=1
s.frame_end=3
o=s.objects["Cube"]
cache=${JSON.stringify(cache)}
${setup}
s.frame_set(1)`,
      })
      await call("save", { path: join(directory, "source.blend") })
      assert.equal((await physics("validate")).verified, false)
      const bake = await physics("bake")
      assert.equal(bake.verified, true, JSON.stringify(bake))
      assert.equal((await physics("validate")).verified, true)
      assert.ok((await physics("validate", 4)).problems.includes("range_incomplete"))
      // Check the evaluated result as well as Blender's bake flags.
      const evaluated = await call("execute_code", {
        read_only: true,
        code: `import bpy
s=bpy.context.scene
original=s.frame_current
result=[]
try:
 for frame in (1,3):
  s.frame_set(frame)
  o=s.objects["Cube"].evaluated_get(bpy.context.evaluated_depsgraph_get())
  if ${JSON.stringify(system)}=="particles":
   result.append(sum(p.alive_state=="ALIVE" for p in o.particle_systems[0].particles))
  elif ${JSON.stringify(system)}=="fluid":
   result.append(max(o.modifiers["Domain"].domain_settings.density_grid,default=0))
  else:
   result.append(sum(v.co.z for v in o.data.vertices)/len(o.data.vertices))
finally:
 s.frame_set(original)`,
      })
      const [first, last] = evaluated.result
      if (system === "fluid") assert.ok(last > 0, JSON.stringify(evaluated.result))
      else if (system === "nodes") assert.ok(Math.abs(last - first - 0.2) < 1e-5, JSON.stringify(evaluated.result))
      else if (system === "particles") assert.ok(last > first, JSON.stringify(evaluated.result))
      else assert.ok(last < first, JSON.stringify(evaluated.result))
      if (system === "nodes") {
        const blob = join(cache, String(bake.details.bakes[0].id), "blobs", "00002_00000.blob")
        renameSync(blob, `${blob}.hidden`)
        try {
          assert.equal((await physics("validate")).verified, false)
        } finally {
          renameSync(`${blob}.hidden`, blob)
        }
      }
      assert.equal((await physics("free")).verified, true)
      assert.equal((await physics("validate")).verified, false)
    } finally {
      await p.cleanup()
    }
  })
}
