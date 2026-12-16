# SPDX-License-Identifier: GPL-3.0-or-later
"""Blender 5.3 viewport. Keep RNA overrides local to the draw on the main thread."""
from contextlib import contextmanager

import bpy
import gpu
import numpy as np
from mathutils import Matrix, Vector


@contextmanager
def view_context():
    c = bpy.context
    area = next(a for a in c.screen.areas if a.type == "VIEW_3D")
    region = next(r for r in area.regions if r.type == "WINDOW")
    with c.temp_override(window=c.window, area=area, region=region):
        yield c


@contextmanager
def temporary_view():
    with view_context() as c:
        v = c.region_data
        if c.space_data.lock_camera or v.lock_rotation or c.space_data.region_quadviews or c.mode != "OBJECT":
            yield None
            return None
        old = v.view_perspective, v.view_location.copy(), v.view_rotation.copy(), v.view_distance
        try:
            v.view_perspective = "PERSP"
            yield v
        finally:
            v.view_perspective, v.view_location, v.view_rotation, v.view_distance = old


def selection_center():
    with temporary_view() as v:
        if v and "FINISHED" in bpy.ops.view3d.view_selected():
            return v.view_location.copy()


def orbit(direction, yaw):
    with temporary_view() as v:
        if not v:
            return None
        # Only horizontal orbit has a stable world axis without a window redraw.
        # RegionView3D.update() can crash a background Blender 5.3.
        v.view_rotation = (-direction).to_track_quat("-Z","Y")
        status = bpy.ops.view3d.view_orbit(type="ORBITRIGHT" if yaw>0 else "ORBITLEFT",angle=abs(yaw))
        if "FINISHED" not in status:
            return None
        return v.view_rotation @ Vector((0,0,1))


def projection(bounds, lens):
    l, r, b, t, ortho, near, far = bounds or (-18/lens,18/lens,-11.25/lens,11.25/lens,False,.01,10000)
    if ortho:
        return Matrix(((2/(r-l),0,0,-(r+l)/(r-l)), (0,2/(t-b),0,-(t+b)/(t-b)),
                       (0,0,-2/(far-near),-(far+near)/(far-near)), (0,0,0,1)))
    return Matrix(((2/(r-l),0,(r+l)/(r-l),0), (0,2/(t-b),(t+b)/(t-b),0),
                   (0,0,-(far+near)/(far-near),-2*near*far/(far-near)), (0,0,-1,0)))


class NativeView:
    def __init__(self):
        gpu.init()
        self.buffer = None

    def close(self):
        if self.buffer is not None:
            self.buffer.free()
            self.buffer = None

    def draw(self, live, eye, target, lens):
        w, h = live.width, live.height
        if self.buffer is None or self.size != (w,h):
            self.close()
            self.buffer = gpu.types.GPUOffScreen(w,h)
            self.size = w,h
        world = (live.basis or (target-eye).to_track_quat("-Z","Y")).to_matrix().to_4x4()
        world.translation = eye
        with view_context() as c:
            space = c.space_data
            overlay = space.overlay
            changes = [(space.shading,"type",live.shading),
                       (overlay,"show_overlays",not live.camera_view and (live.grid or bool(live.selected))),
                       (overlay,"show_outline_selected",not live.playing),
                       (overlay,"show_floor",live.grid),(overlay,"show_axis_x",live.grid),
                       (overlay,"show_axis_y",live.grid),(overlay,"show_axis_z",live.grid),
                       (overlay,"show_cursor",False),(overlay,"show_extras",False),
                       (overlay,"show_relationship_lines",False),(overlay,"show_text",False),
                       (overlay,"show_object_origins",False),(space,"show_gizmo",False)]
            if live.camera_view and live.shading == "WIREFRAME":
                changes.append((space.shading,"wireframe_color_type","OBJECT"))
            restore = []
            try:
                for obj, attr, value in changes:
                    old = getattr(obj,attr)
                    if old != value:
                        restore.append((obj,attr,old))
                        setattr(obj,attr,value)
                self.buffer.draw_view3d(c.scene,c.view_layer,space,c.region,world.inverted(),
                                        projection(live.bounds,lens),do_color_management=True,draw_background=True)
                with self.buffer.bind():
                    pixels = gpu.state.active_framebuffer_get().read_color(0,0,w,h,4,0,"UBYTE")
                    return np.frombuffer(pixels,np.uint8).reshape(h,w,4)[::-1].copy().tobytes()
            finally:
                for obj,attr,old in reversed(restore):
                    setattr(obj,attr,old)
