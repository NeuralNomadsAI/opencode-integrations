# SPDX-License-Identifier: GPL-3.0-or-later
"""World-space placement proposals; only commit after validating every input."""
import math
from functools import lru_cache
import bpy
import numpy as np
from mathutils import Vector

P = PARAMS
scene = bpy.context.scene
graph = bpy.context.evaluated_depsgraph_get()
action = P.get("action", "measure")
names = list(dict.fromkeys(P.get("objects") or []))
if not 1 <= len(names) <= 64 or action not in ("measure","align","center","place","follow","distribute","clearance"):
    raise ValueError("Provide 1–64 meshes and a supported spatial action.")
objects = [scene.objects[n] for n in names]
target = scene.objects[P["target"]] if action != "distribute" else None
if target in objects or any(o.type != "MESH" for o in objects + ([target] if target else [])):
    raise ValueError("Use separate mesh subjects and target.")
gap = float(P.get("gap",0))
axis = ("X","Y","Z").index(P.get("axis","X").upper())
if not math.isfinite(gap) or gap < 0:
    raise ValueError("gap must be nonnegative and axis X, Y or Z.")


def bounds(o):
    ev = o.evaluated_get(graph)
    if not ev.data.vertices:
        raise ValueError("Empty mesh: "+o.name)
    points = np.array([ev.matrix_world @ Vector(p) for p in ev.bound_box])
    return np.array([points.min(0),points.max(0)])


def surface(x,y):
    start = Vector((x,y,float(box[1,2])+max(1.,float(np.ptp(box[:,2])))))
    hit,point,normal,_ = support.ray_cast(inv @ start,inv.to_3x3() @ Vector((0,0,-1)))
    if not hit:
        raise ValueError("No support at XY "+str((float(x),float(y))))
    return support.matrix_world @ point, (inv.transposed().to_3x3() @ normal).normalized()


@lru_cache(maxsize=1)
def probes(o):
    ev = o.evaluated_get(graph)
    # Sample actual transformed vertices, plus the bottom extremum, rather
    # than placing the origin on a surface and sinking half of the mesh.
    verts = ev.data.vertices
    stride = max(1,math.ceil(len(verts)/512))
    points = [ev.matrix_world @ verts[i].co for i in range(0,len(verts),stride)]
    if stride > 1:
        co = np.empty(len(verts)*3,np.float32)
        verts.foreach_get("co",co)
        i = int((co.reshape(-1,3) @ np.asarray(ev.matrix_world)[2,:3]).argmin())
        points.append(ev.matrix_world @ verts[i].co)
    return points


def contact(o, shift):
    points = probes(o)
    hits = []
    for v in points:
        try:
            p,n = surface(v.x+shift[0],v.y+shift[1])
            hits.append((v.z-p.z,p,n))
        except ValueError:
            continue
    if not hits:
        raise ValueError("No sampled vertex above support; move closer or use a wider target.")
    distance,p,n = min(hits,key=lambda h:h[0])
    return dict(vertical_gap=distance,point=list(p),normal=list(n),hits=len(hits),probes=len(points))


if target:
    box = bounds(target)
    support = target.evaluated_get(graph)
    if action in ("place","follow","measure"):
        inv = support.matrix_world.inverted()
