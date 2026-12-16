# SPDX-License-Identifier: GPL-3.0-or-later
import bpy
import bmesh
import math
from mathutils import Vector

obj = bpy.context.scene.objects[PARAMS["object"]]
ops = PARAMS["steps"]
if obj.type!="MESH" or obj.mode!="OBJECT" or obj.library or obj.data.library or obj.data.shape_keys:
    raise ValueError("Use a local object-mode mesh without shape keys.")
if obj.data.users>1 and not PARAMS.get("single_user"):
    raise ValueError("Shared mesh: set single_user to edit an independent copy.")
if not isinstance(ops,list) or not 1<=len(ops)<=32:
    raise ValueError("Provide 1–32 BMesh steps.")
bm=bmesh.new()
def counts():
    return dict(vertices=len(bm.verts),edges=len(bm.edges),faces=len(bm.faces))
def elements(seq):
    if "indices" not in step:
        return list(seq)
    seq.ensure_lookup_table()
    ids=list(dict.fromkeys(step["indices"]))
    if not ids or any(type(i)!=int or not 0<=i<len(seq) for i in ids):
        raise ValueError("Invalid element indices for "+op)
    return [seq[i] for i in ids]
try:
    bm.from_mesh(obj.data)
    result=dict(before=counts(),steps=[])
    for step in ops:
        op=step["op"]
        n=int(step.get("segments",1))
        d=float(step.get("distance",.001))
        if not 1<=n<=32 or not math.isfinite(d) or d<0:
            raise ValueError("Invalid distance or segments.")
        if op=="merge":
            bmesh.ops.remove_doubles(bm,verts=elements(bm.verts),dist=d)
        elif op=="normals":
            bmesh.ops.recalc_face_normals(bm,faces=elements(bm.faces))
        elif op=="triangulate":
            bmesh.ops.triangulate(bm,faces=elements(bm.faces))
        elif op=="inset":
            bmesh.ops.inset_region(bm,faces=elements(bm.faces),thickness=d)
        elif op=="extrude":
            geom=bmesh.ops.extrude_face_region(bm,geom=elements(bm.faces))["geom"]
            bmesh.ops.translate(bm,verts=[v for v in geom if isinstance(v,bmesh.types.BMVert)],vec=Vector(step["vector"]))
        elif op in ("bevel","subdivide"):
            edges=elements(bm.edges)
            if len(edges)*(n+1)**2>4000000:
                raise ValueError("Reduce selection or segments.")
            if op=="bevel":
                bmesh.ops.bevel(bm,geom=edges,offset=d,segments=n,affect="EDGES")
            else:
                bmesh.ops.subdivide_edges(bm,edges=edges,cuts=n,use_grid_fill=True)
        else:
            raise ValueError("Unknown BMesh operation: "+op)
        bm.normal_update()
        result["steps"].append(dict(op=op,**counts()))
    if obj.data.users>1:
        obj.data=obj.data.copy()
    bm.to_mesh(obj.data)
    obj.data.update()
    result["after"]=counts()
finally:
    bm.free()
