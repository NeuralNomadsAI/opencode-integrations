# SPDX-License-Identifier: GPL-3.0-or-later
# blender_render (fixed program, runs in the open Blender): checks the request, settles unsaved changes, then
# starts a separate background Blender on the saved file (or a working copy) that renders to the EXACT output and
# writes a log the plugin follows. The open document is not changed (except "unsaved": "save", which saves it).
# As OpenCode Link 0.3.8's render.render_animation, without renaming the output.
# PARAMS: {"output", "frame"?, "frame_start"?, "frame_end"?, "scene"?, "source"?, "resolution"?, "samples"?,
#          "engine"?, "unsaved"?, "overwrite"?, "quality"?}
import json
import os
import re
import subprocess
import tempfile
import time
import uuid

import bpy

P = PARAMS  # noqa: F821
scene_mode = P.get("renderMode") == "scene"
if scene_mode:
    # Keep destination, requested frames and output encoding, not agent quality overrides.
    P = {k: v for k, v in P.items() if k not in ("resolution", "samples", "engine", "device", "source", "optimize_gpu")}
ENGINES = {"workbench": ["BLENDER_WORKBENCH"], "eevee": ["BLENDER_EEVEE", "BLENDER_EEVEE_NEXT"], "cycles": ["CYCLES"]}
QUALITY = {"LOWEST": 32, "VERYLOW": 28, "LOW": 25, "MEDIUM": 23, "HIGH": 20, "PERC_LOSSLESS": 17, "LOSSLESS": 0}
RUN = re.compile(r"#+")

path = bpy.data.filepath
scene = bpy.data.scenes.get(P["scene"]) if P.get("scene") else bpy.context.scene
if scene is None:
    raise ValueError("no scene %r; scenes: %s" % (P.get("scene"), [s.name for s in bpy.data.scenes]))
base_dir = os.path.dirname(path) if path else None
output = P["output"]
if not os.path.isabs(output):
    if base_dir is None:
        raise ValueError("output %r is relative and the file was never saved: give an absolute path" % output)
    output = os.path.join(base_dir, output)
output = os.path.normpath(output)
ext = os.path.splitext(output)[1].lower()
runs = RUN.findall(os.path.basename(output))
if ext not in (".png", ".mp4"):
    raise ValueError("output must end with .png (an image, or frames with a # run such as shot_####.png) or .mp4 (H.264)")
if len(runs) > 1:
    raise ValueError("output: one run of # marks the frame number")
if "frame" in P and ("frame_start" in P or "frame_end" in P):
    raise ValueError("give frame (one image) or frame_start/frame_end (an animation), not both")
if ext == ".mp4":
    kind = "video"
    if runs:
        raise ValueError("an .mp4 output is one file: no # run")
    if "frame" in P:
        raise ValueError("an .mp4 is an animation: give frame_start/frame_end (default: the scene's range)")
elif runs:
    kind = "frames"
else:
    kind = "still"
if kind == "still":
    start = end = int(P.get("frame", scene.frame_current))
else:
    start, end = int(P.get("frame_start", scene.frame_start)), int(P.get("frame_end", scene.frame_end))
if end < start:
    raise ValueError("frame_end is before frame_start")
limits=P.get("budget",{})
if "resolution" in P and (len(P["resolution"])!=2 or not all(4<=v<=16384 for v in P["resolution"])):
    raise ValueError("resolution requires two values between 4 and 16384")
if "samples" in P and not 1<=P["samples"]<=65536:
    raise ValueError("samples must be between 1 and 65536")
