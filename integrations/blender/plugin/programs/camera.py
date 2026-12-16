# SPDX-License-Identifier: GPL-3.0-or-later
"""Fit evaluated meshes, then measure their projected silhouettes without rendering."""
import collections
import bpy
import numpy as np
from mathutils import Vector

scene = bpy.context.scene
graph = bpy.context.evaluated_depsgraph_get()
camera = scene.camera
if not camera or camera.data.type not in ("PERSP", "ORTHO"):
    raise ValueError("An active perspective or orthographic camera is required.")
cam = camera.evaluated_get(graph)
data = cam.data
world = cam.matrix_world.normalized()
inverse = world.inverted()
ortho = data.type == "ORTHO"
frame = data.view_frame(scene=scene)
corners = np.array([(p.x, p.y) if ortho else (p.x/-p.z, p.y/-p.z) for p in frame])
low, high = corners.min(0), corners.max(0)
mid = (high+low)/2
fill = float(PARAMS.get("fill", .8))
grid = int(PARAMS.get("grid", 12))
names = PARAMS.get("objects")
if not isinstance(names, list) or not 1 <= len(names) <= 32 or not .01 <= fill <= 1 or not 0 <= grid <= 32:
    raise ValueError("Provide 1–32 mesh names, fill 0.01–1, grid 0–32 (0 skips ray tests).")
def coordinates(name,graph):
    obj = scene.objects.get(name)
    if not obj or obj.type != "MESH":
        raise ValueError("Expected a mesh: " + name)
    obj = obj.evaluated_get(graph)
    transform = np.asarray(inverse @ obj.matrix_world)
    if PARAMS.get("exact"):
        coords = np.empty(3*len(obj.data.vertices), np.float32)
        obj.data.vertices.foreach_get("co", coords)
        coords = coords.reshape(-1, 3)
    else:
        coords = np.asarray(obj.bound_box)
    if not len(coords):
        raise ValueError("Empty mesh: " + name)
    return obj, coords @ transform[:3,:3].T + transform[:3,3]

options = PARAMS.get("params") or {}
frames = [scene.frame_current]
if "start" in options or "end" in options:
    start,end,step = int(options.get("start",scene.frame_start)),int(options.get("end",scene.frame_end)),int(options.get("step",1))
    if step<1 or start>end or (end-start)//step>999:
        raise ValueError("Provide up to 1000 samples with positive step.")
    frames=list(range(start,end+1,step))
    if frames[-1]!=end:
        frames.append(end)
    if camera.animation_data or camera.data.animation_data or camera.constraints or camera.parent:
        raise ValueError("Range fit requires a static unparented camera.")
samples = {name:[] for name in names}
old_frame,subframe = scene.frame_current,scene.frame_subframe
try:
    for number in frames:
        if number!=scene.frame_current or len(frames)>1:
            scene.frame_set(number)
        if scene.camera != camera or scene.frame_current != number:
            raise ValueError("Camera cut or frame outside supported range.")
        graph=bpy.context.evaluated_depsgraph_get()
        for name in names:
            _,coords=coordinates(name,graph)
            if len(frames)>1 and PARAMS.get("exact"):
                # Preserve the extrema defining the perspective fit, not every vertex.
                half=(high-low)*fill/2
                features=np.column_stack((coords,coords[:,:2]+coords[:,2:]*(mid+half),coords[:,:2]+coords[:,2:]*(mid-half)))
                coords=coords[np.unique(np.r_[features.argmin(0),features.argmax(0)])]
            samples[name].append(coords)
finally:
    if scene.frame_current!=old_frame or scene.frame_subframe!=subframe:
        scene.frame_set(old_frame,subframe=subframe)
graph=bpy.context.evaluated_depsgraph_get()
targets={name:(scene.objects[name].evaluated_get(graph),np.concatenate(samples[name])) for name in names}
if len(frames)>1:
    grid=0

