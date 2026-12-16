// The fixed programs of blender_inspect, blender_verify, blender_render and blender_save (programs/*.py in
// the package). They run through the host's code execution, read only, with their parameters as JSON data:
// the plugin's own code, never code from the model, so they ask no permission (spec SEC-3).

import { readFileSync } from "node:fs"
import { join } from "node:path"

import { programsDir } from "./paths.ts"

const read = (file: string) => readFileSync(join(programsDir, file), "utf8")
const child = read("child.py")
const guard = read("write_guard.py")
const verifySaved = `${child}\n${read("verify_saved.py")}`
const PROGRAMS = {
  generate: read("generate.py"),
  quality: verifySaved,
  spatial: read("spatial.py"),
  motion: read("motion.py"),
  passes: `DIAGNOSTIC = True\n${verifySaved}`,
  health: read("health.py"),
  bmesh: read("bmesh_edit.py"),
  align: read("align.py"),
  overlaps: read("overlaps.py"),
  solve: read("solve.py"),
  diff: `${child}\n${read("diff.py")}`,
  studio: `${guard}\n${read("studio.py")}`,
  validate: read("validate.py"),
  camera: read("camera.py"),
  mesh: read("mesh.py"),
  inspect: read("inspect.py"),
  verify: read("verify.py"),
  render: `POOL = ${JSON.stringify(read("render_pool.py"))}\n${guard}\n${child}\n${read("render.py")}`,
  save: `${guard}\n${read("save.py")}`,
  verify_saved: verifySaved,
}
// The background Blender's script: render.py's job, and for verify_saved the verify program itself.
const JOBS: Partial<Record<keyof typeof PROGRAMS, string>> = {
  quality: `${PROGRAMS.verify}\n_quality = result\n${PROGRAMS.health}\n_quality["health"]=result\nresult=_quality\n`,
  passes: read("passes.py"),
  motion: PROGRAMS.overlaps,
  align: PROGRAMS.solve,
  diff: read("inventory.py"),
  render: `${guard.replaceAll("%", "%%")}\n${read("render_job.py")}`,
  verify_saved: PROGRAMS.verify,
}
const audit = read("audit.py")
export function auditedCode(code: string, options: unknown = {}) {
  return `_oc_audit = {}\nexec(${JSON.stringify(audit)}, _oc_audit)\n_oc_report = _oc_audit['run'](${JSON.stringify(code)}, globals(), globals().get('__file__','<opencode execute_code>'), __import__('json').loads(${JSON.stringify(JSON.stringify(options))}))\nresult = {'_oc_audit': _oc_report, 'value': globals().get('result')}`
}

export type ProgramName = keyof typeof PROGRAMS

export function programCode(name: ProgramName, params: unknown) {
  const job = JOBS[name] === undefined ? "" : `JOB = ${JSON.stringify(JOBS[name])}\n`
  const setup = `import json\nPARAMS = json.loads(${JSON.stringify(JSON.stringify(params))})\n${job}`
  if (name === "render" && (params as { private_worker?: boolean }).private_worker)
    return `${setup}${PROGRAMS.health}\n_preflight = result\n${PROGRAMS.render}\nresult["preflight"] = _preflight`
  return setup + PROGRAMS[name]
}
