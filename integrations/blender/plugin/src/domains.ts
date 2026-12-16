// Small, searchable signatures. Detailed arguments are returned on demand,
// without attaching to Blender or adding a second execution/permission path.
const optimize =
  "reference, camera:true, solve_lens, exposure, tune:[lights,colors,shadows,materials,dof,composition], lights:[object names], materials:[names], size:128–768, iterations:1–8, samples:1–64, max_renders:1–64, max_pixel_samples, budget_s:0.1–1800, target_mae; apply:true keeps only improvements"
const motion =
  "objects:[names], start,end,step, ground_z, ground_tolerance, feet:[{object,bone?}], max_slip,max_speed,max_turn,max_acceleration (per second), camera, collisions, against:[names], samples, ignore_same_hierarchy, budget_s"
const passes =
  "passes:[depth,normal,object,material,ao,motion,silhouette,wire], frame, layer, size:64–512, samples:1–16, saved:true or saved:absolute .blend (default: temporary scene copy)"
const domains: Record<string, Record<string, string>> = {
  blender_scene: {
    health: "scene? (default active); preflight and correction suggestions",
    dependencies: "scene?; external files, missing paths",
    diff: "before:absolute .blend, after?:absolute .blend (default current)",
    assets: "action:libraries/list/catalog/link/append/override, path, kind, names, catalog",
  },
  blender_geometry: {
    generate:
      "source:mesh name, kind:grid/radial/scatter, count, columns, spacing, radius, origin, seed, collection; layout:stored layout name; preview unless apply:true",
    spatial:
      "objects:[names], target:mesh, action:measure/place/align/center/clearance/distribute/follow, axis:X/Y/Z, edge:min/center/max, gap, forward:[x,y,z], path:[[frame,x,y],...], step. distribute uses input order without target. apply:true to commit",
    overlaps: "objects:[names], against, include_children, ignore_same_hierarchy, clearance, ground_z, samples",
    bmesh:
      "object, single_user, steps:[{op:merge/normals/bevel/triangulate/inset/subdivide/extrude, indices, distance, segments, vector}]. Writes immediately",
  },
  blender_material: { optimize, passes },
  blender_animation: {
    motion,
    physics:
      "action:status/validate/bake/free/keyframes, system:all/point/rigid/cloth/soft_body/particles/fluid/nodes, object, start,end",
  },
  blender_camera: {
    camera: "objects:[mesh names], exact, grid, fit, fill, start,end,step, apply",
    align: "reference,render,size,solve_lens,max_error,apply",
    solve: "points:[[X,Y,Z,pixelX,pixelY],...],width,height,solve_lens,max_error,apply",
    optimize,
  },
  blender_validate: { health: "scene?; preflight", motion, passes, dependencies: "scene?; external files" },
  blender_production: {
    style: "value:project art direction JSON. Omit to read, replace:digest to update. Use style:true in execute_code.",
    helper:
      "name, value:Python text. Omit value to read, omit name to list, replace:digest to update. Use helpers:[names] in execute_code.",
    layout: "name, value:generate parameters. Omit value to read, omit name to list, replace:digest to update.",
    index: "root (default project), refresh:true to rescan, query, kind, limit",
    budget:
      "seconds, memory_mb (MiB), renders, frames, pixel_samples. Omit to read; reset:true to remove. Panel-managed limits are read-only.",
    quality:
      "saved:true or absolute .blend, criteria, visible, frames, artifacts:[project-relative path or {path,sha256}], strict:true rejects warnings",
    jobs: "action:list/status/wait/cancel, id, wait_s",
    export: "path:new absolute output, selected, options",
    board: "No parameters. Returns tasks and cursor.",
    plan: "name, note, depends, review, assignee",
    claim: "name",
    release: "name",
    lookup: "name, recipe, sources, include_scene",
    publish: "name, recipe, sources, artifacts, include_scene",
    submit: "name, recipe, sources, artifacts, include_scene",
    approve: "name",
    reject: "name",
    wait: "cursor, wait_s",
    comment: "name, note",
    assign: "name, assignee",
  },
}

export const isDomainTool = (name: string) => Object.hasOwn(domains, name)

// Keep production facilities discoverable without loading modelling shortcuts.
export function productionRequest(input: Record<string, unknown>) {
  const { action = "help", ...params } = input
  const catalog = {
    ...domains.blender_production,
    ...domains.blender_validate,
    optimize,
    diff: domains.blender_scene?.diff,
  }
  if (action === "help") return { help: catalog }
  if (typeof action !== "string" || !Object.hasOwn(catalog, action))
    throw new Error("Unknown production action. Use help.")
  const tool =
    action === "optimize"
      ? "blender_material"
      : action === "diff"
        ? "blender_scene"
        : Object.hasOwn(domains.blender_validate ?? {}, action)
          ? "blender_validate"
          : "blender_production"
  return domainRequest(tool, { action, params: params.params ?? params })
}

export const isProjectAction = (action: string) =>
  ["style", "helper", "layout", "index", "budget", "quality"].includes(action)

export function domainRequest(tool: string, input: Record<string, unknown>) {
  if (!Object.hasOwn(domains, tool)) return
  const catalog = domains[tool]
  if (!catalog) return
  const action = String(input.action ?? "help")
  if (action === "help") return { help: catalog }
  if (!Object.hasOwn(catalog, action)) throw new Error(`Unknown ${tool} action. Use help.`)
  const p = (input.params ?? {}) as Record<string, unknown>
  if (isProjectAction(action)) return { args: { headless: action, params: p } }
  if (tool === "blender_production" && !["export", "jobs"].includes(action)) {
    const { name, note, assignee, review, depends, recipe, sources, artifacts, include_scene, cursor, wait_s } = p
    return {
      args: {
        name,
        note,
        assignee,
        review,
        depends,
        recipe,
        sources,
        artifacts,
        include_scene,
        cursor,
        wait_s,
        headless: action,
      },
    }
  }
  const { objects, apply, fit, fill, grid, exact, background, wait_s, ...params } = p
  return { args: { headless: action, objects, apply, fit, fill, grid, exact, background, wait_s, params } }
}
