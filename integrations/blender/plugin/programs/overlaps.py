# SPDX-License-Identifier: GPL-3.0-or-later
"""Broad phase in world space; build evaluated trees lazily for nearby pairs."""
import bpy
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree
from itertools import combinations

scene = bpy.context.scene
graph = bpy.context.evaluated_depsgraph_get()
gap = float(PARAMS.get("clearance", .001))
samples = int(PARAMS.get("samples", 256))
names = PARAMS.get("objects")
objects = [scene.objects[n] for n in dict.fromkeys(names)] if names else [
    o for o in scene.objects if o.type == "MESH" and o.visible_get()]
if names and PARAMS.get("include_children"):
    objects=list(dict.fromkeys(o for parent in objects for o in [parent,*parent.children_recursive] if o.type=="MESH"))
against=set(PARAMS.get("against",[]))
objects.extend(scene.objects[n] for n in against if scene.objects[n] not in objects)
def root(o):
    while o.parent:
        o=o.parent
    return o
roots={o.name:root(o) for o in objects}
if not 1 <= len(objects) <= 1024 or not 1 <= samples <= 4096 or not 0 <= gap < 1e9:
    raise ValueError("Use 1–1024 meshes, 1–4096 samples and nonnegative clearance.")
trees, boxes, pairs, ground, skipped = {}, {}, [], [], set()
remaining = 1000000
for obj in objects:
    ev = obj.evaluated_get(graph)
    if ev.type != "MESH" or not ev.data.polygons:
        skipped.add(obj.name)
        continue
    corners = np.array([ev.matrix_world @ Vector(p) for p in ev.bound_box])
    boxes[ev] = corners.min(0),corners.max(0)
    if "ground_z" in PARAMS:
        co = np.empty(len(ev.data.vertices)*3,np.float32)
        ev.data.vertices.foreach_get("co",co)
        z = np.asarray(ev.matrix_world)[2]
        d = float((co.reshape(-1,3) @ z[:3]).min()+z[3]-PARAMS["ground_z"])
        ground.append({"object":obj.name,"gap":d,"state":"floating" if d>gap else "penetrating" if d < -gap else "supported"})

def tree(ev):
    global remaining
    if ev not in trees:
        mesh = ev.data
        cost = len(mesh.vertices)+len(mesh.loops)
        if cost > remaining:
            skipped.add(ev.name)
            return None
        remaining -= cost
        verts = [ev.matrix_world @ v.co for v in mesh.vertices]
        bvh = BVHTree.FromPolygons(verts,[p.vertices[:] for p in mesh.polygons])
        probes=verts[::max(1,(len(verts)+samples-1)//samples)]
        probes.extend(ev.matrix_world @ p.center for p in mesh.polygons[::max(1,(len(mesh.polygons)+samples-1)//samples)])
        trees[ev] = bvh, probes
    return trees[ev]

def interior(tree,p):
    for direction in (Vector((1,.348,.113)).normalized(),Vector((-.211,.31,1)).normalized()):
        origin=p
        for i in range(128):
            q=tree.ray_cast(origin,direction)[0]
            if q is None:
                if i%2==0:
                    return False
                break
            origin=q+direction*1e-5
        else:
            return False
    return True

tested = candidates = 0
for a,b in combinations(boxes,2):
    if against and (a.name in against)==(b.name in against):
        continue
    if PARAMS.get("ignore_same_hierarchy") and roots[a.name]==roots[b.name]:
        continue
    lo,hi = boxes[a]
    low,high = boxes[b]
    if np.any(lo>high+gap) or np.any(low>hi+gap):
        continue
    candidates += 1
    if candidates > 512:
        break
    ta,tb = tree(a),tree(b)
    if not ta or not tb:
        continue
    tested += 1
    hits = ta[0].overlap(tb[0])
    row = {"objects":[a.name,b.name]}
    distance=float("inf")
    penetration=0.
    for (tree_a,_),(_,probes) in ((ta,tb),(tb,ta)):
        for p in probes:
            d=tree_a.find_nearest(p)[3]
            if d is None:
                continue
            distance=min(distance,d)
            if d>max(1e-6,penetration) and interior(tree_a,p):
                penetration=d
    if not hits and not penetration and distance>gap:
        continue
    if hits or distance<=1e-6:
        extent=np.minimum(hi,high)-np.maximum(lo,low)
        kind="penetration" if penetration else "contact" if extent.min()<=1e-6 else "ambiguous"
        row.update(state="intersection_or_contact",classification=kind,faces=hits[:4],count=len(hits))
    else:
        state="possible_containment" if penetration else "near"
        row.update(state=state,classification=state)
    row.update(sampled_distance=distance if np.isfinite(distance) else None,interior_depth=penetration,
               suggestion="inspect_intersection" if penetration else "check_clearance")
    pairs.append(row)
result = dict(pairs=pairs,ground=ground,tested=tested,skipped=sorted(skipped),truncated=candidates>512,
              method="BVH contacts, vertex and face center probes; two-ray parity assumes closed meshes. Interior depth is sampled, not a separation vector.")
