# SPDX-License-Identifier: GPL-3.0-or-later
"""Local image registration against a known scene. Pixels are top-left origin."""
import bpy
import numpy as np
import os
import tempfile
import time
from mathutils import Matrix, Vector

scene=bpy.context.scene
cam=scene.camera
P=PARAMS
if not cam or cam.data.type!="PERSP":
    raise ValueError("Select a perspective camera.")
r=scene.render
iterations=int(P.get("iterations",3))
size=int(P.get("size",384))
if not 1<=iterations<=8 or not 128<=size<=768:
    raise ValueError("Use 1–8 iterations and a preview size of 128–768.")
optimize=P["operation"]=="optimize"
if optimize or P.get("apply"):
    if cam.parent or cam.constraints or cam.animation_data or cam.data.animation_data or cam.library or cam.data.library or cam.data.users>1:
        raise ValueError("Use an independent, local static camera.")
if optimize and (r.use_border or (r.use_sequencer and getattr(scene.sequence_editor,"strips",None))):
    raise ValueError("Disable render borders and the sequencer for camera optimization.")
scale=size/max(r.resolution_x,r.resolution_y)
w,h=round(r.resolution_x*scale),round(r.resolution_y*scale)
if min(w,h)<48:
    raise ValueError("Increase size for this aspect ratio.")

def load(path):
    im=bpy.data.images.load(path,check_existing=False)
    try:
        if not min(im.size) or abs(im.size[0]/im.size[1]*h/w-1)>.035:
            raise ValueError("Match the reference and render aspect ratios to the scene.")
        im.scale(w,h)
        px=np.empty(w*h*4,np.float32)
        im.pixels.foreach_get(px)
        return px.reshape(h,w,4)[::-1,:,:3].copy()
    finally:
        bpy.data.images.remove(im)

def luminance(rgb):
    return np.sqrt(np.maximum(0,rgb @ [.2126,.7152,.0722]))

target=load(P["reference"])
ref=luminance(target)
if ref.std()<1e-5 and (not optimize or P.get("camera",True)):
    raise ValueError("Reference has insufficient contrast for registration.")

