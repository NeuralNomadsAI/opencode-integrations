# SPDX-License-Identifier: GPL-3.0-or-later
"""Calibrated perspective pose refinement in Blender camera coordinates."""
import bpy
import numpy as np
from mathutils import Matrix

scene = bpy.context.scene
cam = scene.camera
if not cam or cam.data.type != "PERSP":
    raise ValueError("An active perspective camera is required.")
p = np.asarray(PARAMS["points"],float)
if p.ndim != 2 or p.shape[1]!=5 or not 6 <= len(p)<=2048 or not np.isfinite(p).all():
    raise ValueError("Give 6–2048 finite world XYZ and reference pixel XY pairs.")
xyz,uv = p[:,:3],p[:,3:]
r = scene.render
size = np.array([PARAMS.get("width",r.resolution_x*r.resolution_percentage/100),
                 PARAMS.get("height",r.resolution_y*r.resolution_percentage/100)])
if min(size)<=0 or np.linalg.matrix_rank(xyz-xyz.mean(0))<2:
    raise ValueError("Invalid reference size or collinear landmarks.")
frame = np.array(cam.data.view_frame(scene=scene))
corners = frame[:,:2]/-frame[:,2:]
span = np.ptp(corners,axis=0)
center = corners.mean(0)
base = np.asarray(cam.matrix_world.normalized().inverted())
lens = cam.data.lens
vary = PARAMS.get("solve_lens",True)

def rotation(v):
    theta = np.linalg.norm(v)
    x,y,z = v/max(theta,1e-15)
    k = np.array([[0,-z,y],[z,0,-x],[-y,x,0]])
    return np.eye(3)+np.sin(theta)*k+(1-np.cos(theta))*(k@k)

def project(x):
    rot = rotation(x[:3]) @ base[:3,:3]
    trans = base[:3,3]+x[3:6]
    local = xyz @ rot.T+trans
    depth = -local[:,2:]
    scale = np.exp(x[6]) if vary else 1
    pred = (.5+(local[:,:2]/np.maximum(depth,1e-6)*scale-center)/span*[1,-1])*size
    return (pred-uv).ravel(),rot,trans,lens*scale,depth

x = np.zeros(7 if vary else 6)
error = project(x)[0]
initial = np.linalg.norm(error)/np.sqrt(len(p))
# Recover an independent starting pose for spatial correspondences. Normalize
# world coordinates first so distant scenes don't swamp the homogeneous solve.
if np.linalg.matrix_rank(xyz-xyz.mean(0))==3:
    origin = xyz.mean(0)
    radius = np.linalg.norm(xyz-origin,axis=1).mean()
    homogeneous = np.column_stack(((xyz-origin)/radius,np.ones(len(p))))
    xy = ((uv/size-.5)*[1,-1]*span+center)
    zeros = np.zeros_like(homogeneous)
    design = np.vstack((np.hstack((homogeneous,zeros,xy[:,0:1]*homogeneous)),
                        np.hstack((zeros,homogeneous,xy[:,1:2]*homogeneous))))
    _,singular,vt = np.linalg.svd(design,full_matrices=False)
    proj = vt[-1].reshape(3,4)
    if singular[-2]>1e-8 and abs(np.linalg.det(proj[:,:3]))>1e-12:
        proj *= np.sign(np.linalg.det(proj[:,:3]))/np.linalg.norm(proj[2,:3])
        ratio = np.linalg.norm(proj[:2,:3],axis=1).mean()
        proj[:2] /= ratio
        u,_,v = np.linalg.svd(proj[:,:3])
        rot = u@v
        candidate = np.eye(4)
        candidate[:3,:3] = rot
        candidate[:3,3] = proj[:,3]*radius-rot@origin
        old = base
        base = candidate
        if vary:
            x[6] = np.clip(np.log(ratio),np.log(1/lens),np.log(5000/lens))
        proposed = project(x)[0]
        if proposed@proposed < error@error:
            error = proposed
        else:
            base = old
            x.fill(0)
damping = .001
for i in range(80):
    j = np.stack([(project(x+d)[0]-error)/1e-6 for d in np.eye(len(x))*1e-6],axis=1)
    h = j.T@j
    step = np.linalg.solve(h+damping*np.diag(np.maximum(h.diagonal(),1)),j.T@error)
    trial = x-step
    if vary:
        trial[6] = np.clip(trial[6],np.log(1/lens),np.log(5000/lens))
    residual = project(trial)[0]
    if residual@residual < error@error:
        x,error = trial,residual
        damping = max(1e-10,damping/3)
    else:
        damping *= 5
    if np.linalg.norm(step)<1e-10:
        break
error,rot,trans,focal,depth = project(x)
if depth.min()<=0 or np.linalg.matrix_rank(j)<len(x):
    raise ValueError("Ambiguous pose or landmarks behind camera. Improve initial framing or fix lens.")
world = np.eye(4)
world[:3,:3],world[:3,3] = rot.T,-rot.T@trans
dist = np.linalg.norm(error.reshape(-1,2),axis=1)
result = dict(initial_rmse_px=float(initial),rmse_px=float(np.sqrt(np.mean(dist**2))),
              errors_px=dist.tolist(),lens_mm=float(focal),matrix_world=world.tolist(),applied=False)
if PARAMS.get("apply"):
    if cam.constraints or cam.animation_data or cam.data.animation_data or cam.library or cam.data.library or (vary and cam.data.users>1):
        raise ValueError("Use a local unanimated independent camera.")
    if result["rmse_px"]>float(PARAMS.get("max_error",5)):
        raise ValueError("Reprojection exceeds max_error; inspect the proposal first.")
    cam.matrix_world = Matrix(world)
    if vary:
        cam.data.lens = focal
    bpy.context.view_layer.update()
    if not np.allclose(cam.matrix_world,world,atol=1e-5) or abs(cam.data.lens-focal)>.001:
        raise ValueError("Camera pose or lens was overridden.")
    result["applied"] = True
