# SPDX-License-Identifier: GPL-3.0-or-later
"""Read-only preflight. Keep diagnostics bounded even on asset-heavy scenes."""
import bpy
import os
import math
import glob
import re
from collections import Counter

scene = bpy.data.scenes[PARAMS["scene"]] if PARAMS.get("scene") else bpy.context.scene
issues, counts = [], Counter()

def issue(code, target, fix, severity="warning", **details):
    counts[severity] += 1
    if len(issues) < 100:
        issues.append(dict(code=code, target=target, severity=severity,
                           suggestion=dict(action=fix, **details)))

paths = set()
for raw in bpy.utils.blend_paths(absolute=True, packed=False):
    if not raw:
        continue
    path = os.path.normpath(raw)
    if "<UDIM>" in path or "#" in path:
        pattern = re.sub("#+",lambda m:"[0-9]"*len(m[0]),glob.escape(path).replace("<UDIM>","[0-9]"*4))
        matches = glob.glob(pattern)
        if matches:
            paths.update(matches)
            continue
    paths.add(path)
files = []
for path in sorted(paths):
    if os.path.isdir(path):
        continue
    exists = os.path.isfile(path)
    if not exists:
        issue("missing_file", path, "relink_or_pack", "error", path=path)
    files.append(dict(path=path, exists=exists))

if not scene.camera and not (getattr(scene.sequence_editor,"strips",None) and scene.render.use_sequencer):
    issue("no_camera",scene.name,"set_active_camera","error",path="camera")
if scene.frame_end < scene.frame_start or scene.render.fps_base <= 0:
    issue("timeline",scene.name,"repair_frame_range","error")
if not any(layer.use for layer in scene.view_layers):
    issue("no_view_layer",scene.name,"enable_view_layer","error")
if scene.camera and scene.camera.data.clip_start >= scene.camera.data.clip_end:
    issue("camera_clip",scene.camera.name,"increase_clip_end","error",path="data.clip_end")
owners = {scene}
edges = {}
for o in scene.objects:
    owners.add(o)
    if o.data:
        owners.add(o.data)
    if any(not math.isfinite(x) for row in o.matrix_world for x in row):
        issue("nonfinite_transform",o.name,"repair_transform","error")
    elif any(abs(x)<1e-8 for x in o.scale):
        issue("zero_scale",o.name,"check_scale",path="scale",axes=[i for i,x in enumerate(o.scale) if abs(x)<1e-8])
    if o.type=="MESH" and not o.data.vertices and not o.modifiers:
        issue("empty_mesh",o.name,"check_geometry")
    if any(not slot.material for slot in o.material_slots):
        issue("empty_material_slot",o.name,"assign_material")
    edges[o] = [o.parent] if o.parent else []
    for constraint in o.constraints:
        if constraint.mute:
            continue
        if not constraint.is_valid:
            issue("constraint",o.name,"inspect_constraint",constraint=constraint.name)
        if getattr(constraint,"target",None):
            edges[o].append(constraint.target)
for mat in bpy.data.materials:
    owners.add(mat)
    if mat.node_tree:
        owners.add(mat.node_tree)
owners.update(bpy.data.node_groups)
for owner in owners:
    for curve in getattr(owner.animation_data,"drivers",()):
        if not curve.is_valid or not curve.driver.is_valid:
            issue("invalid_driver",owner.name,"repair_driver","error",path=curve.data_path,index=curve.array_index)
        for variable in curve.driver.variables:
            for target in variable.targets:
                if isinstance(owner,bpy.types.Object) and isinstance(target.id,bpy.types.Object) and target.id != owner:
                    edges[owner].append(target.id)
seen, visiting = set(),set()
for root in edges:
    stack = [(root,False)]
    while stack:
        node,done = stack.pop()
        if done:
            visiting.remove(node)
            seen.add(node)
        elif node in visiting:
            issue("possible_dependency_cycle",node.name,"inspect_parent_constraints_and_drivers")
        elif node not in seen:
            visiting.add(node)
            stack.append((node,True))
            stack.extend((other,False) for other in edges.get(node,()))
result = dict(ok=not counts["error"],counts=dict(counts),issues=issues,
              truncated=sum(counts.values())>len(issues),objects=len(scene.objects),dependencies=len(files))
if PARAMS.get("files"):
    result.update(files=files[:2048],files_truncated=len(files)>2048)
