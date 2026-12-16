# SPDX-License-Identifier: GPL-3.0-or-later
"""Sample evaluated motion. Rates are per second, in Blender units and radians."""
import math
import time
from collections import Counter
import bpy
from mathutils import Vector

P = PARAMS
s = bpy.context.scene
start,end,step = int(P.get("start",s.frame_start)),int(P.get("end",s.frame_end)),int(P.get("step",1))
names = list(dict.fromkeys(P.get("objects") or []))
if step<1 or start>end or math.ceil((end-start)/step)>=2000 or not 1<=len(names)<=32:
    raise ValueError("Provide 1–32 objects and up to 2000 samples with positive step.")
obs = [s.objects[n] for n in names]
frames = list(range(start,end+1,step))
if frames[-1]!=end:
    frames.append(end)
fps = s.render.fps/s.render.fps_base
floor = float(P.get("ground_z",0))
feet = P.get("feet",[])
if len(feet)>32:
    raise ValueError("Up to 32 contact markers.")
ground_tol = float(P.get("ground_tolerance",.015))
limits = {k:float(P.get(k,v)) for k,v in dict(max_speed=100,max_acceleration=250,
          max_turn=12,max_slip=.05,budget_s=30).items()}
if not all(math.isfinite(x) and x>=0 for x in (*limits.values(),ground_tol)) or not 0<limits["budget_s"]<=300:
    raise ValueError("Use finite nonnegative thresholds and budget_s in (0,300].")
events,counts,previous,peaks,skipped = [],Counter(),{},{},set()
sampled = []


def flag(kind,name,frame,**info):
    counts[kind]+=1
    if len(events)<128:
        events.append(dict(code=kind,object=name,frame=frame,**info))


def off_screen(points,projection):
    # Test homogeneous planes before dividing by w: corners behind the
    # camera would otherwise flip sides and mask a complete exit.
    clip = [projection @ v.to_4d() for v in points]
    return any(all(sign*p[i]>p.w for p in clip) for i in range(3) for sign in (-1,1))


def interpolation(o):
    anim = o.animation_data
    if not anim or not anim.action or not anim.action_slot:
        return
    for layer in anim.action.layers:
        for strip in layer.strips:
            bag = strip.channelbag(anim.action_slot)
            if not bag:
                continue
            for c in bag.fcurves:
                if c.mute or not c.data_path.endswith(("location","rotation_euler","rotation_quaternion","scale")):
                    continue
                prev = None
                for k in c.keyframe_points:
                    if prev and start<=k.co.x<=end:
                        if prev.interpolation=="CONSTANT" and abs(prev.co.y-k.co.y)>1e-5:
                            flag("stepped_key",o.name,k.co.x,path=c.data_path,index=c.array_index)
                        elif prev.interpolation=="BEZIER":
                            low,high = sorted((prev.co.y,k.co.y))
                            margin = max(1e-5,(high-low)*.25)
                            if any(y<low-margin or y>high+margin for y in (prev.handle_right.y,k.handle_left.y)):
                                flag("possible_overshoot",o.name,k.co.x,path=c.data_path,index=c.array_index)
                    prev = k


old,sub,camera = s.frame_current,s.frame_subframe,s.camera
began=time.monotonic()
collision = compile(JOB,"<motion contacts>","exec") if P.get("collisions") else None
meshes=[o.name for o in obs if o.type=="MESH"]
for o in obs:
    interpolation(o)
