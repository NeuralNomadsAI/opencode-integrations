# SPDX-License-Identifier: GPL-3.0-or-later
# blender_verify with saved (fixed program): the same verification, read from the file as written on disk instead
# of the open document: a background Blender opens the file and runs the verify program there (criteria, visible,
# render), so what is written can be compared with what the open document shows.
# PARAMS: the verify parameters with "saved": true (the open file) or a .blend path. JOB: verify.py, prepended by
# the plugin.
import json
import os
import shutil
import subprocess
import tempfile
import time

import bpy

P = PARAMS  # noqa: F821
target = P.get("saved")
current = bpy.data.filepath
temporary = globals().get("DIAGNOSTIC",False) and target is None
if temporary:
    path = None
elif target is True:
    if not current:
        raise ValueError("saved: the open file was never saved, there is no file to read (blender_save first)")
    path = current
elif isinstance(target, str) and target:
    path = target if os.path.isabs(target) else os.path.join(os.path.dirname(current) if current else os.getcwd(), target)
    path = os.path.normpath(path)
else:
    raise ValueError("saved: true (the open file as saved) or a .blend path")
if not temporary and not os.path.isfile(path):
    raise ValueError("saved: no file %s" % path)

params = {key: value for key, value in P.items() if key != "saved"}
work = tempfile.mkdtemp(prefix="opencode_verify_saved_")
try:
    if temporary:
        path = os.path.join(work,"diagnostic.blend")
        if "FINISHED" not in bpy.ops.wm.save_as_mainfile(filepath=path,copy=True,compress=False,check_existing=False):
            raise RuntimeError("Temporary scene copy failed.")
    out_path = os.path.join(work, "result.json")
    script = os.path.join(work, "verify.py")
    with open(script, "w", encoding="utf-8") as fh:
        fh.write("import json\nPARAMS = json.loads(%r)\n" % json.dumps(params))
        fh.write(JOB)  # noqa: F821 - verify.py, prepended by the plugin
        fh.write("\nwith open(%r, 'w', encoding='utf-8') as _out:\n    json.dump(result, _out, default=repr)\n" % out_path)
    command, kwargs = blender_child(path, script, "verify")
    started = time.time()
    timeout = int(P.get("timeout_s") or 540)
    lease = P.get("iteration_lease")
    if lease:
        # The parent drops this private directory when the job signal aborts
        # its RPC. Stop only the verification child, never the committed scene.
        deadline = time.monotonic() + timeout
        with subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, **kwargs) as child:
            try:
                while os.path.isdir(lease):
                    try:
                        output, _ = child.communicate(timeout=0.2)
                        break
                    except subprocess.TimeoutExpired:
                        if time.monotonic() >= deadline:
                            raise
                else:
                    raise RuntimeError("Iteration cancelled.")
                run = subprocess.CompletedProcess(command, child.returncode, output)
            finally:
                if child.poll() is None:
                    child.kill()
                    child.communicate()
    else:
        run = subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                             timeout=timeout, **kwargs)
    if run.returncode or not os.path.exists(out_path):
        tail = run.stdout.decode("utf-8", "replace")[-1500:] if run.stdout else ""
        raise RuntimeError("the background Blender reading %s gave no result (exit %s):\n%s" % (path, run.returncode, tail))
    with open(out_path, encoding="utf-8") as fh:
        result = json.load(fh)
    stat = os.stat(path)
finally:
    shutil.rmtree(work, ignore_errors=True)
result["read"] = {"file": "temporary copy" if temporary else path, "saved_at": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(stat.st_mtime)),
                  "bytes": stat.st_size, "seconds": round(time.time() - started, 1),
                  "by": "a background Blender on the file as written on disk, not the open document"}
