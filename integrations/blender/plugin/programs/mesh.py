# SPDX-License-Identifier: GPL-3.0-or-later
"""Transfer large indexed meshes without JSON vertices or per-element RNA calls."""
import os
import zipfile
import bpy
import numpy as np

path = PARAMS["path"]
with zipfile.ZipFile(path) as archive:
    if sum(f.file_size for f in archive.infolist()) > 512*1024**2:
        raise ValueError("Mesh archive exceeds 512 MiB expanded.")
with np.load(path, allow_pickle=False) as arrays:
    xyz = np.ascontiguousarray(arrays["positions"], dtype=np.float32)
    indices = arrays["face_vertices"]
    sizes = arrays["face_sizes"]
if xyz.ndim != 2 or xyz.shape[1] != 3 or not xyz.size or not np.isfinite(xyz).all():
    raise ValueError("Expected finite positions [N,3].")
if any(a.ndim != 1 or a.dtype.kind not in "iu" or not a.size for a in (indices, sizes)):
    raise ValueError("Expected flat integer face_vertices and face_sizes.")
if sizes.min() < 3 or sizes.max() > indices.size or sizes.sum(dtype=np.int64) != indices.size:
    raise ValueError("Invalid polygon sizes.")
if indices.min() < 0 or indices.max() >= len(xyz):
    raise ValueError("Vertex index out of bounds.")
mesh = bpy.data.meshes.new(os.path.splitext(os.path.basename(path))[0])
try:
    mesh.vertices.add(len(xyz))
    mesh.vertices.foreach_set("co", xyz.ravel())
    mesh.loops.add(len(indices))
    mesh.loops.foreach_set("vertex_index", np.ascontiguousarray(indices, dtype=np.int32))
    mesh.polygons.add(len(sizes))
    starts = np.zeros(len(sizes), dtype=np.int32)
    np.cumsum(sizes[:-1], out=starts[1:])
    mesh.polygons.foreach_set("loop_start", starts)
    mesh.update(calc_edges=True)
    if mesh.validate():
        raise ValueError("Invalid topology; clean the source mesh.")
    obj = bpy.data.objects.new(mesh.name, mesh)
    bpy.context.collection.objects.link(obj)
    result = {"name": obj.name, "vertices": len(mesh.vertices), "faces": len(mesh.polygons)}
except Exception:
    bpy.data.meshes.remove(mesh)
    raise
