# SPDX-License-Identifier: GPL-3.0-or-later
# The background render Blender's script (written next to its log by render.py): overrides in memory only,
# renders the frame range, then puts the result at the exact output: an image moved to its file, frames already
# at their pattern, or the frames encoded as an H.264 MP4 through the video sequencer (Blender 5.3: `strips`,
# FFMPEG needs media_type VIDEO). Prints OPENCODE_RENDER, OPENCODE_DONE or OPENCODE_FAILED for the plugin.
import json
import os
import shutil
import sys
import traceback
import tempfile
import time

import bpy

o = globals().get("_job") or json.loads(%r)


def mark(key, value):
    print("OPENCODE_%%s %%s" %% (key, json.dumps(value)), flush=True)


def analyze(paths):
    import numpy as np
    report = os.path.join(os.path.dirname(__file__), "analysis.jsonl")
    previous = None
    counts = dict(blank=0, clipped=0, repeated=0, jump=0, flicker=0)
    history = []
    with open(report, "w", encoding="utf8") as output:
        for index, path in enumerate(paths):
            img = bpy.data.images.load(path, check_existing=False)
            try:
                w,h = img.size
                img.scale(min(160,w),min(100,h))
                data = np.empty(img.size[0]*img.size[1]*4, np.float32)
                img.pixels.foreach_get(data)
            finally:
                bpy.data.images.remove(img)
            rgba = data.reshape(-1,4)
            rgb = rgba[:,:3]*rgba[:,3:]
            luma = rgb @ [.2126,.7152,.0722]
            diff = float(np.abs(rgb-previous).mean()) if previous is not None else None
            previous = rgb
            clipped = float((rgb.max(1)>=.999).mean())
            checks = {"blank":luma.max()<.002,"clipped":clipped>.05,
                      "repeated":diff==0,"jump":diff is not None and diff>.22}
            mean = float(luma.mean())
            # A-B-A brightness pulse; report the middle frame, not the recovery.
            if len(history)==2:
                a,b = history
                checks["flicker"] = abs(mean-a)<.02 and min(abs(b-a),abs(b-mean))>.06
            history = [*history[-1:],mean]
            flags = [k for k,v in checks.items() if v]
            for k in flags:
                counts[k] += 1
            output.write(json.dumps({"frame":o["start"]+index,"mean_luma":float(luma.mean()),
                                     "clipped_fraction":clipped,"change":diff,"flags":flags,
                                     "flicker_frame":o["start"]+index-1 if checks.get("flicker") else None})+"\n")
    return {"report":report,"frames":len(paths),"counts":counts}


def sound_sources(scene, used, start, end):
    """What makes the rendered output audible: unmuted sound strips of the sequencer it plays, in the frame range,
    and speakers with a sound."""
    found = []
    se = scene.sequence_editor
    if used["sequencer"] and se is not None:
        every = getattr(se, "strips_all", None) or getattr(se, "sequences_all", [])
        found += ["strip %%r" %% s.name for s in every if s.type == "SOUND" and not s.mute
                  and s.frame_final_start <= end and s.frame_final_end > start]
    found += ["speaker %%r" %% o.name for o in scene.objects if o.type == "SPEAKER" and o.data.sound is not None]
    return found


def streams(path):
    """The streams the video file really holds, read back from it."""
    import aud

    out = {}
    clip = bpy.data.movieclips.load(path)
    try:
        out["video"] = {"size": list(clip.size), "frames": clip.frame_duration}
    finally:
        bpy.data.movieclips.remove(clip)
    try:
        sound = aud.Sound(path)
        rate, channels = sound.specs
        out["audio"] = {"rate": int(rate), "channels": int(channels), "seconds": round(sound.length / rate, 3)}
    except Exception:
        out["audio"] = None
    return out


