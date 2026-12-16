# SPDX-License-Identifier: GPL-3.0-or-later
import bpy
import hashlib
import numpy as np

def properties(item):
    row = {}
    for prop in item.bl_rna.properties:
        key = prop.identifier
        if key in {"name","name_full","rna_type","users","session_uid","is_updated","is_updated_data","is_evaluated","original","is_runtime_data","is_missing"}:
            continue
        if key=="pixels" or prop.type == "COLLECTION" or prop.is_readonly and prop.type != "POINTER":
            continue
        value = getattr(item,key,None)
        if isinstance(value,bpy.types.ID):
            row[key] = value.name_full
        elif isinstance(value,(bool,str,int,float)):
            row[key] = value
        elif getattr(prop,"is_array",False) and value is not None and len(value)<=32:
            row[key] = np.asarray(value).tolist()
    return row

def inventory():
    rows = {}
    for prop in bpy.data.bl_rna.properties:
        if prop.type != "COLLECTION" or prop.identifier in {"all_ids","screens","workspaces","window_managers"}:
            continue
        for item in getattr(bpy.data,prop.identifier):
            if not isinstance(item,bpy.types.ID) or isinstance(item,bpy.types.Image) and item.type in {"RENDER_RESULT","COMPOSITING"}:
                continue
            row = properties(item)
            if isinstance(item,bpy.types.Mesh):
                digest = hashlib.sha256()
                for values,key,n,dtype in [(item.vertices,"co",3,np.float32),(item.edges,"vertices",2,np.int32),
                                           (item.loops,"vertex_index",1,np.int32),(item.polygons,"material_index",1,np.int32)]:
                    buf = np.empty(n*len(values),dtype)
                    values.foreach_get(key,buf)
                    digest.update(buf)
                row.update(geometry=digest.hexdigest(),vertices=len(item.vertices),faces=len(item.polygons),
                           materials=[m.name_full if m else None for m in item.materials])
            if isinstance(item,bpy.types.Object):
                row["modifiers"] = [(m.name,m.type,properties(m)) for m in item.modifiers]
                row["collections"] = sorted(c.name_full for c in item.users_collection)
            tree = item if isinstance(item,bpy.types.NodeTree) else getattr(item,"node_tree",None)
            if tree:
                row["nodes"] = {n.name:[n.bl_idname,properties(n),[properties(s).get("default_value") for s in n.inputs]] for n in tree.nodes}
                row["links"] = sorted((l.from_node.name,l.from_socket.identifier,l.to_node.name,l.to_socket.identifier) for l in tree.links)
            rows[prop.identifier+"/"+item.name_full] = row
    return rows