try:
    for f in frames:
        if time.monotonic()-began>limits["budget_s"]:
            skipped.add("time budget")
            break
        s.frame_set(f)
        if s.frame_current!=f:
            raise ValueError("Frame outside Blender range.")
        graph=bpy.context.evaluated_depsgraph_get()
        cam=s.camera.evaluated_get(graph) if s.camera else None
        projection=None
        if P.get("camera",True) and cam and cam.data.type in ("PERSP","ORTHO"):
            r=s.render
            projection=cam.calc_matrix_camera(graph,x=r.resolution_x,y=r.resolution_y,
                       scale_x=r.pixel_aspect_x,scale_y=r.pixel_aspect_y) @ cam.matrix_world.normalized().inverted()
        for o in obs:
            ev=o.evaluated_get(graph)
            m=ev.matrix_world
            pos,rot=m.translation.copy(),m.to_quaternion()
            points=[m @ Vector(v) for v in ev.bound_box] if ev.type=="MESH" else [pos]
            if "ground_z" in P and ev.type=="MESH" and min(v.z for v in points)<floor-ground_tol:
                # Confirm the conservative bounding box test on actual vertices.
                if len(ev.data.vertices)>2000000:
                    skipped.add("ground vertex budget: "+o.name)
                elif ev.data.vertices:
                    import numpy as np
                    xyz=np.empty(3*len(ev.data.vertices),np.float32)
                    ev.data.vertices.foreach_get("co",xyz)
                    depth=floor-float((xyz.reshape(-1,3)@np.asarray(m)[2,:3]).min()+m[2][3])
                    if depth>ground_tol:
                        flag("below_ground",o.name,f,depth=depth)
            hidden=ev.hide_render or (ev.type=="MESH" and not ev.data.vertices)
            if P.get("camera",True) and ev.type=="MESH":
                if projection is None:
                    skipped.add("unsupported or missing camera")
                elif off_screen(points,projection):
                    hidden=True
                    flag("outside_camera",o.name,f)
            peak=peaks.setdefault(o.name,dict(speed=0.,acceleration=0.,turn=0.))
            velocity=None
            dt=None
            if o.name in previous:
                pf,last,q,v,interval,was_hidden=previous[o.name]
                dt=(f-pf)/fps
                velocity=(pos-last)/dt
                rates=dict(speed=velocity.length,turn=2*math.acos(min(1.,abs(rot.dot(q))))/dt)
                if v is not None:
                    rates["acceleration"]=(velocity-v).length*2/(dt+interval)
                for k,x in rates.items():
                    peak[k]=max(peak[k],x)
                    if x>limits["max_"+k]:
                        flag(k,o.name,pf if k=="acceleration" else f,value=x,limit=limits["max_"+k])
                if hidden!=was_hidden:
                    flag("disappeared" if hidden else "reappeared",o.name,f)
            previous[o.name]=(f,pos,rot,velocity,dt,hidden)
        for i,foot in enumerate(feet):
            ev=s.objects[foot["object"]].evaluated_get(graph)
            p=ev.matrix_world @ ev.pose.bones[foot["bone"]].tail if "bone" in foot else ev.matrix_world.translation.copy()
            if i in previous:
                pf,last=previous[i]
                speed=(p-last).xy.length*fps/(f-pf)
                if max(abs(last.z-floor),abs(p.z-floor))<=ground_tol and speed>limits["max_slip"]:
                    flag("foot_slip",ev.name,f,bone=foot.get("bone"),speed=speed)
            previous[i]=(f,p)
        if collision and meshes:
            scope={"PARAMS":dict(objects=meshes,against=P.get("against",[]),samples=P.get("samples",32),
                      ignore_same_hierarchy=P.get("ignore_same_hierarchy",False))}
            exec(collision,scope)
            contacts=scope["result"]
            scope.clear()
            skipped.update(contacts["skipped"])
            if contacts["truncated"]:
                skipped.add("collision pair budget")
            for pair in contacts["pairs"]:
                if pair["classification"] in ("penetration","possible_containment","ambiguous"):
                    flag("collision",pair["objects"][0],f,other=pair["objects"][1],
                         classification=pair["classification"],depth=pair["interior_depth"])
        sampled.append(f)
finally:
    s.frame_set(old,subframe=sub)
    if s.camera!=camera:
        s.camera=camera
result=dict(sampled=sampled,fps=fps,peaks=peaks,counts=dict(counts),events=events,
            truncated=sum(counts.values())>len(events),skipped=sorted(skipped),
            complete=not skipped and len(frames)==len(sampled),elapsed_s=time.monotonic()-began)