def correspondences(image):
    src=luminance(image)
    spectrum=np.fft.rfft2(ref-ref.mean())*np.fft.rfft2(src-src.mean()).conj()
    phase=np.fft.irfft2(spectrum/np.maximum(np.abs(spectrum),1e-9),s=(h,w),axes=(-2,-1))
    sy,sx=np.unravel_index(phase.argmax(),phase.shape)
    sx,sy=int(sx if sx<w/2 else sx-w),int(sy if sy<h/2 else sy-h)
    if phase.max()<.035 or abs(sx)>w*.35 or abs(sy)>h*.35:
        sx,sy=0,0
    corners=np.array(cam.data.view_frame(scene=scene))
    uv=corners[:,:2]/-corners[:,2:]
    lo,span=uv.min(0),np.ptp(uv,axis=0)
    world=cam.matrix_world.normalized()
    graph=bpy.context.evaluated_depsgraph_get()
    points=[]
    # One feature per tile prevents a single textured region dominating the solve.
    gy,gx=np.gradient(src)
    strength=gx*gx+gy*gy
    block=max(8,max(w,h)//20)
    patches=np.lib.stride_tricks.sliding_window_view(ref,(9,9))
    for j in range(5,h-5,block):
        for i in range(5,w-5,block):
            tile=strength[j:min(h-5,j+block),i:min(w-5,i+block)]
            y,x=np.unravel_index(tile.argmax(),tile.shape)
            y,x=int(y+j),int(x+i)
            patch=src[y-4:y+5,x-4:x+5]
            if patch.std()<.015:
                continue
            a,b=x+sx-4,y+sy-4
            left,top=max(0,a-10),max(0,b-10)
            if a+11<=left or b+11<=top:
                continue
            region=patches[top:b+11,left:a+11]
            if not region.size:
                continue
            centered=region-region.mean((2,3),keepdims=True)
            scores=(centered*(patch-patch.mean())).mean((2,3))/(np.sqrt((centered**2).mean((2,3)))*patch.std()+1e-9)
            dy,dx=np.unravel_index(scores.argmax(),scores.shape)
            if scores[dy,dx]<.80:
                continue
            ray=world.to_3x3()@Vector((*tuple(lo+span*[(x+.5)/w,1-(y+.5)/h]),-1))
            hit,pos,*_=scene.ray_cast(graph,world.translation,ray.normalized(),distance=cam.data.clip_end)
            if hit:
                points.append([*pos,float(left+dx+4.5),float(top+dy+4.5)])
    if len(points)<6:
        raise ValueError("Too few surface matches. Improve the initial view or use explicit solve points.")
    return np.asarray(points)

def fit(image):
    pairs=correspondences(image)
    total=len(pairs)
    for _ in range(4):
        scope={"PARAMS":dict(points=pairs,width=w,height=h,solve_lens=P.get("solve_lens",False))}
        exec(JOB,scope)
        answer=scope["result"]
        err=np.array(answer["errors_px"])
        keep=err<=max(1.25,2.5*np.median(err))
        if keep.all() or keep.sum()<max(6,total*.4):
            break
        pairs=pairs[keep]
    answer.pop("errors_px")
    answer.update(matches=total,inliers=len(err),size=[w,h])
    return answer

def set_pose(matrix,lens):
    cam.matrix_world=Matrix(matrix)
    cam.data.lens=lens
    bpy.context.view_layer.update()
    if not np.allclose(cam.matrix_world,matrix,atol=1e-5) or abs(cam.data.lens-lens)>.001:
        raise ValueError("Camera pose was overridden.")

def render(path):
    r.filepath=path
    status=bpy.ops.render.render(write_still=True,scene=scene.name)
    if "FINISHED" not in status:
        raise RuntimeError("Preview failed.")
    return load(path)

def variables():
    """Whitelisted RNA controls. Each trial changes just one variable."""
    groups=P.get("tune",[])
    if not isinstance(groups,list) or set(groups)-{"lights","colors","shadows","materials","dof","composition"}:
        raise ValueError("tune: lights, colors, shadows, materials, dof, composition.")
    if "composition" in groups:
        for key in ("shift_x","shift_y"):
            yield "camera."+key,cam.data,key,.04,-2.,2.
        yield "camera.lens",cam.data,"lens",cam.data.lens*.08,1.,5000.
    if "dof" in groups:
        dof=cam.data.dof
        yield "camera.dof",dof,"use_dof",None,0,1
        if not dof.focus_object:
            yield "camera.focus",dof,"focus_distance",max(.1,dof.focus_distance*.2),.001,1e6
        yield "camera.fstop",dof,"aperture_fstop",max(.2,dof.aperture_fstop*.3),.1,128.
    if set(groups)&{"lights","colors","shadows"}:
        lights=[scene.objects[n] for n in P["lights"]] if "lights" in P else [o for o in scene.objects if o.type=="LIGHT" and not o.hide_render]
        seen=set()
        for o in lights:
            light=o.data
            if o.type!="LIGHT" or light.library or light.animation_data or light in seen:
                continue
            seen.add(light)
            if "lights" in groups:
                yield o.name+".energy",light,"energy",max(.1,light.energy*.35),0.,1e9
            if "colors" in groups:
                yield o.name+".color",light,"color",.12,0.,1.
            if "shadows" in groups:
                attr={"SUN":"angle","AREA":"size"}.get(light.type,"shadow_soft_size")
                yield o.name+"."+attr,light,attr,max(.02,getattr(light,attr)*.5),0.,1e5
                yield o.name+".shadow",light,"use_shadow",None,0,1
    if "materials" in groups:
        materials=[bpy.data.materials[n] for n in P["materials"]] if "materials" in P else bpy.data.materials
        for mat in materials:
            if mat.library or mat.animation_data or not mat.users:
                continue
            if r.engine=="BLENDER_WORKBENCH" or not mat.node_tree:
                yield mat.name+".diffuse",mat,"diffuse_color",.12,0.,1.
            elif not mat.node_tree.animation_data:
                for node in mat.node_tree.nodes:
                    if node.type=="BSDF_PRINCIPLED":
                        for key in ("Base Color","Roughness","Metallic"):
                            socket=node.inputs[key]
                            if not socket.is_linked:
                                yield mat.name+"/"+node.name+"/"+key,socket,"default_value",.15,0.,1.

def read_control(obj,key):
    value=getattr(obj,key)
    return value if isinstance(value,(bool,float,int)) else list(value)

def apply_controls(best):
    for label,obj,key,*_ in controls:
        if label in best:
            setattr(obj,key,best[label])
            if not np.allclose(read_control(obj,key),best[label],atol=1e-5):
                raise ValueError("Overridden control: "+label)

def search(folder):
    path=os.path.join(folder,"trial.png")
    started=time.monotonic()
    budget=float(P.get("budget_s",90))
    limit=int(P.get("max_renders",12 if controls else iterations+3))
    if not .1<=budget<=1800 or not 1<=limit<=64:
        raise ValueError("Use budget_s 0.1–1800 and max_renders 1–64.")
    per_render=r.resolution_x*r.resolution_y*samples
    pixel_cap=int(P.get("max_pixel_samples",per_render*limit))
    if pixel_cap<per_render:
        raise ValueError("max_pixel_samples must allow the initial preview: "+str(per_render))
    limit=min(limit,pixel_cap//per_render)
    current=render(path)
    score=float(np.abs(current-target).mean())
    report=dict(initial_mae=score,mae=score,trials=[],applied=False,controls={},exposure=scene.view_settings.exposure,
                matrix_world=[list(row) for row in cam.matrix_world],lens_mm=cam.data.lens)
    def available():
        if report["mae"]<=float(P.get("target_mae",.001)):
            report["stopped"]="target_mae"
        elif len(report["trials"])+1>=limit:
            report["stopped"]="max_renders"
        elif time.monotonic()-started>=budget:
            report["stopped"]="budget_s"
        else:
            return True
        return False
    for _ in range(iterations if P.get("camera",True) else 0):
        if not available():
            break
        try:
            proposed=fit(current)
        except ValueError as exc:
            report["camera_stop"]=str(exc)
            break
        if proposed["rmse_px"]>float(P.get("max_error",4)):
            report["camera_stop"]="Too many inconsistent feature matches."
            break
        if not available():
            break
        set_pose(proposed["matrix_world"],proposed["lens_mm"])
        trial=render(path)
        error=float(np.abs(trial-target).mean())
        report["trials"].append(dict(mae=error,matches=proposed["inliers"],rmse_px=proposed["rmse_px"]))
        if error>=score:
            break
        score,current=error,trial
        report.update(mae=score,matrix_world=proposed["matrix_world"],lens_mm=proposed["lens_mm"])
    set_pose(report["matrix_world"],report["lens_mm"])
    if P.get("exposure") and available():
        # A display transform is nonlinear: accept a correction only after rendering it.
        delta=float(np.clip(np.log2((target.mean()+1e-6)/(current.mean()+1e-6)),-2,2))
        if abs(delta)>.01:
            for factor in (1.,.5):
                if not available():
                    break
                scene.view_settings.exposure=report["exposure"]+factor*delta
                error=float(np.abs(render(path)-target).mean())
                report["trials"].append(dict(mae=error,exposure=scene.view_settings.exposure))
                if error<score:
                    report.update(mae=error,exposure=scene.view_settings.exposure)
                    break
        scene.view_settings.exposure=report["exposure"]
    # Coordinate descent with a progressively smaller step. Keep the best
    # measured setting in the scene between controls, even after a worse trial.
    for level in range(iterations):
        if not controls or not available():
            break
        for label,obj,key,step,lo,hi in controls:
            if not available():
                break
            base=best=read_control(obj,key)
            candidates=[]
            if step is None:
                candidates=[not base]
            else:
                for channel in (range(3) if isinstance(base,list) else [None]):
                    for sign in (-1,1):
                        value=base[channel] if channel is not None else base
                        change=min(hi,max(lo,value+sign*step/(2**level)))
                        if change==value:
                            continue
                        trial=change
                        if channel is not None:
                            trial=base.copy()
                            trial[channel]=change
                        candidates.append(trial)
            for candidate in candidates:
                if not available():
                    break
                setattr(obj,key,candidate)
                error=float(np.abs(render(path)-target).mean())
                actual=read_control(obj,key)
                report["trials"].append(dict(control=label,value=actual,mae=error))
                if error<report["mae"]:
                    best=actual
                    report["mae"]=error
                    report["controls"][label]=actual
            setattr(obj,key,best)
    report.update(renders=1+len(report["trials"]),elapsed_s=time.monotonic()-started,
                  lens_mm=cam.data.lens,available_controls=len(controls),
                  reserved_pixel_samples=per_render*(1+len(report["trials"])))
    return report

if not optimize:
    result=fit(load(P["render"]))
    if P.get("apply"):
        if result["rmse_px"]>float(P.get("max_error",4)):
            raise ValueError("Too much reprojection error. Inspect the proposal first.")
        set_pose(result["matrix_world"],result["lens_mm"])
        result["applied"]=True
else:
    import itertools
    controls=list(itertools.islice(variables(),64))
    originals=[(obj,key,read_control(obj,key)) for _,obj,key,*_ in controls]
    old=cam.matrix_world.copy(),cam.data.lens
    im=r.image_settings
    saved=[(r,"filepath"),(r,"resolution_percentage"),(im,"file_format"),(im,"color_mode"),
           (im,"color_depth"),(r,"resolution_x"),(r,"resolution_y")]
    if P.get("exposure"):
        saved.append((scene.view_settings,"exposure"))
    if hasattr(im,"media_type"):
        saved.insert(2,(im,"media_type"))
    if r.engine=="BLENDER_WORKBENCH":
        saved.append((scene.display,"render_aa"))
    if hasattr(scene,"cycles"):
        saved.append((scene.cycles,"samples"))
    if hasattr(scene,"eevee") and hasattr(scene.eevee,"taa_render_samples"):
        saved.append((scene.eevee,"taa_render_samples"))
    saved.append((im,"compression"))
    if r.engine=="CYCLES" and hasattr(r,"use_persistent_data"):
        saved.append((r,"use_persistent_data"))
    restore=[(obj,k,getattr(obj,k)) for obj,k in saved]
    try:
        r.resolution_percentage=100
        r.resolution_x,r.resolution_y=w,h
        if hasattr(im,"media_type"):
            im.media_type="IMAGE"
        im.file_format="PNG"
        im.color_mode="RGBA"
        # Lossless scratch files are immediately consumed and deleted.
        im.compression=0
        if r.engine=="CYCLES" and hasattr(r,"use_persistent_data"):
            r.use_persistent_data=True
        samples=int(P.get("samples",8))
        if not 1<=samples<=64:
            raise ValueError("Use 1–64 samples per preview.")
        if r.engine=="BLENDER_WORKBENCH" and scene.display.render_aa.isdigit() and int(scene.display.render_aa)>samples:
            scene.display.render_aa=next((str(n) for n in (32,16,11,8,5) if n<=samples),"OFF")
        if hasattr(scene,"cycles"):
            scene.cycles.samples=min(samples,scene.cycles.samples)
        if hasattr(scene,"eevee") and hasattr(scene.eevee,"taa_render_samples"):
            scene.eevee.taa_render_samples=samples
        with tempfile.TemporaryDirectory() as folder:
            result=search(folder)
    finally:
        for obj,k,value in restore+originals:
            setattr(obj,k,value)
        set_pose(*old)
    if P.get("apply") and result["mae"]<result["initial_mae"]:
        set_pose(result["matrix_world"],result["lens_mm"])
        if P.get("exposure"):
            scene.view_settings.exposure=result["exposure"]
        apply_controls(result["controls"])
        result["applied"]=True