rows = []
cursor = None
for o in objects:
    b = bounds(o)
    delta = np.zeros(3)
    row = dict(object=o.name,bounds=b.tolist())
    if target:
        sep = np.maximum(b[0]-box[1],box[0]-b[1])
        center = box.mean(0)-b.mean(0)
        row.update(center_to_target=center.tolist(),axis_gaps=sep.tolist(),
                   bounds_distance=float(np.linalg.norm(np.maximum(0,sep))),
                   inside_bounds=bool((b[0]>=box[0]).all() and (b[1]<=box[1]).all()))
        if np.linalg.norm(center)>1e-8:
            forward=Vector(P.get("forward",[0,1,0]))
            if len(forward)!=3 or forward.length<1e-8:
                raise ValueError("forward must be a nonzero local direction.")
            direction=o.evaluated_get(graph).matrix_world.to_quaternion() @ forward
            row["angle_to_target_deg"]=math.degrees(direction.angle(Vector(center)))
    if action=="center":
        delta = center
    elif action=="align":
        edge = P.get("edge","center")
        delta[axis] = {"min":box[0,axis]-b[0,axis],"max":box[1,axis]-b[1,axis],"center":center[axis]}[edge]
    elif action=="clearance":
        side = 1 if center[axis]<=0 else -1
        delta[axis] = side*max(0,gap-sep[axis])
    elif action=="distribute":
        if cursor is not None:
            delta[axis] = cursor-b[0,axis]
        cursor = b[1,axis]+delta[axis]+gap
    elif action in ("place","measure"):
        try:
            row["contact"] = contact(o,delta)
        except ValueError:
            if action=="place":
                raise
            row["contact"] = None
        if action=="place":
            delta[2] = gap-row["contact"]["vertical_gap"]
    elif action=="follow":
        path = P["path"]
        if not 2<=len(path)<=128 or len(objects)!=1 or o.parent:
            raise ValueError("Follow: one unparented mesh, path [[frame,x,y],...] with 2–128 entries.")
        keys = []
        interval = int(P.get("step",1))
        if interval<1:
            raise ValueError("Use a positive follow step.")
        samples = []
        for frame,x,y in path:
            if type(frame)!=int or abs(frame)>1048574 or (samples and frame<=samples[-1][0]) or not all(map(math.isfinite,(x,y))):
                raise ValueError("Use increasing frames and finite XY coordinates.")
            if samples:
                prev,a,b = samples[-1]
                if len(samples)+math.ceil((frame-prev)/interval)>512:
                    raise ValueError("More than 512 follow samples. Increase step.")
                for f in range(prev+interval,frame,interval):
                    fraction=(f-prev)/(frame-prev)
                    samples.append((f,a+fraction*(x-a),b+fraction*(y-b)))
            samples.append((frame,x,y))
        for frame,x,y in samples:
            shift = np.array([x,y])-np.array(o.matrix_world.translation[:2])
            hit = contact(o,shift)
            keys.append([frame,x,y,o.matrix_world.translation.z+gap-hit["vertical_gap"]])
        row["keys"] = keys
    row.update(translation=delta.tolist(),position=(np.array(o.matrix_world.translation)+delta).tolist())
    rows.append(row)

result = dict(action=action,objects=rows,applied=False,method="World bounds; vertical vertex probes on current evaluated target.")
if P.get("apply") and action!="measure":
    if any(o.library or o.constraints or o.animation_data or o.rigid_body or o.mode!="OBJECT"
           or any(c in objects or c==target for c in o.children_recursive) for o in objects):
        raise ValueError("Use independent local object-mode subjects without animation, constraints or rigid bodies.")
    for o,row in zip(objects,rows):
        if action=="follow":
            for frame,x,y,z in row["keys"]:
                o.location = Vector((x,y,z))-o.delta_location
                if not o.keyframe_insert(data_path="location",frame=frame):
                    raise ValueError("Cannot insert follow keys.")
            anim=o.animation_data
            bag=anim.action.layers[0].strips[0].channelbag(anim.action_slot)
            for curve in bag.fcurves:
                for key in curve.keyframe_points:
                    key.interpolation="LINEAR"
                curve.update()
            error=max(abs(c.evaluate(f)-xyz[c.array_index]+o.delta_location[c.array_index])
                      for f,*xyz in row["keys"] for c in bag.fcurves)
            if error>1e-4:
                raise ValueError("Follow keys did not match the sampled path.")
            row["max_key_error"]=error
            scene.frame_set(scene.frame_current,subframe=scene.frame_subframe)
        else:
            matrix = o.matrix_world.copy()
            matrix.translation = Vector(row["position"])
            o.matrix_world = matrix
    bpy.context.view_layer.update()
    if action!="follow":
        for o,row in zip(objects,rows):
            if (o.matrix_world.translation-Vector(row["position"])).length>1e-4:
                raise ValueError("Position overridden on "+o.name)
    result["applied"] = True
