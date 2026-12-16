# OpenCode for Blender

`@neuralnomads/opencode-blender` lets OpenCode read and change the scene open in Blender 5.3 or later. It is a `native` integration: the **OpenCode Link** add-on runs an authenticated host inside Blender, and the plugin sends it typed, revision-checked batches, fixed inspection and render programs, and (asking each time) Python code. No Blender documentation is bundled: the plugin asks the running Blender what it exposes and links the official documentation of its version.

> **Development preview (0.6.0, `spec: 0`, RPC contract 1).** These instructions describe the local source tree. The headless changes are not a published release.

[Guide en français](GUIDE.fr.md) · [CodeNomad](#in-codenomad) · [Agent workflow](#agent-workflow) · [Tools by domain](#tools-by-domain) · [Troubleshooting](#troubleshooting) · [Changes](CHANGELOG.md)

## Installation

### Local development build

From the repository root with Node.js 22.18+ and npm:

```sh
npm ci
npm run build -w @neuralnomads/opencode-blender
```

In the global OpenCode configuration directory, create `plugins/blender-local.ts`
with one line, replacing the example URL with the absolute file URL of your build:

```ts
export { default } from "file:///path/to/opencode-integrations/integrations/blender/plugin/dist/index.js"
```

On Windows the URL starts with `file:///C:/` (or your drive). Keep the whole
plugin directory: `dist` reads its sibling assets at runtime. Use just one
registration. Save any active scene before restarting OpenCode to load the build.

### Package configuration (once available)

1. Add the plugin to the `plugins` list of your **global** OpenCode configuration (`~/.config/opencode/opencode.json`). Native integrations are installed in the global configuration only.

   ```jsonc
   {
      "plugins": ["@neuralnomads/opencode-blender@^0.6"]
   }
   ```

   With options (all optional, see [Options](#options)):

   ```jsonc
   {
      "plugins": [{ "package": "@neuralnomads/opencode-blender@^0.6", "options": { "hostInspectionDir": "/path/to/extensions/user_default" } }]
   }
   ```

### Desktop setup (both installation methods)

Upgrading from 0.5.x? Update the desktop OpenCode Link add-on to 0.6.0
alongside the plugin. Private workers load the matching version automatically.

**Desktop Blender requires OpenCode Link installed and enabled.** For background-only use with official Blender 5.3+, skip this section: the integration loads its verified bundled Link inside the private process. A desktop window without Link cannot expose unsaved changes.

1. Ask OpenCode to run `blender_install_host` (it asks for permission), or install `host/blender/opencode_link-<version>.zip` from the package with Blender's **Preferences ▸ Get Extensions ▸ Install from Disk**.
2. In Blender, enable **OpenCode Link** (Preferences ▸ Add-ons). While enabled, it offers the session to OpenCode at startup. Disabling it withdraws the offer.
3. Use `blender_hosts` to list windows. A single compatible unclaimed Blender attaches automatically on the first scene call. With several, use `attach` to select one (asks permission).

### In CodeNomad

The **Plugins** section lists OpenCode for Blender as an integration: its version, whether the add-on is installed and up to date, and whether the conversation is attached; its menu installs or updates the add-on after a confirmation and detaches the conversation. **Plugins ▸ Add** also accepts the package name.

In a conversation start a background instance and select **Live 3D**. Drag to
orbit, Shift-drag to pan, scroll to zoom, click to select and Shift-click to
extend selection. Drag the timeline below the image to seek. The live preview
quality changes stream resolution, not the output file. Pause playback before
saving. Use **Transfer to desktop Blender** to continue in a window.

### Agent workflow

1. Use `blender_hosts` with `{"headless":"auto"}` for a new task. Check the returned target and `blender_context` before editing. Keep that target for follow-ups.
2. Inspect the active API with `blender_inspect`. Prefer `blender_apply` for typed edits; use `blender_execute_code` for Python. Re-read the scene after rollback.
3. For an in-session visual check, call `blender_verify` with `{"render":true,"size":320}`. Internal renders temporarily pause navigation.
4. Save to a new absolute `.blend` path using `blender_save`. Check the actual file with `blender_verify`, for example `{"saved":true,"visible":{"object":"Cube","frames":[1,12]}}`. For a saved copy pass its path instead of `true`.
5. To deliver a file, call `blender_render` with `{"output":"final.png","frame":1}` or `{"output":"final.mp4","frame_start":1,"frame_end":48}`. Follow with `{"task":"<returned task>","wait_s":60}`. Repeat if still active; report success only on `done`. Relative outputs resolve beside the saved file.

### Troubleshooting

| Symptom                              | Check                                                                                                                                                     |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No desktop window listed             | Enable Link in that window. Use `interactive` to require it; `auto` may start a private scene instead.                                                    |
| Worker fails to start                | Check [the executable path](#options), then try `start_factory` to isolate user startup scripts and extensions.                                           |
| Live view appears frozen             | During an internal render, wait for the pause indicator to clear. After a disconnect, restart Live 3D. A compatibility view may have fewer shading modes. |
| Launch refused                       | Check `blender_hosts` with `headless:"resources"`, then the conversation budget. A full slot and an exhausted allowance are different conditions.         |
| Render failed or incomplete          | Inspect the task's `error` and `log`, check the output directory and disk space. Use a fresh destination before retrying.                                 |
| Original file differs after recovery | Recovery opens a separate copy. Inspect it, then use Save As before continuing.                                                                           |

### Private background Blender (5.3+)

For a new task call `blender_hosts` with `{"headless":"auto"}`. This keeps
the current target. Without a previous target it prefers
an available desktop Blender advertised by OpenCode Link and otherwise resumes
or starts a private worker. A first scene tool also starts a worker when there
is no offer or previous target. Listing hosts does not launch Blender.
`background` explicitly requests a private worker even with a desktop open;
`interactive` requires a desktop and never launches one. With ambiguous offers,
list hosts and attach the requested one. Keep the chosen target for follow-ups.

The CodeNomad panel can view another worker while the agent continues on
its selected scene. `View` and `Agent` appear together when they differ.
Panel saves and navigation address the view. The next prompt, when idle,
adopts the explicit panel choice. A prompt never takes an image from a
different worker. Render, import and background job results carry `origin`
with an opaque `instanceID` and a human-readable label captured at launch.
Use the task ID to follow isolated renders across scene switches. Import
tasks run inside their source Blender; select that instance to follow them.

If a target disappears or changes, explicitly select or attach the intended
instance and read `blender_context` again. Shared desktop authors must read
the current revision before editing. Update OpenCode Link in desktop Blender
to get the revision and disk checks. Plugin saves and isolated renders reserve
their destinations across processes, including overlapping frame sequences.
If the open file changed on disk, save under a new name. Manual writes,
arbitrary Python and third-party caches do not participate in this protocol.

The default catalog has eleven tools. Use `blender_inspect` and the installed
Blender Python API for modelling, materials, animation and framing.
For production services, call `blender_hosts` with `{"headless":"production"}`
to list actions. In examples using `blender_production` or `blender_validate`,
pass the example object as `params`:

```json
{ "headless": "production", "params": { "action": "quality", "params": { "saved": true } } }
```

Other domain tool names below refer to the optional `domainTools` catalog.

Use `blender_hosts` with `{"headless":"start"}` for your normal startup scene and
saved add-on preferences, or `{"headless":"start_factory"}` for factory defaults
if an extension prevents startup. Either accepts `"file": "/absolute/path/to/scene.blend"`.
The panel's **Next instance: my settings** checkbox starts checked. Toggle it at
any time, including while another instance is running. It affects subsequent
panel and agent launches in this conversation, not running workers.
The choice lasts until plugin reload; `start_factory` overrides it for one launch.
Save preferences in desktop Blender and restart the worker to pick up changes.
`status` lists startup modules under `worker.addons` and `worker.failedAddons`,
excluding the installed Link, which is replaced in memory by the private host.
UI operators can still require a window. With BlenderKit enabled, `blender_import`
uses the installed extension's own client. The worker starts it on demand, forwards
searches and processes asset download reports on Blender's main thread. Select
the same worker to query or cancel its import task. The extension must provide
`client_lib`, `client_tasks`, `download` and `timer`. The official executable runs with `--background --disable-autoexec`
and, for the factory profile, `--factory-startup`. It unpacks
the verified OpenCode Link payload into a temporary directory, not into your preferences.
The host runs on the main thread and is private to this conversation. No MCP server,
interactive Blender or separately installed add-on is needed for this mode.

Use the ordinary tools including `blender_context`, `blender_apply`, `blender_execute_code`
(same permission checks), `blender_verify`, `blender_save` and `blender_render`. UI-dependent
operators and desktop screenshots need an interactive Blender. For final renders the existing
render task runs in a separate Blender process. For example:

```json
{ "engine": "cycles", "device": "OPTIX", "output": "preview.png", "frame": 1, "samples": 16 }
```

The panel's **Automatic / Scene** render mode is stored per conversation and
applies to the next render, including desktop Blender. **Scene** keeps Blender's
engine, resolution, sample count, source, Cycles devices, denoising and cache settings
even when the tool supplies overrides. Unsaved edits use a working copy by default.
The output path, requested frame range and PNG or MP4 encoding still come from the tool.

In **Automatic** (default), save first or pass `"unsaved":"copy"`. Cycles defaults to `device:"AUTO"`.
Only the render process probes live Cycles devices and their driver compatibility.
It tries OptiX (except GTX), CUDA, HIP, oneAPI and Metal in order, then CPU.
Forcing a backend requires that backend. Other engines ignore AUTO.
`settings.requested_device`, `device`, `devices` and `fallback` describe the choice.
Cycles GPU jobs reuse scene data across animation frames and move enabled denoising
to GPU OpenImageDenoise when the active device supports it. Set `optimize_gpu:false`
to skip these GPU overrides. Memory management is reactive: on a reported allocation
or denoising failure the optimized job retries once from the first unfinished frame
without persistent data or GPU denoising. AUTO can then retry on CPU, or go straight
to CPU on a recognized device error. The process must still be running for retries.
These overrides affect only the separate render process.
GPU jobs from this integration sharing a local temp directory take turns in ticket
order. Waiting processes have loaded their scene but have not started rendering.
`blender_render` reports `queued` and later `settings.gpu_wait_s`; CPU Cycles
jobs do not take a GPU slot. Use separate output paths for concurrent jobs.

| `blender_hosts` headless action | Effect                                                                                                                                             |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`                        | Show the current target, background PID, document and latest render.                                                                               |
| `interactive` / `resume`        | Switch tools to the normal interactive attachment / back to the same worker.                                                                       |
| `open`                          | Open the saved file in a new GUI process. Switch to `interactive` and attach that Blender before editing there. The two copies do not synchronize. |
| `stop`                          | End the private instance. Save first; `discard: true` explicitly drops unsaved edits.                                                              |

Use `{"headless":"start","name":"lighting"}` to add a worker and
`{"headless":"select","name":"main"}` to switch back. Names are private to the
conversation. `status` lists workers and render jobs. `stop` affects only the
selected worker. Save before moving a conversation, reloading
the plugin or quitting OpenCode. On parent disconnect the worker attempts to write unsaved
changes to `opencode-blender-recovery-*/recovery.blend` in the system temporary directory.
Recovery is best effort, not a substitute for saving.

**Framing and visibility.** `blender_camera` with
`{"action":"camera","params":{"objects":["Cube"],"fit":true,"fill":0.8,"exact":true,"grid":12}}`
proposes a position preserving the current camera orientation and perspective lens
(or adjusting orthographic scale). Omit `fit` to measure the current view.
`params.apply:true` changes the camera. `fill` limits the larger projected dimension:
0.8 leaves at least 10% on each side. Default projection uses evaluated bounding
boxes; `exact` uses evaluated mesh vertices. Pixel bounds start at the top left.
`occluded_fraction` estimates occlusion among rays that hit the subject inside
the frame, not pixels lost to cropping. It assumes opaque viewport geometry;
transparent materials and render-only changes may differ. `grid:0` skips rays.

**Snapshots.** `{"headless":"snapshot"}` writes a new `.blend` copy. `restore`
uses the latest checkpoint or the `snapshot` ID from `status`, first saving a
reverse checkpoint. It launches a replacement on a fresh copy next to the snapshot
before stopping the original. Checkpoint IDs last for that worker; after closing it
you can still open the saved files with `start` and `file`.
Headless `blender_execute_code` writes a temporary checkpoint under
`.private/blender-snapshots/` before a non-read-only script. A reported Python
failure restores a fresh copy. A `timeout_s` deadline on a writable headless script
(default 120s) terminates only its worker and reloads a checkpoint in a new one.
Ambiguous transport errors keep the checkpoint for manual recovery.
`rollback_files` can protect up to 16 explicitly named existing regular files
inside the project. An isolated helper using Blender's bundled Python reserves
these outputs from backup through commit or restoration, even if the worker
is terminated. Competing plugin saves and renders must retry after release.
External writers, other files, subprocesses and add-on state are outside rollback.
If an output cannot be restored, scene recovery still runs. Inspect
`rollback.scene` and `rollback.outputs` separately; `outputs.backups` points
to the retained files in declaration order. Restored files keep their mode bits.
After restoring, re-read `blender_context` and choose a destination with `blender_save`.

**Iterations.** `{"headless":"snapshot","preview":true,"note":"First pass"}` saves
a copy, a camera PNG and a journal entry. `history` returns up to 50 entries for
this conversation in `.private/blender-history/`, including edit and checkpoint
timings, saves, render starts, and recoveries. Scripts are not logged.

**Desktop handoff.** `transfer` saves dirty or untitled scenes under a fresh
project name, opens desktop Blender, waits up to 45 seconds for the matching
OpenCode Link launch key and file name, attaches, then closes the worker.
The loaded disk version must match before launch, on desktop and before retiring
the worker. On mismatch the worker and its recovery point remain available. `open`
instead intentionally keeps both copies running.

**Extension adapters.** `extensions` lists enabled modules, adapter availability,
state and errors. `extension` with `module`, `operation` and optional `params`
calls a compatible adapter with execution permission. BlenderKit has a bundled
adapter (`ensure`, `status`; use `blender_import` for its assets). Other enabled
extensions can expose `opencode_headless()` returning an object implementing
`request(operation, params)` with a small JSON result, optional nonblocking
`tick()` returning seconds to next service, and `close()`. `start` and `stop`
manage its lifetime. Only started adapters are serviced on Blender's main thread.
Exceptions suspend the failing adapter. UI-dependent extensions still need a window.

**Draft or delivery?** Use `blender_verify` with `render:true` and no `saved`
for visual feedback on the current edits. During an internal render the panel
dims the live view and suspends navigation until Blender returns control.
Use `blender_render` for file outputs at any resolution: the render runs in a
separate process while the session stays interactive. `blender_verify` with
`saved:true` checks the saved file in isolation.

**Inspection and analysis.** `blender_verify` accepts a `reference` image path.
Reports compare linear RGB, alpha, luminance and the four highest-error cells
of a 4×4 grid after resizing the reference to the preview dimensions. Coordinates
start at the top left. `blender_render` with `analyze:true` examines each frame
before video encoding. `result.analysis` lists counts and a JSONL report path
for blank, clipped, repeated and abruptly changing frames. These are sample-based
indicators; a pause or deliberate cut may also be flagged.

**Large geometry.** `blender_import` with `source:"mesh_npz"` reads a local
numeric NumPy archive (`positions` N×3, flat `face_vertices`, flat `face_sizes`)
up to 512 MiB expanded. It validates ranges and topology and transfers contiguous
arrays through Blender's bulk RNA API, without serializing vertices into JSON.

**Project handoff.** Conversations using the same project directory can coordinate
without sharing an editing process. Send each line to `blender_production` separately:

```jsonl
{"action":"plan","params":{"name":"trees","note":"Prepare a collection of maples"}}
{"action":"plan","params":{"name":"park","depends":["trees"]}}
{"action":"claim","params":{"name":"trees"}}
{"action":"publish","params":{"name":"trees"}}
{"action":"board"}
{"action":"claim","params":{"name":"park"}}
```

Between `claim` and `publish`, build the asset in your own worker. `publish` writes
a new `.blend` version to `.private/blender-production/` and releases the claim.
`release` gives up your claim without publishing. `board` lists version paths,
owners and dependencies. Append a published collection into a separate working
file; do not edit the delivery in place. Publishing a new dependency marks older
downstream work stale. Reclaim after reviewing changed inputs. The board does not
start agents, merge scenes automatically or send anything to a remote service.

Use `assign` with `assignee` (a session ID in the project) to reserve a task,
or omit it to clear the assignment. `comment` uses `note`. `plan` with `review:true`
requires `submit` instead of `publish`, then `approve` or `reject` from another
conversation. `wait` watches for board changes with a `cursor` from `board` and
`wait_s` up to 60 seconds. It holds no editing lock.

**Opt-in production cache.** Before building, request e.g.
`{"action":"lookup","params":{"name":"trees","recipe":"maple-v2,Blender5.3,seed42","sources":["trees.py","leaf.png"]}}`.
A hit returns the SHA-256 verified `.blend` path for reuse. On a miss build and
`publish` or `submit` with the same recipe and sources. Keys include the task,
recipe, file contents and declared dependency hashes. Hashing streams files
asynchronously. Include every source, seed, device and configuration affecting
the result; only use for deterministic recipes. Set `include_scene:true` on both
lookup and publication to include the active file hash, frame, Blender version
and profile. A saved scene must still match its loaded disk version before and
after hashing. Unsaved scenes use a conservative per-worker revision token; edits
and restarts invalidate it. Undeclared external files are not tracked.
No cache lookup on ordinary edits.

### Production checks and iteration

With the live CodeNomad panel open, the OpenCode `prompt` hook attaches the latest
Blender view to the next message in its owning conversation. It includes a JPEG
(at most 640 px wide), the frame, camera or orbit, pan, shading, grid, active mesh
and up to 32 selected mesh names. It reuses the viewport pixels, skips an unchanged
frame, and gives up after 500 ms if unavailable. Close the live view to stop sharing.
The image is sent with the prompt to the model provider. This needs a client with
prompt hooks and an image-capable model; it does not capture the desktop.

On a private worker `blender_execute_code` audits direct RNA writes, including
`obj.location[0] += 1`, component writes and short vectors. It checks immediate
readback, linked socket inputs, active action channels, drivers, evaluated values
and constraint effects. Limits: 10,000 immediate checks, 512 tracked paths and
48 reported findings. `skipped` and `limit_reached` indicate incomplete coverage.
`audit:{"frames":[1,12],"strict":true}` additionally tests whether the last written
values hold at those frames and rolls back on reported problems. Use this for
values expected to stay constant. Intentional animation or constraints can produce
warnings. Operator side effects, arbitrary `setattr`, NLA blending and indirect
changes still need explicit `validate.checks` or `blender_verify`.

```json
{
  "code": "import bpy\nbpy.context.scene.camera.data.lens = 45",
  "iteration": {
    "note": "Wider framing",
    "reference": "references/view.png",
    "max_mae": 0.05,
    "visible": { "object": "Cube" },
    "size": 512
  }
}
```

`iteration` checks scene health, saves a new copy under `renders/iterations/` (or
at a new `path`), verifies the saved file in another Blender and journals the result.
`iteration.passed` accounts for errors, criteria, visibility and optional mean
absolute RGB error. A failed review keeps the edit and evidence. Use `render:false`
for a data-only review. With a reference the PNG is a comparison triptych.

### Tools by domain

Call `blender_scene`, `blender_geometry`, `blender_camera`, `blender_material`,
`blender_animation`, `blender_validate` or `blender_production` with
`{"action":"help"}` for the local action catalog. Help does not launch Blender.
Put **all** options inside `params` on these tools. They share the original
`blender_hosts` routing, permissions, transaction handling and worker lifetime.
Use `blender_render` for final images or movies.

The model-facing `blender_hosts` schema only lists connections, workers,
extensions and checkpoints. Older host calls below remain accepted by the
executor for compatibility. Prefer the corresponding domain action.

### Reusable production inputs

`blender_production` stores project entries under `.private/blender-studio`.
Each example is a separate call. Read by omitting `value`; list helpers or
layouts by omitting `name`. Updating an entry requires `replace` set to its
previous digest. Entries are limited to 64 KiB each.

```jsonl
{"action":"style","params":{"value":{"accent":[0.9,0.2,0.1,1],"units":"m"}}}
{"action":"helper","params":{"name":"paint","value":"def paint(obj): obj.color = STYLE['accent']"}}
{"action":"layout","params":{"name":"grove","value":{"kind":"scatter","source":"Tree","radius":12,"count":40,"seed":5}}}
{"action":"index","params":{"root":"assets","query":"oak","kind":"model","refresh":true}}
```

Use `blender_execute_code` with `{"helpers":["paint"],"style":true,"code":"import bpy\npaint(bpy.data.objects['Tree'])"}`.
Up to eight helpers run with the script's usual permission and transaction.
`blender_geometry` with `{"action":"generate","params":{"layout":"grove"}}`
previews a deterministic grid, radial or scatter layout. Override parameters
per call and set `params.apply:true` to create mesh-sharing objects in a new
collection. This copies the source mesh and transform basis, not its modifiers,
constraints or animation. The asset index searches paths and names, not mesh
contents. It skips symlinks and hidden folders, scans up to 50,000 entries
and reuses the saved index until `refresh:true`.

### Resilience, cost and delivery

- Enable rolling checkpoints per private worker with `blender_hosts`
  `{"headless":"recovery","enabled":true}` while paused. Successful transactions
  capture a temporary full, uncompressed `.blend`; only changed 256 KiB blocks
  are compressed and persisted. Reuse an unchanged recovery point instead
  of writing a second pre-edit backup. Active adapters disable that shortcut.
  Recovery verifies block and file hashes, then opens a new copy on the next
  scene call after worker loss, or on `start` without a file for the same
  project, conversation and worker name. `enabled:false` removes the rolling
  backup. Explicit snapshots remain full files. External assets, running jobs
  and edits since the last successful capture are not reconstructed.
- `blender_render` with `persistent:true` reuses a private render process for
  consecutive saved stills in Auto mode when settings and file metadata match.
  Check `reused` in the reply. The process expires after 60 idle seconds.
  Factory workers pass `--factory-startup` to render and verification processes.
  Saved stills with the default unsaved-change policy can use the private
  main-thread dispatch path when the viewport isn't streaming. The plugin
  retains up to 128 recent render tasks across locations, always keeping
  active tasks. Output files and the conversation journal are independent.
  Keep the default isolated process for simulations or changes not represented
  by file size and modification time. The Scene profile always runs separately.
- `blender_hosts` `{"headless":"resources"}` reports process-wide slots.
  `NEURALNOMADS_BLENDER_MAX_WORKERS` (default 4) and
  `NEURALNOMADS_BLENDER_MAX_RENDERS` (default 2) limit active private workers
  and production jobs, including diagnostic passes and quality checks. Excess
  requests fail before launch. A replacement can overlap its old worker.
- In CodeNomad, **Production budget** starts off and collapsed. Enable it,
  enter remaining allowances, then **Apply limits**. Empty fields are unlimited.
  Only edited fields change. Advanced exposes optional pixel samples, a local
  work estimate, not AI credits. The panel saves allowances and the absolute
  deadline per conversation across reloads. While enabled, the agent can read
  but cannot replace or reset these limits via the budget tool. Turning it off
  clears them. Enabling without any values imposes no limits.
- When the panel does not manage limits, `blender_production` `{"action":"budget","params":{"seconds":900,"memory_mb":4096,"renders":3,"frames":60,"pixel_samples":2000000000}}`
  replaces the conversation's in-memory budget. Omit parameters to read it,
  use `reset:true` to remove it. Private transactions honor the deadline and
  memory ceiling. `blender_render` charges requested jobs, frames and estimated
  width × height × samples × frames at launch, including cancelled jobs.
  A deadline blocks new renders; it does not kill a running render. Optimizer
  and diagnostic work use their own limits.
- `blender_production` `{"action":"quality","params":{"saved":true,"visible":"Tree","artifacts":["output.png"],"strict":true}}`
  reopens the saved file in isolation and combines preflight, `blender_verify`
  criteria, requested visibility and project-relative file integrity. Supply
  `{ "path":"output.png","sha256":"..." }` to check a known digest. Without a
  digest the file must be regular, stable and nonempty. `strict` also fails
  on preflight warnings. Inspect `passed` before publication.
- Private type and search inspections are cached (64 small results per plugin).
  Operator polls, tree-specific sockets, desktop and live data are read afresh.
  Script auditing covers dynamic `setattr` and cancelled `bpy.ops` calls.
  Use `audit.protect:[{"object":"Cube","path":"location","evaluated":true}]`
  for properties that must stay unchanged across operators or imported code
  (64 paths maximum), and `validate.checks` for intended effects.

Set `NEURALNOMADS_BLENDER_EXECUTABLE` to the official Blender executable and run
`node --test integrations/blender/test/simulations.test.ts` to exercise
bake, validation, incomplete frame coverage and release under
`renders/simulations/` with Blender 5.3.

**Geometry.** Example for `blender_geometry`:

```json
{ "action": "spatial", "params": { "objects": ["Cube"], "target": "Floor", "action": "place", "gap": 0.01 } }
```

`measure` returns world bounds, axis gaps, angle from local `forward` (default
+Y) toward the target center, and vertical clearance where available. `place`
casts down from above the support at sampled subject vertices (up to 512 plus
the lowest vertex). `follow` accepts a single unparented mesh and a path of
`[frame,x,y]` waypoints. It interpolates XY at `step` intervals (default 1,
512 samples maximum), samples the current support surface, and verifies linear
location keys. Use static support geometry. Sampling is not a continuous
collision guarantee. `center`, `align` (axis, edge), `clearance` (axis, gap)
and `distribute` (axis, gap, input order, no target) operate on world bounds.
Preview first; `apply:true` commits on independent local subjects.

**Motion.** Example for `blender_animation`:

```json
{
  "action": "motion",
  "params": {
    "objects": ["Walker", "Step"],
    "start": 1,
    "end": 96,
    "feet": [{ "object": "Rig", "bone": "Foot.L" }],
    "ground_z": 0,
    "collisions": true,
    "max_speed": 8,
    "budget_s": 15
  }
}
```

Positions and velocities are evaluated in world space (Blender units, seconds,
radians). Reports speed, acceleration, angular speed, stepped keys and suspected
Bezier overshoot, ground penetration, foot slip near a horizontal plane, render
visibility changes and camera-frustum exits. Feet use a bone tail or object
origin. Optional mesh collision checks reuse the evaluated contact sampler.
`complete` describes sample coverage, not absence of issues. Check counts and
`skipped`; only the first 128 events are listed. Bounds do not prove visibility
through other objects. The original frame is restored. For image-level checks,
`blender_render` with `analyze:true` also flags one-frame luminance pulses in
the JSONL report (`flicker_frame` identifies the middle frame).

**Visual search.** Example for `blender_material`:

```json
{
  "action": "optimize",
  "params": {
    "reference": "references/view.png",
    "camera": false,
    "exposure": true,
    "tune": ["lights", "colors", "shadows", "materials", "dof", "composition"],
    "size": 256,
    "samples": 4,
    "max_renders": 24,
    "budget_s": 60
  }
}
```

The solver tries camera registration by default. `camera:false` skips that
phase. `tune` enables coordinate descent on up to 64 controls: light power,
color, shadow size and switch, unlinked Principled color/roughness/metallic
(Workbench diffuse), camera focus, aperture, shift and focal length. Restrict
the search with `lights` (object names) and `materials` (datablock names).
Only trials improving mean absolute RGB error survive. The result records
the trials and best settings. Preview restores the original values; `apply:true`
commits the best measured combination. The render cap includes the baseline.
`max_pixel_samples` optionally limits reserved width × height × samples across
previews; this bounds rendering work, not GPU memory. Time is checked between
trials and cannot interrupt a running frame. The render budget may stop the
search before every control is tried. For long searches use `background:true`.

**Diagnostic passes.** `blender_validate` accepts
`{"action":"passes","params":{"frame":12,"size":256,"samples":4}}`.
The default sheet contains depth (near is bright), world normals, object and
material IDs with legends, ambient occlusion, motion vectors, alpha silhouette
and triangulated wireframe. Select a subset with `passes` (`depth`, `normal`,
`object`, `material`, `ao`, `motion`, `silhouette`, `wire`). The reply gives
tile order, depth range and maximum motion in pixels when applicable. A
temporary copy or `saved` file is opened by a disposable CPU Cycles process;
wireframe requires a separate material override render. Passes do not run
while navigating. They bypass the sequencer and compositor. Linked IDs that
cannot be assigned a diagnostic index are listed under `unindexed`.

### Compatibility actions

`blender_hosts` operations (`headless` selector; options in `params` unless noted):

- `health` checks camera, layers, transforms, geometry, material slots, drivers,
  potential dependency cycles and missing files. It returns counts and up to 100
  issues with suggested actions. Private production renders include this advisory
  preflight. `dependencies` lists up to 2,048 external files reported by Blender,
  excluding packed data. Recipe caching with `include_scene:true` hashes these
  files too; declare inputs invisible to Blender (e.g. scripts) in `sources`.
- `align` takes `render` from the current viewpoint and `reference` at matching
  aspect ratio. It matches patches, raycasts surfaces and estimates a perspective
  pose without manual landmarks. `optimize` renders its own previews and keeps only
  improvements in RGB error (1–8 `iterations`, `size` 128–768, optional `exposure:true`
  and `solve_lens:true`). Both propose by default; top-level `apply:true` commits.
  Start close to the target with textured, visible geometry. Use `solve` for known
  landmarks when the views are too different.
- `camera` with top-level `objects`, `fit:true` and `params:{start:1,end:96,step:1}`
  fits a single static camera across the sampled frames. `outside_frames` reports
  clipping; multi-frame fits skip occlusion tests. The original frame is restored.
- `bmesh` takes `object` and 1–32 `steps`, e.g.
  `[{"op":"bevel","distance":0.02,"segments":3},{"op":"normals"}]`.
  Also supports merge, inset, triangulate, subdivide and extrude (`vector`).
  `indices` refer to current vertices (merge), edges (bevel/subdivide) or faces.
  Shared meshes require `single_user:true`.
- `physics` with `action:"validate",system:"all"` checks bake evidence, freshness,
  range and fluid components. Unobservable states stay unverified. `overlaps`
  supports `include_children`, `ignore_same_hierarchy` and `against` mesh names.
  Contact and penetration estimates use surface samples on closed meshes.
- `publish` and `submit` accept top-level `artifacts` such as
  `["renders/model.glb","renders/textures"]`. Project-relative copies and SHA-256
  hashes accompany the version; review and cache reuse check their integrity.
- `background:true` submits a private script, BMesh edit, physics operation,
  export, alignment or optimization. `jobs` lists these and renders for this
  conversation. Use `params:{action:"wait",id:"…"}` with top-level `wait_s` (up
  to 60), `status` or `cancel`. Cancelling a running edit restarts its worker
  from the checkpoint. External writes require explicit `rollback_files`.
  Once an edit commits, the job reports `committed:true` even if cancelled
  during recovery capture or iteration. Do not retry the edit. A save already
  dispatched to Blender may finish.

### Scene operations

Use `blender_hosts` with the following `headless` actions. The scene operations
also run on the attached desktop. Arguments below go in `params` unless marked
top-level. All file paths here are absolute.

| Action     | Usage                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `overlaps` | Top-level `objects` (otherwise visible meshes), `clearance` in scene units, `samples` per mesh, optional `ground_z`. World-space evaluated BVHs report contact/intersection, approximate near misses, possible containment for closed shells, and signed gaps to the horizontal ground. Check `skipped` and `truncated`: 1024 objects, 512 candidate pairs, one million vertices plus loops. Vertex sampling may miss edge-only clearances.                                                                                                                                                                  |
| `solve`    | `points:[[X,Y,Z,x,y],…]`, 6 or more landmarks, reference `width,height`, origin top left. Spatial DLT followed by pose and optional focal refinement (`solve_lens:false` fixes focal length). Planar points need a good initial pose. Match reference aspect to scene, inspect `rmse_px` and `errors_px`, then top-level `apply:true` (default `max_error:5` pixels).                                                                                                                                                                                                                                        |
| `diff`     | `before` snapshot path and optionally `after` (otherwise current scene). Compares named data-block properties, object modifiers, mesh geometry hashes and shader inputs/links. A rename is a removal and addition. Up to 250 additions, 250 deletions and 100 changed IDs with abbreviated values. Excludes image buffers, UI state and external files.                                                                                                                                                                                                                                                      |
| `export`   | New `path` ending in `.glb`, `.gltf`, `.fbx`, `.usd`, `.usda`, `.usdc`, `.usdz`, `.abc`, `.stl` or `.obj`. Optional `selected:true`, `options` for the installed Blender operator. Use an empty directory for formats producing sidecars.                                                                                                                                                                                                                                                                                                                                                                    |
| `assets`   | `action:libraries` lists registered libraries. `catalog` reads a directory's `blender_assets.cats.txt`. For `list`, `append`, `link` and `override`, provide a `.blend` `path`, `kind` such as `objects`, `collections` or `materials`, and `names` for loading. `list` accepts `assets_only:true` or a `catalog` UUID.                                                                                                                                                                                                                                                                                      |
| `physics`  | `action:status/bake/free/validate`, optional `object`, `system:point/rigid/cloth/soft_body/particles/fluid/nodes`. `point` covers rigid, cloth, soft body and particles. Fluid domains require cache type ALL. Nodes operate per object. When Blender lacks a bake flag, `validate` checks supported Geometry Nodes disk caches for frame metadata and referenced blob extents (`evidence:disk`), not freshness or pixel correctness. Packed or unrecognized caches without a flag remain unverified. `action:keyframes` converts a rigid body over `start,end`. External cache files are not transactional. |
| `idle`     | Set `seconds` on the selected background worker (0 disables, default off). A live viewport, running adapter, render or active command inhibits sleep. After inactivity save a checkpoint, stop the worker and reveal `suspended` in status. The next scene tool or Resume opens a working copy in `.private/blender-snapshots`; save explicitly to choose a new destination.                                                                                                                                                                                                                                 |

`blender_execute_code` accepts `validate:{"checks":[{"object":"Cube","path":"location[0]","value":2,"tolerance":0.001}]}`.
Omit `object` for scene-relative RNA paths. Readback failures restore the pre-edit
checkpoint in a private worker. `memory_mb` limits the worker process for a
writable edit, including already allocated scene memory (Windows private commit
or Linux address space, excluding GPU allocations). Leave room for Blender and
its undo stack. Neither option is a sandbox.

For a single `blender_verify` frame with `reference`, the PNG shows the render,
reference and absolute RGB difference ×4. `comparison.guide` estimates exposure
in stops, relative detail and image translation in pixels by phase correlation.
These are suggestions, not edits. Multiple frames retain the ordinary sheet.

**CodeNomad Rune:** in Customize right panel → Extensions, refresh, review and install
**Blender**. The optional panel needs a CodeNomad build with plugin actions, data events
and integration viewports. **Live 3D** is the panel's only viewport control.
Drag to orbit and use the wheel to zoom. Shift-drag or middle-drag to pan.
Click to select a mesh by ray casting. The GPU preview outlines the visible
selection in orange. Shift-click toggles a mesh. Click empty space to deselect.
Frame selection includes all selected objects. Scrub the timeline under
the view to pause and seek. The native Rune clock shows the current frame's start
time relative to the first frame, the full clip duration and the scene rate.
**Camera view** fills the available area without selection overlays or framing
lines. Black bars appear only when the camera aspect differs from the viewport.
Orbit, pan and zoom preview a new pose without writing to the camera or its animation.
Save updates the current document, creating a project file only for an untitled
scene. Save Incremental (`blender_save` with `incremental:true`) switches to
the next available numbered file in the same folder. Unnumbered files start at
`_001`; numbered files preserve their digit width. Snapshots remain separate.
Stop closes a clean worker directly. With unsaved changes the panel offers
Save and close, Close without saving, or Cancel. The choice applies only to
the displayed worker and revision. A failed save leaves the worker open.
Playback loops in either direction at the scene rate, skipping late frames.
Pause holds the current frame. Start and End stop at the corresponding boundary. These controls
do not move the document camera. This preview does not play audio.
For a rendered camera still with scene materials, use `blender_verify`.
**Live 3D** uses Blender 5.3's `gpu.init()` and `GPUOffScreen.draw_view3d`
with a VIEW_3D region. Solid, Wireframe and Material Preview use Blender's
evaluated geometry. Toggle the grid in free view. Shader compilation can make
the first material preview slow. View settings are restored after each draw.
If the native viewport is unavailable, Blender Workbench provides the
compatibility view. Only local free navigation uses a bounded point preview
while waiting for the Workbench image.

Local desktop panels use the authenticated binary stream at 960×600 by default.
When CodeNomad strips local endpoints (web and paired devices), the panel
requests JPEGs through `viewport.input` and `viewport.frame` at 640×400 by
default. Both offer 640×400, 960×600 and 1280×800 plus the timeline.
Remote input is batched with one frame in flight, lower compression quality
during drags and playback, and no continuous requests at rest. Tap to select,
drag to orbit or scrub, switch to pan with the Orbit button and use −/+ for zoom.
Opening a new live view replaces the previous connection to the same worker.
Stop the view to release its GPU buffer.
The draft omits non-mesh objects and some instances. Clients without native
stream support show an unavailable message. The panel also provides desktop
transfer and progress/cancellation for renders started in this conversation.
Use `blender_save` to choose another name or location.

**Local development:** from the repository root run `npm ci` and
`npm run build -w @neuralnomads/opencode-blender`. Replace the published entry in the global
`plugins` array with the absolute `file:///…/integrations/blender/plugin` directory URL,
not the `dist` file. Do not load both versions. Restore the package entry to revert.
If CodeNomad lists the directory twice, remove the directory entry and use an
auto-discovered `~/.config/opencode/plugins/blender-local.ts` containing
`export { default } from "file:///absolute/path/to/integrations/blender/plugin/dist/index.js"`.
Remove this file before switching back to npm.
Rebuild after TypeScript changes and refresh the panel catalogue after panel changes.

## Chat in Blender (prototype)

With OpenCode running and OpenCode Link enabled, open a **Python Console** (`Shift–F4`) and choose **Console → Languages → Opencode**. It connects on its own, even for an unsaved scene, and keeps the current conversation when you open another file in the same folder. Use the conversation menu in the header, or `/list` then `/open <n>`, to switch. **New conversation** (`/new`) stays empty until you send a message. `/stop` interrupts or clears queued messages; `/status` and `/help` are always available. The console uses OpenCode’s executable; Node.js 22+ (`NEURALNOMADS_BLENDER_NODE` or `PATH`) is only a fallback. The add-on preferences can target a named OpenCode service.

The Console wraps lines and keeps its own Up-arrow history. An unfinished line appears when the stream finishes or the next newline arrives. **Copy as Script** copies this area's scrollback as plain text, not executable Python. Earlier messages stay in OpenCode when you reconnect; they are not replayed into Blender. `/allow` approves a single pending OpenCode permission once; `/reject` declines it. Use OpenCode to handle questions or multiple pending approvals.

CodeNomad can stay attached separately. Blender cannot repaint or accept console input while a main-thread Python operation or bake is running. Output queues and appears once the main thread is free; `/stop` does not preempt Python already running in Blender.

## How it works

- **Discovery and consent.** While OpenCode Link is enabled, the add-on listens on `127.0.0.1` on a random port with a random 256-bit token kept in memory, and offers the session to every OpenCode service registered for your user (or to one: the add-on setting _OpenCode service_). Offers last 15 seconds and are renewed every 5 seconds.
- **Attachment.** A conversation acts on the Blender attached to it. The only offered Blender, compatible and attached to no conversation, attaches itself at the conversation's first Blender call, without asking; otherwise `blender_hosts` with `attach` asks the `blender_attach` permission. Opening another file in Blender replaces the offer: the conversation attaches again the same way.
- **Which Blender.** `blender_hosts` and `blender_context` name the Blender this conversation acts on (`attached_to`: offer and label). Other conversations attaching or detaching other Blenders, or Blenders appearing, never make this conversation's ownership unverifiable; a permission prompt is refused only when this conversation's own Blender changed meanwhile.
- **Across an OpenCode restart.** The plugin keeps each conversation's attachment in its storage (the Blender's offer key only as a SHA-256 digest, with the label; never a token, port or script handle). When the same Blender offers itself again after a restart, the conversation is attached back without asking, once its ownership is verified at its Location; never inside a read. A kept attachment lasts while its Blender is offered and two minutes after it stops; detaching removes it at once. A Blender restarted itself is a new offer: the conversation attaches again as above.
- **Upgrading without restarting OpenCode.** A daemon that loads a newer version of the plugin without restarting can keep the older one in memory. Each version keeps its own list of offered Blenders, named after the add-on versions it accepts, so a Blender is always judged by the version that lists it; it offers itself again within 5 seconds.
- **The working method.** When a conversation attaches a Blender, a short method joins it (an instructions entry, about 250 tokens): read the Blender version first, inspect the exact element before coding it, read an error's hint and inspect again instead of guessing, turn each requirement of the task into a check, run every check on the saved file (`blender_verify` with `saved: true`: the file is what is delivered), and report each requirement with its measured value, saying what failed or was not checked.
- **Session binding.** Clients read `bindingRead({ sessionID })` at the session's current OpenCode Location: `attached` identifies its live offer and safe label, `none` confirms a verified session without a binding, and `unknown` keeps the state unverified. `status_changed {}` invalidates the read; `detachHost({ sessionID })` detaches. See the [integration RPC implementation](https://github.com/NeuralNomadsAI/opencode-integrations/blob/main/packages/integration-kit/src/integration-rpc.ts).

## Tools

| Tool                   | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `blender_hosts`        | The offered Blenders (label, document, Blender version, whether this conversation or another one is attached to each) and the add-on's install state; `attach` attaches one (asks permission), `detach` releases this conversation's.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `blender_install_host` | Installs or updates OpenCode Link in the newest Blender 5.3 or later (asks permission).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `blender_context`      | A compact read of the scene: revision, scene settings, collections, markers, a page of objects with their transforms; `ref` gives one object in detail (world bounds, pose bones); `include: ["parts"]` lists a mesh's loose parts (world box, material, dominant vertex group), `region` keeps those in a world box.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `blender_apply`        | Up to 50 typed operations as one undo step, checked whole before anything changes; a failure part-way restores every changed field. See [Typed operations](#typed-operations).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `blender_execute_code` | Python in Blender; every run asks the `blender_execute_code` permission. See [Code execution](#code-execution).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `blender_lab`          | One of Blender Lab's tools (object and file summaries, screenshots, views, thumbnails), run by the add-on; images come back as attachments.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `blender_inspect`      | What this Blender really exposes: `search` (words found in its types, properties, functions and operators, with their paths and the properties that lead to a type), a type (properties, functions; a node type's real sockets, made in the `tree` named), an operator (parameters, the element type of its collections, its poll here with Blender's reason) or live data; entries beyond `limit` are named, `match` takes a glob or words. With the links to the API docs, manual and release notes of its version.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `blender_verify`       | `criteria`: the agent's checks (a read-only expression or a `bpy.data` path, a comparison, a value, frames), each measured on the evaluated scene and passed or failed with the value; `visible`: whether an object shows in the render at a frame, otherwise every reason found (out of frame, hidden in render, collection excluded, view layer not rendered, holdout, transparent or zero-density material, no geometry, hidden behind another object). Without them, or with `render` or `view`: a low-resolution render of the scene's final output, or from a free viewpoint (`view`: location, target, lens), with facts: black or transparent, brightness, the camera used and why, strips, instances. `frames` returns several frames as one contact sheet; `scene` chooses the scene (the facts name the one read, and warn when it is a shot of a montage). `geometry` says what is wrong with the meshes in view (closed meshes with inward normals, open or non-manifold edges, zero-area faces, faces of two objects on one plane toward the camera), and a render names its near-black areas with the object a camera ray meets there; `caches` names the simulation caches the checked frames read without a current bake (not baked, outdated, frames outside it) (Blender marks a rigid body bake outdated whenever its file is opened, and says so in `note`); `unsaved`, what the saved file lacks; `saved` reads the file as written on disk instead (a background Blender opens it: same criteria, `visible` and render; `read` names the file). Settings, cameras and frame are restored; the revision stays. |
| `blender_render`       | A render in a separate background Blender to an exact output (an image, a frame pattern or an H.264 video, with the montage's sound when it has any; the result lists the streams written), followed as a task (`task`, `wait_s` up to an hour, `cancel`). It renders the saved file (`unsaved`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `blender_save`         | Saves the file, under a path, or a copy, and says what it wrote (bytes; `wrote_steps`, the OpenCode steps now in the file, an empty list when none was pending) and, after a copy, what the open file still lacks (`unsaved`), with `check`, the `blender_verify` call that reads the file back (a code run that saved the open file says it too); a save that failed because another process held the file a moment is retried once and says so (`retried`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `blender_import`       | BlenderKit and Sketchfab searches, and imports from them or from a file (glTF, FBX, OBJ, USD; a path or an https URL), followed as a task (`task`, `wait_s`, `cancel`). BlenderKit and Sketchfab need their add-ons.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

`blender_inspect`, `blender_verify`, `blender_render` and `blender_save` send fixed programs of the package (`programs/*.py`) through the host's code execution, read only, with their parameters as JSON data; they ask no permission because they run no code from the model. Without `if_revision` and `command_id`, `blender_apply` applies to the document as it is now under a new `command_id`; with them it is refused when the scene changed, and a replayed `command_id` applies nothing.

## Typed operations

The fields, kinds and rules come from the add-on's validator (`host/ops.json`, generated with `python integrations/blender/host/ops_json.py`); the plugin checks the same fields and the add-on checks them again against the document. Names created or copied earlier in a batch are `$alias` (their `as`); a rename or a delete is visible to the later operations; a field given `null` counts as absent.

<!-- ops:start (host/ops_json.py) -->
| Operation           | Arguments (`*` required, `=` default)                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Description and rules                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `set_transform`     | `ref`* ref<br>`location` vec3<br>`rotation` rotation<br>`scale` scale<br>`delta` bool =false                                                                                                                                                                                                                                                                                                                                                                                           | Location, rotation (written in the object's own rotation mode) and scale; delta adds the location. Rule: give location, rotation or scale.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `fit_height`        | `ref`* ref<br>`height` number<br>`ground` bool =true<br>`ground_z` number =0.0<br>`children` bool =true<br>`scale_axes` z\|uniform ="z"<br>`frame` whole_frame<br>`key` bool =false                                                                                                                                                                                                                                                                                                    | Scale to a height in metres (Z only by default; scale_axes uniform keeps the proportions) and/or put the lowest point at ground_z, measured on the evaluated geometry (armature pose and modifiers included) at frame (default: the current frame, which stays current); key keys the location (and scale) there, so a falling body touches the ground at each of its key frames. Without height nothing is scaled. Rule: give height or ground true. Rule: height above 0.                                                                                                                                                                                                                                                                                                                                                 |
| `pose_bone`         | `ref`* ref<br>`bone`* name<br>`location` vec3<br>`rotation` rotation<br>`scale` scale                                                                                                                                                                                                                                                                                                                                                                                                  | A pose bone's location, rotation (in the bone's rotation mode) and scale. Rule: give location, rotation or scale.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `aim_bone`          | `ref`* ref<br>`bone`* name<br>`target`* target<br>`axis` Y\|-Y\|X\|-X\|Z\|-Z ="Y"<br>`tolerance_deg` number                                                                                                                                                                                                                                                                                                                                                                            | Rotate a pose bone about its head so its axis points at a point, an object (or one of its bones) or along a world direction; reports error_deg and refuses a miss above tolerance_deg.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `reach`             | `ref`* ref<br>`chain`* bones<br>`target`* goal<br>`pole` target<br>`frame` whole_frame<br>`key` bool<br>`tolerance` positive                                                                                                                                                                                                                                                                                                                                                           | Two-bone IK solved once and written as a pose: chain is [upper, lower] or [upper, lower, end] (an arm, and its hand), each the parent of the next. The lower bone's tail reaches target (a point, an object or one of its bones), the elbow bends toward pole (a point, an object, a bone or a world direction; default: the side it bends to now), and end takes the target's world orientation (an object or bone target, or target.rotation). At frame (which stays current) it keys the chain's rotations (key, default true with frame). Reports error (metres), end_error_deg and the elbow; refuses a miss above tolerance (default 1 mm), such as a target out of reach. Rule: each bone of chain is the parent of the next. Rule: target is point or object (with bone), rotation optional. Rule: key needs frame. |
| `insert_key`        | `ref`* ref<br>`bone` name<br>`paths` paths<br>`path` data_path<br>`index` index<br>`owner` object\|data\|shape_keys ="object"<br>`value` value<br>`frame`* frame<br>`interpolation` CONSTANT\|LINEAR\|BEZIER                                                                                                                                                                                                                                                                           | Key at a frame the current location, rotation and/or scale (paths) of an object or pose bone, or any animatable property by its RNA path (path), such as constraints["Grab"].influence, key_blocks["Blink"].value with owner shape_keys, lens with owner data, or ["prop"]; with bone the path is the pose bone's. value sets the property first; index keys one element of an array. Rule: give paths or path (one of them). Rule: value and index go with path. Rule: owner other than object goes with path, without bone.                                                                                                                                                                                                                                                                                               |
| `delete_keys`       | `ref`* ref<br>`bone` name<br>`paths` paths<br>`path` data_path<br>`index` index<br>`owner` object\|data\|shape_keys ="object"<br>`frames` frames                                                                                                                                                                                                                                                                                                                                       | Delete the keys of paths (location, rotation, scale) or of one RNA path (each array element unless index) in frames [first, last] (all without frames); an F-curve left without keys is removed. Rule: give paths or path (one of them). Rule: index goes with path. Rule: owner other than object goes with path, without bone. Rule: frames is [first, last] with first at most last.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `create_object`     | `kind`* empty\|camera\|light\|mesh\|text<br>`name`* name<br>`as` alias<br>`primitive` cube\|plane\|uv_sphere\|cylinder\|cone<br>`size` positive<br>`depth` positive<br>`light_type` POINT\|SUN\|SPOT\|AREA<br>`energy` number<br>`lens` number<br>`body` text<br>`extrude` nonnegative<br>`align_x` LEFT\|CENTER\|RIGHT\|JUSTIFY\|FLUSH<br>`align_y` TOP\|TOP_BASELINE\|CENTER\|BOTTOM_BASELINE\|BOTTOM<br>`location` vec3<br>`rotation` rotation<br>`collection` name<br>`parent` ref | A new empty, camera, light, mesh primitive or text; as names it $alias for later operations. Mesh size (default 1 m): a cube's edge, a plane's side, a uv_sphere's diameter, a cylinder's diameter and height, a cone's base diameter and height; depth sets a cylinder's or cone's height apart (a barrel 0.6 wide and 0.9 high: size 0.6, depth 0.9). Text: body, size (font size in metres, default 1), extrude (depth), align_x, align_y. Rule: primitive and size apply to a mesh; depth to a cylinder or cone; light_type and energy to a light; lens to a camera; body, size, extrude, align_x and align_y to a text. Rule: a text needs body.                                                                                                                                                                       |
| `rename`            | `ref`* ref<br>`name`* name                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Rename an object.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `delete`            | `refs` refs<br>`collections` names                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Delete objects (refs) and empty collections (collections): their names are free for the batch's later operations at once (and an object's data's when only it used it); they leave the document when the batch succeeds. Rule: give refs or collections. Rule: a collection is deleted empty: its objects and child collections are deleted by the same batch or moved first.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `duplicate`         | `ref`* ref<br>`as` alias<br>`name` name<br>`suffix` name<br>`offset` vec3<br>`linked` bool =false<br>`children` bool =true                                                                                                                                                                                                                                                                                                                                                             | Copy an object with its whole hierarchy (children false: alone) into the same collections, moved by offset in world space. linked shares the data (Blender's Alt+D), otherwise each copy gets its own (Shift+D); materials and actions stay shared. name names the copy of ref, suffix is added to every copy's original name (Blender's .001 otherwise); as names the copy of ref $alias. Rule: name, suffix and as apply to the copy of ref (suffix to every copy).                                                                                                                                                                                                                                                                                                                                                       |
| `set_material`      | `ref`* ref<br>`material`* name<br>`color` rgb<br>`roughness` nonnegative<br>`metallic` nonnegative<br>`slot` index                                                                                                                                                                                                                                                                                                                                                                     | Assign a material to an object's slot, creating it (Principled BSDF) when no material has that name; color (linear RGB, also the viewport colour), roughness and metallic set its Principled BSDF, also on an existing material. Without slot: its only slot (added when it has none); slot equal to the number of slots adds one. Rule: color, roughness and metallic are optional: without them an existing material is only assigned.                                                                                                                                                                                                                                                                                                                                                                                    |
| `material_nodes`    | `material`* name<br>`nodes` nodes<br>`links` links<br>`ref` ref<br>`slot` index                                                                                                                                                                                                                                                                                                                                                                                                        | Build or edit a material's shader graph: nodes adds a node per entry ({name, type, location, label, inputs: {socket: value}, props: {attribute: value}, ramp: [[position, [r, g, b, a]], ...]}) or updates the node of that name (Principled BSDF and Material Output in a new material); links connects {from: [node, output], to: [node, input]}, replacing what fed that input. Procedural textures (ShaderNodeTexNoise, TexVoronoi, TexWave...), mixes, color ramps and bumps included. A material of that name is made when there is none; ref assigns it like set_material. Rule: give nodes, links or ref. Rule: a new node needs type. Rule: slot goes with ref.                                                                                                                                                    |
| `scene_settings`    | `frame_start` whole_frame<br>`frame_end` whole_frame<br>`frame_current` whole_frame<br>`fps` positive                                                                                                                                                                                                                                                                                                                                                                                  | The scene's frame range, current frame (animation evaluated there) and frames per second (a fractional rate such as 23.976 sets fps and fps_base). Rule: give at least one field. Rule: frame_start at most frame_end when both are given; one alone may not cross the scene's other end (refused, never pushed).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `shift_keys`        | `ref`* ref<br>`bone` name<br>`paths` paths<br>`frames` frames<br>`offset` number<br>`delete` bool =false                                                                                                                                                                                                                                                                                                                                                                               | Move the keys of an object (or one pose bone) in frames [first, last] (all without frames) by offset frames, handles included, or delete them; paths narrows them to location, rotation and/or scale. The keys of its action's slot (Blender 5 layered actions). Rule: give offset (not 0) or delete true, not both. Rule: frames is [first, last] with first at most last. Rule: a key may not land on a key that does not move (refused).                                                                                                                                                                                                                                                                                                                                                                                 |
| `link`              | `ref`* ref<br>`collection`* name                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Link an object into a collection.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `unlink`            | `ref`* ref<br>`collection`* name                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Unlink an object from a collection (never from its last one: use delete).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `create_collection` | `name`* name<br>`parent` name                                                                                                                                                                                                                                                                                                                                                                                                                                                          | A new collection, in parent or the scene's.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `set_parent`        | `ref`* ref<br>`parent` ref<br>`bone` name<br>`keep_transform` bool =true                                                                                                                                                                                                                                                                                                                                                                                                               | Parent an object (to a bone with bone), or clear its parent without parent; keeps its world transform. Rule: bone needs parent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `add_marker`        | `name`* name<br>`frame`* frame<br>`camera` ref                                                                                                                                                                                                                                                                                                                                                                                                                                         | A timeline marker, optionally bound to a camera.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `set_camera`        | `ref`* ref                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Make a camera the scene's active camera.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `add_constraint`    | `ref`* ref<br>`type`* TRACK_TO\|DAMPED_TRACK\|COPY_LOCATION\|COPY_ROTATION\|COPY_TRANSFORMS\|CHILD_OF<br>`target`* ref<br>`subtarget` name<br>`name` name<br>`influence` nonnegative                                                                                                                                                                                                                                                                                                   | An object constraint targeting an object (subtarget: one of its bones), with its influence (0 to 1). Rule: influence from 0 to 1.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `switch_parent`     | `ref`* ref<br>`parent` ref<br>`bone` name<br>`frame`* whole_frame                                                                                                                                                                                                                                                                                                                                                                                                                      | From frame on, the object follows parent (one of its bones with bone; the world without parent) without a jump: an anchor empty is made under parent where the object is at that frame, and a Copy Transforms constraint to it takes over at that frame (influences keyed CONSTANT: this switch's 1, earlier switches' 0). Before frame nothing changes. A revolver goes holster, hand, ground in three operations. Rule: bone needs parent. Rule: parent is not the object or one of its children.                                                                                                                                                                                                                                                                                                                         |
<!-- ops:end -->

Behaviour to know:

- **Primitive `size`** (default 1 m) is a cube's edge, a plane's side, a uv_sphere's diameter, a cylinder's diameter and height, a cone's base diameter and height; `depth` gives a cylinder's or cone's height apart. A text's `size` is its font size.
- **`fit_height`** scales Z only by default (`scale_axes: "uniform"` keeps the proportions, and says that X and Y were scaled too); it refuses a tilted object in Z mode; without `height` it scales nothing. The result names the axes and the factor. With `frame` it measures the deformed pose at that frame and `key` keys the result there.
- **Rotations** are written in the holder's own mode: Euler angles in its order as given (360° stays 360°, so a full turn can be keyed); another order or a quaternion becomes the equivalent nearest the current angles. A quaternion or axis-angle holder keeps an orientation only and says so for 180° or more. A linear full turn: `insert_key` with `interpolation: "LINEAR"` on both keys.
- **`reach`** solves a two-bone chain once and writes the pose (no IK constraint is left): the lower bone's tail on the target, the elbow toward `pole` (by default the side it bends to now), the end bone turned like an object or bone target; at `frame` it keys the chain's rotations. A target out of reach is refused and undone, with the chain's length.
- **`switch_parent`** keeps one anchor empty and one Copy Transforms constraint per switch, named `OC parent f<frame> <parent>`; its own keys no longer move the object after a switch.
- **`insert_key`** and **`delete_keys`** take an RNA path on the object, its data or its shape keys (`owner`); `delete_keys` removes keys by position from the last and an F-curve left empty.
- **`set_parent`** with `keep_transform` evaluates the scene first, so objects created or moved earlier in the batch keep their world transform, and keeps the object's own values (Blender's Parent, Keep Transform).
- **`delete`** frees the names at its place in the batch: a later `create_object`, `duplicate` or `rename` gets that exact name, and the new mesh the deleted mesh's name when only the deleted object used it. The deleted objects leave the document when the batch succeeds, with the data only they used.
- **`duplicate`** copies a hierarchy into the originals' collections, keeps each child's parenting, points constraints at the copies and shares materials and actions; `linked` also shares the data. A `name` or `suffix` another object holds is refused before anything runs.
- **`set_material`** creates a Principled material when no material has that name, or sets the values of an existing one; a value Blender would clamp fails the batch, which is restored.
- **`scene_settings`** never lets Blender push the other end of the frame range: one end crossing the other is refused. `fps` 23.976 sets fps 24 and its base.
- **`shift_keys`** moves keys with both handles (or deletes them) in the action slot the object uses (Blender 5 layered actions); a key landing on one that does not move is refused.

## Options

`domainTools` (default `false`) enables seven optional aliases for compatibility.
The production menu then moves to those aliases.

| Option              | Environment variable                       | Default                                                                                                                                                                   |
| ------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hostInspectionDir` | `NEURALNOMADS_BLENDER_HOST_INSPECTION_DIR` | The user extensions folder of the newest Blender 5.3 or later                                                                                                             |
| `requestTimeoutMs`  | `NEURALNOMADS_BLENDER_REQUEST_TIMEOUT_MS`  | 120000 (1 s to 10 min); a verification render waits 10 min                                                                                                                |
| `blenderExecutable` | `NEURALNOMADS_BLENDER_EXECUTABLE`          | Absolute executable path. Defaults: Blender 5.3 under Program Files on Windows, `/Applications/Blender.app/Contents/MacOS/Blender` on macOS, `blender` on PATH elsewhere. |

Add-on settings (Preferences ▸ Add-ons ▸ OpenCode Link): _OpenCode service_ (offer to one service only), _OpenCode configuration folder_ (only for a service started with `OPENCODE_CONFIG_DIR`), and **Reset OpenCode Link** after a failed restoration.

## Permissions

| Permission             | Asked when                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------ |
| `blender_attach`       | Explicit attachment, private launches and selected lifecycle actions, including job cancellation |
| `blender_install_host` | `blender_install_host` installs or updates the add-on                                            |
| `blender_execute_code` | Python runs, extension requests, selected domain actions and project library writes              |
| `blender_import`       | Importing assets or files and indexing project assets                                            |

## Code execution

`blender_execute_code` runs Python in Blender with your rights: it can read and write files, start processes and reach the network. The add-on lists it while it is enabled, and **every run asks the `blender_execute_code` permission** ("ask" unless you allow it in OpenCode's permission settings); a refused run executes nothing. A run that changes the scene is one undo step; a failing one is undone. Blender keeps linked data outside its undo (a linked library, the brush a sculpt or paint mode links): it is named in `restoration.kept_linked`, unused and not saved.

When an undo cannot be proven, OpenCode Link is **quarantined**: reads, `blender_verify`, `blender_inspect` and `read_only` code still run, changes wait; `blender_context` shows `quarantine.may_have_changed`, and once you checked it, `blender_context` with `release_quarantine` (that read's revision) lifts it, as does Reset in the add-on's panel. A long script can be a file (`path`): it is read as written, with no escaping through a JSON or JavaScript string, and its tracebacks name the file. See [the security policy](https://github.com/NeuralNomadsAI/opencode-integrations/blob/main/SECURITY.md).

When the open document differs from its file, the results of `blender_context`, `blender_apply`, `blender_execute_code` and `blender_verify` carry `unsaved`: the file's name (`never_saved` for a new document) and the OpenCode steps since its last save or load (changes made by hand are not listed); saving a copy leaves it, a run that saves the open file and changes nothing after clears it, and a run that opens a file pushes no step into it.

A run that fails on Blender's API carries a `hint` read from that Blender before the run is undone: for an unknown attribute, the closest names and the type's properties; for an operator's arguments, its real signature (with the element type of its collections) and the closest names; for an invalid enumeration value, the closest items; for a missing key, the collection's keys (a node's sockets included); for an unknown node type, the closest types the tree creates, with their sockets; for a failed poll, Blender's reason, the context the code had, the operators of its group whose poll passes, and the context members (with their path) or editor area that make it pass, found by trying `poll()` only. While a run executes, OpenCode Link prepares two calls Blender 5.3 closes on from a script, as Blender's interactive path prepares them, and says so in `warnings`: a mask stroke (`sculpt.brush_stroke` with the Mask brush or `brush_toggle='MASK'`) on a multiresolution object gets its mask layer first, and in a Blender without interface a sculpt-mode operator gets a first undo step when none was pushed yet. If the attached Blender crashes, the call running then stops waiting within two seconds and says so with the crash report Blender wrote (`<file name>.crash.txt` in its temporary folder; only the report named after its own document counts, since every Blender of a user writes there); on Windows its process stays open behind Blender's crash window. A Blender closed without a report (closed, or ended by another program), one whose offer stopped while its process runs, and a call that outlasts its wait while Blender still runs it (the add-on's `status` answers off Blender's main thread, with the request running and for how long) are said as such; after its Blender crashed or closed, a conversation never attaches another Blender by itself.

## Blender limits

- Blender 5.3 or later; edits run in Object mode only.
- Two conversations may attach the same Blender: each batch is checked against the document's revision, and the attach that makes it shared says so (`shared`).
- Blender 5.3 closes when a script sets `use_disk_cache` on the rigid body world's point cache of a saved file (a Blender defect, outside OpenCode Link).
- The code-change fingerprint that keeps the revision current does not read mesh vertices, modifier and node values or settings below one nested level. A `read_only` run is judged by its content instead (poses, mesh vertices, shape key values, constraint influences, material node values): one that puts everything back is no change.

## Earlier installation

A `blender` plugin file in the global configuration, or a listener answering the earlier bridge's ping on port 9876, is reported as `legacy_install` in `status`. Remove it: both would compete with this plugin.

## Development

```sh
npm run build --workspace @neuralnomads/opencode-blender        # dist/ (checks the host artifacts)
npm run build:host --workspace @neuralnomads/opencode-blender   # the add-on payload and the marker's digest
python integrations/blender/host/ops_json.py                    # host/ops.json and the table above
node --test integrations/blender/test/*.test.ts                 # BLENDER_TEST_BIN=<Blender 5.3> for the host tests
```

See `integrations/blender/MAINTENANCE.md` in the source checkout for the architecture,
test environments and package checks. Historical method inventory: [`METHODS.md`](METHODS.md).

## Licence

MIT for the plugin; GPL-3.0-or-later for the add-on, the Blender Lab tool code it contains and the programs run in Blender (see [`NOTICE.md`](NOTICE.md)).