def gpu_slot():
    """FIFO across local Blender jobs. Each live ticket holds its own OS lock until exit."""
    root = os.path.join(tempfile.gettempdir(), "opencode-blender-gpu")
    os.makedirs(root, mode=0o700, exist_ok=True)
    if os.name == "nt":
        import msvcrt

        def lock(f):
            msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl

        def lock(f):
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)

    # Serialize ticket creation and stale-ticket cleanup. A crash releases both locks.
    with open(os.path.join(root, "queue.lock"), "a+b") as guard:
        while True:
            try:
                lock(guard)
                break
            except OSError:
                time.sleep(.05)
        name = f"{time.time_ns():020d}-{os.getpid()}.ticket"
        ticket = open(os.path.join(root, name), "x+b")
        lock(ticket)
        ahead = sorted(x for x in os.listdir(root) if x.endswith(".ticket") and x < name)
    start = time.monotonic()
    notified = False
    for other in ahead:
        path = os.path.join(root, other)
        while True:
            try:
                with open(path, "r+b") as previous:
                    lock(previous)
                try:
                    os.unlink(path)
                except OSError:
                    pass
                break
            except FileNotFoundError:
                break
            except OSError:
                if not notified:
                    mark("QUEUED", True)
                    notified = True
                time.sleep(.2)
    return ticket, round(time.monotonic() - start, 3)


def select_device(prefs, request):
    """Only trust live Cycles enumeration, not devices saved on another machine."""
    if request == "CPU":
        return "CPU", []
    auto = request == "AUTO"
    try:
        supported = {item[0] for item in prefs.get_device_types(bpy.context)}
    except (RuntimeError, OSError) as exc:
        if not auto:
            raise
        mark("PROBE", {"error": str(exc)[:200]})
        return "CPU", []
    candidates = ("OPTIX", "CUDA", "HIP", "ONEAPI", "METAL") if auto else (request,)
    for backend in candidates:
        if backend not in supported:
            continue
        try:
            # Cycles 5.3 exposes driver compatibility on freshly enumerated entries.
            entries = prefs.get_devices_for_type(backend)
            valid = [d for d in entries if d.type == backend and getattr(d, "meets_driver_requirement", True)]
            if auto and backend == "OPTIX":
                valid = [d for d in valid if "GTX" not in d.name.upper()]
            if not valid:
                continue
            ids = {d.id for d in valid}
            names = [d.name for d in valid]
            prefs.compute_device_type = backend
            for entry in prefs.devices:
                entry.use = entry.type == backend and entry.id in ids
            if prefs.has_active_device():
                return backend, names
        except (RuntimeError, ValueError, TypeError, OSError) as exc:
            if not auto:
                raise
            mark("PROBE", {"backend": backend, "error": str(exc)[:200]})
    if not auto:
        raise RuntimeError("No compatible device for " + request)
    return "CPU", []


def cpu_denoising(cycles):
    if cycles.use_denoising:
        cycles.denoiser = "OPENIMAGEDENOISE"
        if hasattr(cycles, "denoising_use_gpu"):
            cycles.denoising_use_gpu = False


def retry_mode(error, automatic, optimized):
    message = str(error).lower()
    memory = any(s in message for s in ("out of memory", "out of gpu memory", "out of device memory",
                                        "failed to allocate", "denoising failed", "memory allocation",
                                        "out_of_memory", "insufficient memory"))
    if memory and optimized:
        return "reduced"
    if automatic and (memory or any(s in message for s in (
            "no device", "no compatible gpu", "failed to create device", "device lost", "device removed",
            "cuda error", "optix error", "hip error", "metal error", "oneapi error", "kernel compilation failed",
            "failed to load kernel", "failed to initialize device"))):
        return "cpu"
    return None