offset = np.zeros(3)
scale = 1.
fit = PARAMS.get("fit") or PARAMS.get("apply")
if fit:
    # Intersect the lateral camera-position intervals of all points at depth z.
    half = (high-low)*fill/2
    points = np.concatenate([p for _, p in targets.values()])
    if ortho:
        scale = max(1e-6, float(np.max(np.ptp(points[:,:2], axis=0)/(2*half))))
        offset[:2] = (points[:,:2].max(0)+points[:,:2].min(0))/2 - mid*scale
        offset[2] = max(0, points[:,2].max()+data.clip_start)
    else:
        lower = (points[:,:2]+points[:,2:3]*(mid+half)).max(0)
        upper = (points[:,:2]+points[:,2:3]*(mid-half)).min(0)
        offset[2] = max(points[:,2].max()+data.clip_start, np.max((lower-upper)/(2*half)))
        offset[:2] = (lower+upper)/2-mid*offset[2]
    if offset[2]-points[:,2].min() > data.clip_end:
        raise ValueError("Subjects exceed the far clipping plane.")
eye = world @ Vector(offset)
rotation = world.to_3x3()
r = scene.render
size = np.array([r.resolution_x, r.resolution_y])*r.resolution_percentage//100
result = {"camera": camera.name, "position": list(eye), "applied": False, "objects": [],
          "sampled_frames":frames,"occlusion_checked":bool(grid),
          "projection": "vertices" if PARAMS.get("exact") else "bounds",
          "measurement": "evaluated viewport geometry, opaque first hits, in-frame silhouette only"}
if ortho:
    result["ortho_scale"] = data.ortho_scale*scale
for name, (obj, coords) in targets.items():
    local = coords-offset
    depth = -local[:,2]
    clipped = (depth < data.clip_start-1e-6) | (depth > data.clip_end)
    xy = local[:,:2]/(scale if ortho else np.maximum(depth[:,None], 1e-8))
    uv = (xy-low)/(high-low)
    a, b = uv.min(0), uv.max(0)
    row = {"name": name, "pixels": [float(x) for x in (a[0]*size[0], (1-b[1])*size[1], b[0]*size[0], (1-a[1])*size[1])],
           "fully_inside": bool(not clipped.any() and (a >= -1e-6).all() and (b <= 1.000001).all())}
    result["objects"].append(row)
    if len(frames)>1:
        failed=[]
        for number,points in zip(frames,samples[name]):
            rel=points-offset
            z=-rel[:,2]
            projected=rel[:,:2]/(scale if ortho else np.maximum(z[:,None],1e-8))
            if (z<data.clip_start-1e-6).any() or (z>data.clip_end).any() or (projected<low-1e-6).any() or (projected>high+1e-6).any():
                failed.append(number)
        row.update(outside_frames=failed,fully_inside=not failed)
    a, b = np.maximum(0, a), np.minimum(1, b)
    if not grid or (a >= b).any() or (depth < data.clip_start).all() or (depth > data.clip_end).all():
        continue
    inv = obj.matrix_world.inverted()
    blockers = collections.Counter()
    hits = 0
    for i in range(grid):
        for j in range(grid):
            x, y = low+(high-low)*(a+(b-a)*np.array([i+.5,j+.5])/grid)
            origin = eye + rotation @ Vector((x*scale,y*scale,0)) if ortho else eye
            ray = rotation @ Vector((0,0,-1) if ortho else (x,y,-1))
            origin = origin + ray*data.clip_start
            hit, point, _, _ = obj.ray_cast(inv @ origin, inv.to_3x3() @ ray)
            if not hit:
                continue
            distance = (obj.matrix_world @ point-origin).length
            if distance > (data.clip_end-data.clip_start)*ray.length:
                continue
            hits += 1
            front = scene.ray_cast(graph, origin, ray.normalized(), distance=max(0., distance-1e-5*max(1.,distance)))
            if front[0] and front[4].name != name:
                blockers[front[4].name] += 1
    row.update(samples=hits, occluded_fraction=sum(blockers.values())/hits if hits else None,
               occluders=dict(blockers.most_common(10)))
if PARAMS.get("apply"):
    if camera.constraints or camera.animation_data or (ortho and (camera.data.users > 1 or camera.data.animation_data)):
        raise ValueError("Use an unconstrained, unanimated camera with independent ortho data.")
    matrix = camera.matrix_world.copy()
    matrix.translation = eye
    camera.matrix_world = matrix
    if ortho:
        camera.data.ortho_scale = result["ortho_scale"]
    bpy.context.view_layer.update()
    if (camera.matrix_world.translation-eye).length>1e-4 or (ortho and abs(camera.data.ortho_scale-result["ortho_scale"])>1e-4):
        raise ValueError("Camera fit overridden or clamped.")
    result["applied"] = True
