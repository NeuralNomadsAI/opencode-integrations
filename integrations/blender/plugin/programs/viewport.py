# SPDX-License-Identifier: GPL-3.0-or-later
"""Workbench orbit preview. Share geometry, never move the document camera."""
import base64
import os
import tempfile

import bpy
from live import pose

source = bpy.context.scene
eye, target, lens = globals().get("VIEW_POSE") or pose(PARAMS)
radius = (eye-target).length
view = bpy.data.scenes.new("OpenCode Workbench")
data = None
camera = None
try:
    for collection in source.collection.children:
        view.collection.children.link(collection)
    for obj in source.collection.objects:
        view.collection.objects.link(obj)
    if PARAMS.get("camera"):
        if not source.camera:
            raise ValueError("No camera. Use the 3D view instead.")
        view.camera = source.camera
    else:
        data = bpy.data.cameras.new("Orbit")
        camera = bpy.data.objects.new("Orbit", data)
        view.collection.objects.link(camera)
        view.camera = camera
        camera.location = eye
        camera.rotation_euler = (target-eye).to_track_quat("-Z", "Y").to_euler()
        data.lens = lens
        data.clip_end = max(1000, radius*10)
        data.clip_start = min(.1, radius*.01)
        if globals().get("BOUNDS"):
            l,r,b,t,ortho,data.clip_start,data.clip_end = BOUNDS
            camera.rotation_euler = BASIS.to_euler()
            data.sensor_fit = "HORIZONTAL"
            if ortho:
                data.type = "ORTHO"
                data.ortho_scale = r-l
            else:
                data.lens = data.sensor_width/(r-l)
            data.shift_x = (l+r)/(2*(r-l))
            data.shift_y = (b+t)/(2*(r-l))
    view.frame_set(source.frame_current)
    r = view.render
    r.engine = "BLENDER_WORKBENCH"
    width,height = globals().get("VIEW_SIZE",(640,400))
    r.resolution_x, r.resolution_y, r.resolution_percentage = width, height, 100
    if PARAMS.get("camera"):
        original = source.render
        ratio = (original.resolution_x * original.pixel_aspect_x) / (original.resolution_y * original.pixel_aspect_y)
        r.resolution_x = max(4, round(640 * min(1, ratio)))
        r.resolution_y = max(4, round(640 / max(1, ratio)))
    r.image_settings.file_format = "PNG"
    r.image_settings.compression = 5
    view.display.render_aa = "FXAA"
    view.display.shading.color_type = "MATERIAL"
    view.display.shading.show_object_outline = True
    with tempfile.TemporaryDirectory() as folder:
        r.filepath = os.path.join(folder, "view.png")
        bpy.ops.render.render(scene=view.name, write_still=True)
        if globals().get("DIRECT"):
            import numpy as np
            image = bpy.data.images.load(r.filepath)
            try:
                image.colorspace_settings.name = "Non-Color"
                raw = np.empty(width*height*4, dtype=np.float32)
                image.pixels.foreach_get(raw)
                pixels = (raw.reshape(height,width,4)[::-1]*255+.5).astype(np.uint8).tobytes()
            finally:
                bpy.data.images.remove(image)
        else:
            with open(r.filepath, "rb") as image:
                result = {"image_base64": base64.b64encode(image.read()).decode("ascii")}
finally:
    bpy.data.scenes.remove(view)
    if camera:
        bpy.data.objects.remove(camera, do_unlink=True)
    if data:
        bpy.data.cameras.remove(data)