destinations = contextlib.ExitStack()
try:
    targets = o["frames"] if o["kind"] == "frames" else [o["output"]]
    destinations.enter_context(reserve_outputs(targets))
    if destination_key(targets) != o["destination"]:
        raise RuntimeError("Render destination changed after the request.")
    scene = bpy.data.scenes[o["scene"]]
    r = scene.render
    if o["resolution"]:
        r.resolution_x, r.resolution_y = o["resolution"]
        r.resolution_percentage = 100
    if o["engines"]:
        for name in o["engines"]:
            try:
                r.engine = name
                break
            except TypeError:
                pass
    scene_mode = o.get("scene_mode", False)
    request = "SCENE" if scene_mode else o.get("device") or "AUTO"
    device = None
    wait = 0
    selected = []
    if scene_mode:
        if r.engine == "CYCLES":
            device = scene.cycles.device
            saved = o.get("cycles_preferences")
            if device == "GPU" and saved and saved["backend"]:
                prefs = bpy.context.preferences.addons["cycles"].preferences
                device = prefs.compute_device_type = saved["backend"]
                if device != "NONE":
                    for entry in prefs.get_devices_for_type(device):
                        entry.use = saved["enabled"].get(entry.id, entry.use)
                        if entry.use:
                            selected.append(entry.name)
    elif r.engine == "CYCLES":
        prefs = bpy.context.preferences.addons["cycles"].preferences
        device, selected = select_device(prefs, request)
        scene.cycles.device = "CPU" if device == "CPU" else "GPU"
        if device == "CPU":
            cpu_denoising(scene.cycles)
    elif request != "AUTO":
        raise ValueError("device requires Cycles")
    if device != "CPU":
        slot, wait = gpu_slot()
    if o["samples"]:
        if r.engine == "CYCLES":
            scene.cycles.samples = o["samples"]
        elif "EEVEE" in r.engine:
            scene.eevee.taa_render_samples = o["samples"]
    if o["source"] == "scene":
        r.use_sequencer = False
    elif o["source"] == "sequencer":
        r.use_sequencer = True
    s = r.image_settings
    if hasattr(s, "media_type"):
        s.media_type = "IMAGE"
    s.file_format = "PNG"
    s.color_mode = "RGBA" if r.film_transparent else "RGB"
    r.filepath = o["prefix"]
    r.use_file_extension = True
    r.use_overwrite = True
    r.use_placeholder = False
    scene.frame_start, scene.frame_end = o["start"], o["end"]
    se = scene.sequence_editor
    strips = (getattr(se, "strips", None) or getattr(se, "sequences", [])) if se else []
    used = {"mode": "scene" if scene_mode else "auto",
            "engine": r.engine, "size": [r.resolution_x * r.resolution_percentage // 100, r.resolution_y * r.resolution_percentage // 100],
            "frames": [o["start"], o["end"]], "sequencer": bool(r.use_sequencer and len(strips)),
            "compositing": bool(r.use_compositing and getattr(scene, "compositing_node_group", None))}
    optimized = False
    if r.engine == "CYCLES":
        cycles = scene.cycles
        if not scene_mode and cycles.device == "GPU" and o.get("optimize_gpu", True) and not used["sequencer"]:
            if (o["end"] > o["start"] or o.get("persistent")) and hasattr(r, "use_persistent_data"):
                r.use_persistent_data = True
                optimized = True
            if cycles.use_denoising:
                cpu_denoising(cycles)
                if hasattr(cycles, "denoising_use_gpu") and hasattr(prefs, "has_oidn_gpu_devices"):
                    try:
                        cycles.denoising_use_gpu = prefs.has_oidn_gpu_devices()
                    except (RuntimeError, OSError, TypeError) as exc:
                        mark("PROBE", {"denoising": str(exc)[:200]})
                    optimized = optimized or cycles.denoising_use_gpu
        if o.get("persistent") and o.get("optimize_gpu",True):
            r.use_persistent_data=True
        used["persistent_data"] = getattr(r, "use_persistent_data", False)
        used["denoiser"] = cycles.denoiser if cycles.use_denoising else None
        used["gpu_denoising"] = bool(cycles.use_denoising and getattr(cycles, "denoising_use_gpu", False))
        used["samples"] = scene.cycles.samples
        used["requested_device"] = request
        used["device"] = device
        if device != "CPU":
            used["devices"] = selected
        elif request == "AUTO":
            used["fallback"] = "No compatible Cycles GPU detected"
    elif "EEVEE" in r.engine:
        used["samples"] = scene.eevee.taa_render_samples
    used["gpu_wait_s"] = wait
    used.update(persistent_session=o.get("persistent",False),reused=o.get("reused",False))
    mark("RENDER", used)
    # Measure only this run, excluding the GPU queue and subsequent video encoding.
    started = time.monotonic()
    completed = 0

    def progress(render_scene, *unused):
        global completed
        completed = render_scene.frame_current - o["start"] + 1
        mark("PROGRESS", {"count": completed,
                          "seconds": time.monotonic() - started, "at": time.time()})

    bpy.app.handlers.render_write.append(progress)
    try:
        while True:
            try:
                bpy.ops.render.render(animation=True, scene=scene.name)
                break
            except RuntimeError as error:
                mode = retry_mode(error, request == "AUTO", optimized)
                if device in (None, "CPU") or not mode or completed >= len(o["frames"]):
                    raise
                # Retry once without extra GPU allocations, then CPU only in AUTO.
                optimized = False
                r.use_persistent_data = False
                cpu_denoising(cycles)
                if mode == "cpu":
                    device = cycles.device = "CPU"
                    used.update(device=device, devices=[])
                    slot.close()
                used.update(persistent_data=False, gpu_denoising=False, fallback=str(error)[:300],
                            denoiser=cycles.denoiser if cycles.use_denoising else None)
                mark("RENDER", used)
                scene.frame_start = o["start"] + completed
    finally:
        bpy.app.handlers.render_write.remove(progress)
    missing = [f for f in o["frames"] if not os.path.isfile(f)]
    if missing:
        raise RuntimeError("%%d frame(s) were not written, first %%s" %% (len(missing), missing[0]))
    analysis = None
    if o.get("analyze"):
        try:
            analysis = analyze(o["frames"])
        except Exception as error:
            analysis = {"error":str(error)}
    if o["kind"] == "still":
        shutil.move(o["frames"][0], o["output"])
    elif o["kind"] == "video":
        enc = bpy.data.scenes.new("opencode_encode")
        er = enc.render
        er.fps = max(1, round(o["fps"]))
        er.fps_base = er.fps / o["fps"]
        enc.frame_start, enc.frame_end = 1, len(o["frames"])
        editor = enc.sequence_editor_create()
        estrips = editor.strips if hasattr(editor, "strips") else editor.sequences
        strip = estrips.new_image("frames", o["frames"][0], 1, 1)
        for f in o["frames"][1:]:
            strip.elements.append(os.path.basename(f))
        strip.frame_final_duration = len(o["frames"])
        er.resolution_x, er.resolution_y, er.resolution_percentage = used["size"][0], used["size"][1], 100
        image = er.image_settings
        if hasattr(image, "media_type"):
            image.media_type = "VIDEO"
        image.file_format = "FFMPEG"
        er.ffmpeg.format, er.ffmpeg.codec, er.ffmpeg.constant_rate_factor = "MPEG4", "H264", o["quality"]
        er.ffmpeg.audio_codec = "NONE"
        sources = sound_sources(scene, used, o["start"], o["end"])
        audio = {"sources": sources[:10]} if sources else {"none": "nothing audible in the rendered output"}
        if sources:
            # The montage's sound, mixed down over the rendered range, under the frames (AAC, as Blender's own
            # H.264 presets).
            wav = os.path.join(os.path.dirname(o["frames"][0]), "audio.wav")
            try:
                with bpy.context.temp_override(scene=scene):
                    bpy.ops.sound.mixdown(filepath=wav, check_existing=False, container="WAV", codec="PCM", format="S16")
                estrips.new_sound("audio", wav, 2, 1)
                er.ffmpeg.audio_codec, er.ffmpeg.audio_bitrate = "AAC", 192
                er.ffmpeg.audio_channels = "STEREO"
            except Exception as error:
                audio["error"] = "the audio could not be mixed down: %%s" %% error
        er.filepath = o["output"]
        er.use_file_extension = False
        er.use_sequencer = True
        bpy.ops.render.render(animation=True, scene=enc.name)
        if not os.path.isfile(o["output"]):
            raise RuntimeError("the video was not written to %%s" %% o["output"])
        written = streams(o["output"])
        if sources and written["audio"] is None:
            audio.setdefault("error", "the montage is audible but the video holds no audio stream")
    done = {"output": o["output"], "bytes": os.path.getsize(o["output"]) if o["kind"] != "frames" else sum(os.path.getsize(f) for f in o["frames"]), "used": used}
    if o["kind"] == "video":
        done.update(streams=written, audio=audio)
    if analysis:
        done["analysis"] = analysis
    destinations.close()
    mark("DONE", done)
except Exception:
    mark("FAILED", traceback.format_exc()[-2000:])
    sys.exit(1)
finally:
    destinations.close()
