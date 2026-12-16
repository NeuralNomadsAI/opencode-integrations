# SPDX-License-Identifier: GPL-3.0-or-later
"""Reusable layouts, sharing evaluated source data rather than duplicating meshes."""
import bpy
import math
import random
from mathutils import Vector

P=PARAMS
scene=bpy.context.scene
source=scene.objects[P["source"]]
kind=P.get("kind","grid")
count=int(P.get("count",10))
columns=int(P.get("columns",max(1,math.ceil(math.sqrt(max(0,count))))))
spacing=float(P.get("spacing",2))
radius=float(P.get("radius",5))
origin=Vector(P.get("origin",[0,0,0]))
if source.type!="MESH" or not 1<=count<=10000 or not 1<=columns<=10000 or len(origin)!=3:
    raise ValueError("Provide a mesh source, 1–10000 instances and XYZ origin.")
if not all(math.isfinite(x) for x in (*origin,radius,spacing)) or radius<=0 or spacing<0:
    raise ValueError("Invalid layout bounds.")
rng=random.Random(int(P.get("seed",0)))
def position(i):
    a=math.tau*i/count
    if kind=="grid":
        return origin+Vector(((i%columns)*spacing,(i//columns)*spacing,0))
    if kind=="radial":
        return origin+Vector((radius*math.cos(a),radius*math.sin(a),0))
    if kind=="scatter":
        a=rng.random()*math.tau
        r=radius*math.sqrt(rng.random())
        return origin+Vector((r*math.cos(a),r*math.sin(a),0))
    raise ValueError("Use grid, radial or scatter.")

positions=[position(i) for i in range(count)]
result=dict(kind=kind,source=source.name,count=count,preview=[list(v) for v in positions[:12]],applied=False)
if P.get("apply"):
    collection=bpy.data.collections.new(str(P.get("collection","Layout")))
    scene.collection.children.link(collection)
    for pos in positions:
        obj=bpy.data.objects.new(source.name,source.data)
        obj.matrix_world=source.matrix_world.copy()
        obj.location=pos
        collection.objects.link(obj)
    bpy.context.view_layer.update()
    if len(collection.objects)!=count or any((o.matrix_world.translation-pos).length>1e-4 for o,pos in zip(collection.objects,positions)):
        raise ValueError("Generated layout does not match the proposal.")
    result.update(applied=True,collection=collection.name)