count=end-start+1
r=scene.render
width,height=P.get("resolution") or (r.resolution_x*r.resolution_percentage//100,r.resolution_y*r.resolution_percentage//100)
engine=P.get("engine") or r.engine.lower()
samples=P.get("samples") or (scene.cycles.samples if engine=="cycles" else getattr(scene.eevee,"taa_render_samples",1) if "eevee" in engine else 1)
cost=count*max(1,int(width))*max(1,int(height))*max(1,int(samples))
for key,amount in (("renders",1),("frames",count),("pixel_samples",cost)):
    if key in limits and amount>limits[key]:
        raise ValueError(f"Production budget exceeded: {key} needs {amount}, remaining {limits[key]}")
source = P.get("source", "auto")
if source == "sequencer":
    se = scene.sequence_editor
    if se is None or not len(getattr(se, "strips", None) or getattr(se, "sequences", [])):
        raise ValueError("source sequencer: scene %r has no strips" % scene.name)

stamp = time.strftime("%Y%m%d-%H%M%S")
# One work folder per render (several can start in the same second from the same Blender): never shared.
work = os.path.join(tempfile.gettempdir(), "opencode-blender-render", "%s-%d-%s" % (stamp, os.getpid(), uuid.uuid4().hex[:12]))
if kind == "frames":
    run = runs[0]
    prefix = output[: -len(ext)]
    targets = [os.path.join(os.path.dirname(output), os.path.basename(output).replace(run, str(f).zfill(len(run)))) for f in range(start, end + 1)]
else:
    prefix = os.path.join(work, "f_####")
    targets = [output]
frames = [os.path.join(work, "f_%04d.png" % f) for f in range(start, end + 1)] if kind != "frames" else targets
destination = destination_key(targets)
taken = [t for t in targets if os.path.exists(t)]
if taken and not P.get("overwrite"):
    raise ValueError("%s already exists (%d file(s)): pass overwrite true or name another output" % (taken[0], len(taken)))

unsaved = P.get("unsaved", "copy" if scene_mode else "refuse")
dirty = (not path) or bpy.data.is_dirty
if P.get("private_worker"):
    # Read Link's revision-aware flag in the same main-thread call as the launch.
    from opencode_link import addon
    dirty = not path or addon.session().app.unsaved_changes()
blend = path
working_copy = None


def with_window(fn):
    wm = bpy.context.window_manager
    if wm is not None and wm.windows and not bpy.app.background:
        with bpy.context.temp_override(window=wm.windows[0]):
            return fn()
    return fn()


if dirty and (unsaved == "refuse" or (unsaved == "save" and not path)):
    raise ValueError(
            ("The file has unsaved changes: the render reads the file as saved on disk. Pass unsaved 'save' to save it "
             "first, or 'copy' to render a working copy of the current state.") if path else
            "The file was never saved: save it with a name (blender_save) or pass unsaved 'copy'.")
os.makedirs(os.path.dirname(output), exist_ok=True)
os.makedirs(work)
if dirty:
    if unsaved == "save":
        with reserve_outputs([path]):
            check_current(path)
            if "FINISHED" not in with_window(lambda: bpy.ops.wm.save_mainfile()):
                raise RuntimeError("Blender did not finish saving the scene.")
    else:
        working_copy = os.path.join(work, "working_copy.blend")
        with_window(lambda: bpy.ops.wm.save_as_mainfile(filepath=working_copy, copy=True, compress=False, check_existing=False))
        blend = working_copy

job = {
    "destination": destination,
    "scene_mode": scene_mode,
    "optimize_gpu": P.get("optimize_gpu", True),
    "analyze": bool(P.get("analyze")),
    "kind": kind, "scene": scene.name, "start": start, "end": end, "prefix": prefix, "frames": frames, "output": output,
    "source": source, "resolution": P.get("resolution"), "samples": P.get("samples"), "device": P.get("device"),
    "engines": ENGINES.get(P.get("engine")) if P.get("engine") else None,
    "quality": P.get("quality", "HIGH") if P.get("quality", "HIGH") in QUALITY else "HIGH", "fps": round(scene.render.fps / (scene.render.fps_base or 1.0), 3),
}
if scene_mode and scene.render.engine == "CYCLES" and scene.cycles.device == "GPU":
    # User preferences, including unsaved edits, live outside the .blend.
    prefs = bpy.context.preferences.addons["cycles"].preferences
    job["cycles_preferences"] = {
        "backend": prefs.compute_device_type,
        "enabled": {entry.id: entry.use for entry in prefs.devices},
    }
script = os.path.join(work, "job.py")
log_path = os.path.join(work, "render.log")
command, kwargs = blender_child(blend, script, "render")
pool=bpy.app.driver_namespace
pool_key="_oc_still_pool"
cached=pool.get(pool_key)
reuse=False
warm=P.get("persistent") is True and kind=="still" and not working_copy and not scene_mode
if warm:
    # Do not reuse stale external assets or the result of a different override.
    try:
        files=sorted(set([blend,*bpy.utils.blend_paths(absolute=True, packed=False)]))
        fingerprint=[(f,stat.st_mtime_ns,stat.st_size) for f in files for stat in (os.stat(f),)]
        signature=(fingerprint,{k:v for k,v in job.items() if k not in ("start","end","frames","output","prefix","analyze","destination")})
    except OSError:
        warm=False
if cached:
    proc,previous,prior_log,issued=cached
    ready=False
    if proc.poll() is None and os.path.isfile(prior_log):
        with open(prior_log,"rb") as stream:
            stream.seek(max(0,os.path.getsize(prior_log)-65536))
            ready=b"OPENCODE_DONE " in stream.read()
    reuse=warm and ready and previous==signature and time.monotonic()-issued<55
    if not reuse:
        proc.stdin.close()
        pool.pop(pool_key,None)
if not reuse:
    with open(script, "w", encoding="utf-8") as fh:
        fh.write("TEMPLATE="+repr(JOB)+"\n"+POOL if warm else JOB % json.dumps(job))
if warm:
    job["persistent"]=True
    job["reused"]=reuse
    process=proc if reuse else subprocess.Popen(command,stdin=subprocess.PIPE,stdout=subprocess.DEVNULL,**kwargs)
    process.stdin.write((json.dumps([log_path,job])+"\n").encode())
    process.stdin.flush()
    pool[pool_key]=(process,signature,log_path,time.monotonic())
else:
    with open(log_path,"wb") as log:
        process=subprocess.Popen(command,stdin=subprocess.DEVNULL,stdout=log,**kwargs)
result = {"pid": process.pid, "log": log_path, "work": work, "kind": kind, "output": output, "targets": targets,
          "persistent":warm,"reused":reuse,
          "pixel_samples":cost,
          "reports_progress": True,
          "frames": frames, "start": start, "end": end, "scene": scene.name, "source": source, "blend": blend,
          **({"working_copy": working_copy} if working_copy else {}), **({"saved_first": True} if dirty and unsaved == "save" else {})}
