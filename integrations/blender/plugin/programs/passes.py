# SPDX-License-Identifier: GPL-3.0-or-later
"""Runs only in a disposable Blender on a copy. EXR channels are scene-linear."""
import base64
import os
import bpy
import numpy as np
import OpenImageIO as oiio

P = PARAMS
scene = bpy.context.scene
if not scene.camera:
    raise ValueError("Diagnostic passes need an active camera.")
if "frame" in P:
    scene.frame_set(int(P["frame"]))
layer = scene.view_layers[P["layer"]] if P.get("layer") else bpy.context.view_layer
types = {"depth":("z","Depth"),"normal":("normal","Normal"),"object":("object_index","Object Index"),
         "material":("material_index","Material Index"),"ao":("ambient_occlusion","Ambient Occlusion"),
         "motion":("vector","Vector"),"silhouette":("combined","Combined"),"wire":("combined","Combined")}
names = list(dict.fromkeys(P.get("passes",list(types))))
size,samples = int(P.get("size",256)),int(P.get("samples",2))
if not names or set(names)-types.keys() or not 64<=size<=512 or not 1<=samples<=16:
    raise ValueError("Use depth, normal, object, material, ao, motion, silhouette, wire; size 64–512, samples 1–16.")
r = scene.render
r.engine = "CYCLES"
r.use_compositing = r.use_sequencer = r.use_motion_blur = r.use_border = r.use_multiview = False
r.film_transparent = True
scene.cycles.samples = samples
scene.cycles.use_denoising = False
scene.cycles.max_bounces = 1
scene.cycles.device = "CPU"
factor = size/max(r.resolution_x,r.resolution_y)
r.resolution_x,r.resolution_y = max(4,round(r.resolution_x*factor)),max(4,round(r.resolution_y*factor))
r.resolution_percentage = 100
r.image_settings.media_type = "MULTI_LAYER_IMAGE"
r.image_settings.use_exr_interleave = False
r.image_settings.color_depth = "32"
r.use_file_extension = True
r.filepath = os.path.join(os.path.dirname(__file__),"channels.exr")
for v in scene.view_layers:
    v.use = v==layer
layer.material_override = None
for attr in dir(layer):
    if attr.startswith("use_pass_") and attr not in ("use_pass_combined","use_pass_cryptomatte_accurate"):
        setattr(layer,attr,False)
layer.use_pass_combined=True
for name in names:
    setattr(layer,"use_pass_"+types[name][0],True)
labels,unindexed = {},[]
for key,items in (("object",layer.objects),("material",bpy.data.materials)):
    if key not in names:
        continue
    labels[key]={}
    reserved={item.pass_index for item in items if item.library}
    available=(index for index in range(1,32768) if index not in reserved)
    for item in items:
        i=None if item.library else next(available,None)
        if i is None:
            unindexed.append(item.name)
            if not item.library:
                item.pass_index=0
            continue
        item.pass_index=i
        labels[key][i]=item.name


def render():
    if "FINISHED" not in bpy.ops.render.render(write_still=True,scene=scene.name):
        raise RuntimeError("Pass rendering failed.")
    image = oiio.ImageInput.open(r.filepath)
    if not image:
        raise RuntimeError(oiio.geterror())
    try:
        values={}
        j=0
        while image.seek_subimage(j,0):
            channels=image.spec().channelnames
            key=channels[0].removeprefix(layer.name+".").rsplit(".",1)[0]
            if key in {t[1] for t in types.values()}:
                values[key]=image.read_image()
            j+=1
        return values
    finally:
        image.close()


buffers=render() if set(names)-{"wire"} else {}
if "wire" in names:
    mat=bpy.data.materials.new("Diagnostic wire")
    mat.use_nodes=True
    nodes=mat.node_tree.nodes
    nodes.clear()
    wire=nodes.new("ShaderNodeWireframe")
    wire.use_pixel_size=True
    wire.inputs["Size"].default_value=1
    emission=nodes.new("ShaderNodeEmission")
    out=nodes.new("ShaderNodeOutputMaterial")
    mat.node_tree.links.new(wire.outputs[0],emission.inputs[0])
    mat.node_tree.links.new(emission.outputs[0],out.inputs[0])
    layer.material_override=mat
    buffers["wire"]=render()["Combined"]


def color(ids):
    # Odd multiplier permutes 24-bit values: distinct colors even beyond 256 IDs.
    packed=ids[...,None].astype(np.int64)*0x9E3779
    return ((packed >> np.array([16,8,0])) & 255)/255.


tiles,stats=[],{}
for name in names:
    raw=buffers["wire" if name=="wire" else types[name][1]]
    scalar=raw[:,:,0]
    meta={}
    if name=="depth":
        mask=(scalar>0)&(scalar<1e9)&np.isfinite(scalar)
        img=np.zeros_like(scalar)
        if mask.any():
            near,far=float(scalar[mask].min()),float(scalar[mask].max())
            img[mask]=1-.9*(scalar[mask]-near)/max(far-near,1e-6)
            meta.update(near=near,far=far)
    elif name in labels:
        ids=np.rint(scalar).astype(np.int32)
        img=color(ids)
        visible=[int(x) for x in np.unique(ids) if x]
        meta["legend"]=[dict(id=i,name=labels[name].get(i),rgb=np.rint(color(np.asarray(i))*255).astype(int).tolist()) for i in visible[:128]]
        meta["truncated"]=len(visible)>128
    elif name=="normal":
        img=(raw[:,:,:3]+1)*.5
        img[np.linalg.norm(raw[:,:,:3],axis=2)<.01]=0
    elif name=="motion":
        length=np.linalg.norm(raw[:,:,:2],axis=2)
        peak=max(.001,float(length.max()))
        meta.update(max_pixels=float(length.max()))
        img=np.dstack((.5+.5*raw[:,:,:2]/peak,length/peak))
        img[length<1e-5]=0
    elif name=="silhouette":
        img=raw[:,:,3]
    else:
        img=raw[:,:,:3]
    if img.ndim==2:
        img=np.repeat(img[:,:,None],3,axis=2)
    tile=np.rint(np.clip(np.nan_to_num(img),0,1)*255).astype(np.uint8)
    meta["nonzero_pixels"]=int(np.any(tile!=0,axis=2).sum())
    stats[name]=meta
    tiles.append(tile)

h,w=tiles[0].shape[:2]
columns=min(3,len(names))
sheet=np.zeros((((len(names)+columns-1)//columns)*(h+2),columns*(w+2),3),np.uint8)
for i,tile in enumerate(tiles):
    y,x=(i//columns)*(h+2),(i%columns)*(w+2)
    sheet[y:y+h,x:x+w]=tile
path=os.path.join(os.path.dirname(__file__),"passes.png")
out=oiio.ImageOutput.create(path)
if not out.open(path,oiio.ImageSpec(sheet.shape[1],sheet.shape[0],3,oiio.UINT8)):
    raise RuntimeError(out.geterror())
try:
    if not out.write_image(sheet):
        raise RuntimeError(out.geterror())
finally:
    out.close()
with open(path,"rb") as file:
    result=dict(image_base64=base64.b64encode(file.read()).decode("ascii"),frame=scene.frame_current,
                layer=layer.name,order=names,columns=columns,tile=[w,h],stats=stats,
                unindexed=unindexed[:32],engine="Cycles CPU",samples=samples)
