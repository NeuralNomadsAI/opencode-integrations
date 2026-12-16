# SPDX-License-Identifier: GPL-3.0-or-later
# blender_save (fixed program): save the open file, or save it under a path (as the open file, or as a copy).
# PARAMS: {"path"?, "copy"?, "overwrite"?, "incremental"?}
import os

import bpy

P = PARAMS  # noqa: F821
current = bpy.data.filepath
target = P.get("path")
incremental = P.get("incremental", False)
if incremental and (target or P.get("copy") or P.get("overwrite")):
    raise ValueError("Incremental save cannot be combined with path, copy or overwrite.")
if target:
    if not os.path.isabs(target):
        if not current:
            raise ValueError("path %r is relative and the file was never saved: give an absolute path" % target)
        target = os.path.join(os.path.dirname(current), target)
    target = os.path.normpath(target)
    if not target.lower().endswith(".blend"):
        raise ValueError("path must end with .blend")
    if os.path.exists(target) and os.path.normcase(target) != os.path.normcase(current) and not P.get("overwrite"):
        raise ValueError("%s exists: pass overwrite true or name another file" % target)
    os.makedirs(os.path.dirname(target), exist_ok=True)
elif not current:
    raise ValueError("the file was never saved: pass path")


def with_window(fn):
    wm = bpy.context.window_manager
    if wm is not None and wm.windows and not bpy.app.background:
        with bpy.context.temp_override(window=wm.windows[0]):
            return fn()
    return fn()


if incremental:
    import re
    stem, suffix = os.path.splitext(current)
    digits = re.search(r"[0-9]+$", stem)
    prefix = stem[:digits.start()] if digits else stem.rstrip("_") + "_"
    width = len(digits.group()) if digits else 3
    index = int(digits.group()) + 1 if digits else 1
    while os.path.lexists(f"{prefix}{index:0{width}d}{suffix}"):
        index += 1
    target = f"{prefix}{index:0{width}d}{suffix}"
written = target or current
before = destination_key([written])
with reserve_outputs([written]):
    if before != destination_key([written]):
        raise RuntimeError("Destination changed during save preparation.")
    if current and (canonical(written) == canonical(current) or
                    (os.path.exists(written) and os.path.exists(current) and os.path.samefile(written, current))):
        check_current(current)
    elif os.path.lexists(written) and not P.get("overwrite"):
        raise ValueError("Destination already exists. Choose another path.")
    if target:
        status = with_window(lambda: bpy.ops.wm.save_as_mainfile(filepath=target, copy=bool(P.get("copy")), check_existing=False))
    else:
        status = with_window(lambda: bpy.ops.wm.save_mainfile())
    if "FINISHED" not in status:
        raise RuntimeError("Blender did not finish saving the scene.")
    result = {"saved": written, "bytes": os.path.getsize(written), "open_file": bpy.data.filepath,
              **({"copy": True} if P.get("copy") else {})}
