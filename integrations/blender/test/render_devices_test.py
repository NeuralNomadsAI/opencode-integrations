# SPDX-License-Identifier: GPL-3.0-or-later
"""Exercise the shipped job with synthetic Cycles inventory and render failures."""
import json
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace as NS

template = (Path(__file__).parents[1] / "plugin/programs/render_job.py").read_text(encoding="utf8")
guard = (Path(__file__).parents[1] / "plugin/programs/write_guard.py").read_text(encoding="utf8")


def run(inventory, errors=(), request=None, oidn=False):
    with tempfile.TemporaryDirectory() as folder:
        frames = [str(Path(folder) / f"{n}.png") for n in (7, 8)]
        cfg = dict(scene="Scene", resolution=[64, 64], engines=["CYCLES"], samples=1, source="scene",
                   start=7, end=8, frames=frames, output=folder, prefix=folder, kind="frames", device=request)
        devices = [NS(name=name, type=api, id=name + api, meets_driver_requirement=valid, use=True)
                   for api, name, valid in inventory]
        prefs = NS(devices=devices, get_device_types=lambda ctx: [(d.type,) for d in devices],
                   get_devices_for_type=lambda api: [d for d in devices if d.type == api],
                   has_active_device=lambda: any(d.use for d in devices), has_oidn_gpu_devices=lambda: oidn)
        cycles = NS(use_denoising=True, denoiser="OPTIX", denoising_use_gpu=True)
        render = NS(image_settings=NS(), use_compositing=False, use_persistent_data=False,
                    film_transparent=False, engine="CYCLES")
        scene = NS(name="Scene", cycles=cycles, render=render, sequence_editor=None)
        writes, calls = [], []

        def render_frames(**kwargs):
            calls.append((scene.frame_start, cycles.device, render.use_persistent_data, cycles.denoising_use_gpu))
            for frame in range(scene.frame_start, scene.frame_end + 1):
                if frame == 8 and len(calls) <= len(errors):
                    raise RuntimeError(errors[len(calls) - 1])
                Path(frames[frame - 7]).write_bytes(b"png")
                scene.frame_current = frame
                writes[0](scene)

        sys.modules["bpy"] = NS(data=NS(scenes={"Scene": scene}), app=NS(handlers=NS(render_write=writes)),
                                context=NS(preferences=NS(addons={"cycles": NS(preferences=prefs)})),
                                ops=NS(render=NS(render=render_frames)))
        scope = {}
        exec(guard, scope)
        cfg["destination"] = scope["destination_key"](frames)
        tempfile.tempdir = folder
        try:
            exec(template % json.dumps(cfg), scope)
        finally:
            tempfile.tempdir = None
            if "slot" in scope:
                scope["slot"].close()
        assert not writes
        return scope["used"], calls


for backend, model in [("HIP", "Radeon"), ("ONEAPI", "Arc"), ("METAL", "Apple M3")]:
    result, calls = run([("OPTIX", "stale", False), (backend, model, True)])
    assert result["device"] == backend and result["devices"] == [model]
    assert calls == [(7, "GPU", True, False)]
assert run([("OPTIX", "GTX 1660", True), ("CUDA", "GTX 1660", True)])[0]["device"] == "CUDA"
assert run([])[1] == [(7, "CPU", False, False)]
rtx = [("CUDA", "RTX", True), ("OPTIX", "RTX", True)]
assert run(rtx)[0]["device"] == "OPTIX"
assert run(rtx, request="CUDA")[0]["device"] == "CUDA"
result, calls = run(rtx, ["Out of GPU memory"] * 2, oidn=True)
assert calls == [(7, "GPU", True, True), (8, "GPU", False, False), (8, "CPU", False, False)]
assert result["device"] == "CPU" and result["fallback"] == "Out of GPU memory"
assert run(rtx, ["Device lost"])[1][-1] == (8, "CPU", False, False)
for request, error in [("OPTIX", "Device lost"), ("AUTO", "Disk full")]:
    try:
        run(rtx, [error], request=request)
    except SystemExit as exc:
        assert exc.code == 1
    else:
        raise AssertionError("Unexpected fallback")
