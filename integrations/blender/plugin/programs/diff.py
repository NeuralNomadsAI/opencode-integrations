# SPDX-License-Identifier: GPL-3.0-or-later
import json
import pathlib
import subprocess
import tempfile

def read_snapshot(path):
    source = pathlib.Path(path)
    if not source.is_absolute() or source.suffix.lower()!=".blend" or not source.is_file():
        raise ValueError("Expected an existing absolute .blend file.")
    with tempfile.TemporaryDirectory() as folder:
        dest = pathlib.Path(folder)/"inventory.json"
        script = pathlib.Path(folder)/"inspect_snapshot.py"
        script.write_text(JOB+"\nimport json\nwith open("+repr(str(dest))+",'w') as f: json.dump(inventory(),f)\n",encoding="utf8")
        command, options = blender_child(str(source), str(script), "verify", factory=True)
        subprocess.run(command, check=True, timeout=100, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, **options)
        return json.loads(dest.read_text())

before = read_snapshot(PARAMS["before"])
if PARAMS.get("after"):
    after = read_snapshot(PARAMS["after"])
else:
    scope = {}
    exec(JOB,scope)
    after = json.loads(json.dumps(scope["inventory"]()))
added,removed = sorted(after.keys()-before.keys()),sorted(before.keys()-after.keys())
changed = {}
count = 0
for key in sorted(before.keys() & after.keys()):
    a,b = before[key],after[key]
    if a==b:
        continue
    count += 1
    if count <= 100:
        changed[key] = {field:[str(a.get(field))[:300],str(b.get(field))[:300]]
                        for field in sorted(a.keys() | b.keys()) if a.get(field)!=b.get(field)}
result = dict(added=added[:250],removed=removed[:250],changed=changed,
              counts=dict(added=len(added),removed=len(removed),changed=count))
