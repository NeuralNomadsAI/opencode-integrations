# SPDX-License-Identifier: GPL-3.0-or-later
"""CodeNomad direct viewport. Network threads never touch bpy."""
import json
import math
import queue
import secrets
import socket
import struct
import threading
import time
from collections import deque

import bpy
import numpy as np
from mathutils import Vector, Quaternion


def pose(params, native=False):
    camera = bpy.context.scene.camera
    eye = Vector((7, -7, 5))
    target = Vector((0, 0, 0))
    lens = 45
    if camera:
        matrix = camera.matrix_world
        eye = matrix.translation
        forward = matrix.to_quaternion() @ Vector((0, 0, -1))
        distance = -eye.z / forward.z if abs(forward.z) > .1 else 0
        target = eye + forward * (distance if distance > .01 else max(eye.length, 5))
        lens = camera.data.lens
    delta = eye-target
    a = math.atan2(delta.y, delta.x) + params.get("yaw", 0)
    p = max(-1.55, min(1.55, math.atan2(delta.z, delta.xy.length) + params.get("pitch", 0)))
    direction = Vector((math.cos(a)*math.cos(p), math.sin(a)*math.cos(p), math.sin(p)))
    if native and params["yaw"]:
        from native_view import orbit
        yaw = math.remainder(params["yaw"],math.tau)
        start = Vector((math.cos(a-yaw)*math.cos(p), math.sin(a-yaw)*math.cos(p), math.sin(p)))
        direction = orbit(start,yaw) or direction
    return target + direction * (delta.length/params.get("zoom", 1)), target, lens


def timeline(scene,width):
    # Only the ruler belongs to the image. Rune typesets the clock at UI scale.
    first, last = scene.frame_start, scene.frame_end
    fps = scene.render.fps / scene.render.fps_base
    offset = min(max(0,last-first),max(0,scene.frame_current-first))
    count = max(1,last-first+1)
    scale = width/640
    pad = round(5*scale)
    length = width-2*pad-1
    x = pad + round(length*offset/max(1,count-1))
    bar = np.empty((width//40,width,4),np.uint8)
    bar[:] = (29,31,34,255)
    mid = round(9*scale)
    rail = slice(mid,mid+round(2*scale))
    bar[rail,pad:width-pad,:3] = (65,70,78)
    bar[rail,pad:x,:3] = (100,169,231)
    span = max(1,count-1)/fps
    step = 10**math.floor(math.log10(span/8))
    step *= next(v for v in (1,2,5,10) if span/step <= 8*v)
    for i in range(1,math.ceil(span*5/step)):
        px = pad+round(length*i*step/(5*span))
        major = i%5==0
        bar[round((3 if major else 5)*scale):round(7*scale),px,:3] = (132 if major else 73)
    radius = round(4*scale)
    y,u = np.ogrid[-radius:radius+1,-radius:radius+1]
    weight = np.clip(radius+.3-np.hypot(y,u),0,1)[:,:,None]
    patch = bar[mid-radius:mid+radius+1,x-radius:x+radius+1,:3]
    patch[:] = patch*(1-weight)+np.array([175,216,255])*weight
    return bar.tobytes()


class Live:
    def __init__(self):
        self.lock = threading.Lock()
        self.input_ready = threading.Event()
        self.last_frame = 0.
        self.track_key = None
        self.width,self.height = 960,600
        self.clients = set()
        self.server = socket.socket()
        self.server.bind(("127.0.0.1", 0))
        self.server.listen(4)
        self.seq = 0
        self.token = ""
        self.pose = [0., 0., 1.]
        self.pending = False
        self.settle = None
        self.revision = None
        self.native = None
        self.native_error = None
        self.remote = False
        self.latest = None
        self.shading = "SOLID"
        self.grid = False
        self.points = self.colors = None
        self.commands = deque(maxlen=32)
        self.playing = False
        self.rendering = False
        self.direction = 1
        self.center = None
        self.pan = Vector((0,0,0))
        self.selection = None
        self.selected = ()
        self.camera_view = False
        self.gate = self.bounds = self.basis = None
        threading.Thread(target=self.accept, daemon=True).start()

    def enable(self, enabled):
        with self.lock:
            for connection, _ in self.clients:
                try:
                    connection.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
            self.clients.clear()
            if self.native:
                self.native.close()
                self.native = None
            self.native_error = None
            self.remote = False
            self.remote_pixels = None
            self.latest = None
            self.shading = "SOLID"
            self.grid = False
            self.width,self.height = 960,600
            self.pending = False
            self.settle = None
            self.token = secrets.token_hex(32) if enabled else ""
            self.pose = [0., 0., 1.]
            self.revision = None
            self.points = self.colors = None
            self.commands.clear()
            self.playing = False
            self.direction = 1
            self.center = None
            self.pan.zero()
            self.selection = None
            self.camera_view = False
            self.selected = ()
            return {"port": self.server.getsockname()[1], "token": self.token, "inputs": ["orbit", "zoom", "refresh","play","reverse","pause","rewind","end","pan","pick","focus","seek","camera","quality","shading","grid"]}

    def accept(self):
        while True:
            sock, _ = self.server.accept()
            sock.settimeout(4)
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            f = sock.makefile("rb")
            try:
                token = json.loads(f.readline(1024)).get("token")
                with self.lock:
                    if not self.token or not isinstance(token, str) or not secrets.compare_digest(token, self.token):
                        raise ValueError()
                    client = (sock, queue.Queue(1))
                    self.clients.add(client)
                    self.pending = True
                    self.input_ready.set()
                sock.settimeout(None)
                threading.Thread(target=self.receive, args=(client, f), daemon=True).start()
                threading.Thread(target=self.send, args=(client,), daemon=True).start()
            except (OSError, ValueError, TypeError, AttributeError):
                sock.close()
                f.close()

    def receive(self, client, f):
        try:
            with f:
                while line := f.readline(4096):
                    cmd = json.loads(line)
                    with self.lock:
                        if client not in self.clients:
                            break
                        if not self.rendering:
                            self.enqueue(cmd)
        except (OSError, ValueError, KeyError, TypeError, OverflowError):
            pass
        finally:
            with self.lock:
                self.clients.discard(client)
            client[0].close()

    def enqueue(self, cmd):
        yaw, pitch, zoom = self.pose
        kind = cmd["kind"]
        if kind == "orbit":
            yaw -= .009 * float(cmd["dx"])
            pitch += .009 * float(cmd["dy"])
        elif kind == "zoom":
            zoom *= float(cmd["factor"])
        elif kind in ("refresh","camera"):
            yaw, pitch, zoom = 0., 0., 1.
            self.commands.append(cmd)
        elif kind in ("seek","pan","quality","shading"):
            if self.commands and self.commands[-1]["kind"] == kind:
                old = self.commands.pop()
                if kind == "pan":
                    for axis in ("x","y"):
                        cmd[axis] = float(old[axis]) + float(cmd[axis])
            self.commands.append(cmd)
        elif kind in ("play","reverse","pause","rewind","end","pick","focus","grid"):
            self.commands.append(cmd)
        else:
            return
        if all(math.isfinite(x) for x in (yaw, pitch, zoom)):
            self.pose = [yaw % math.tau, min(3., max(-3., pitch)), min(50., max(.05, zoom))]
            self.pending = True
            self.input_ready.set()

    def pull(self, commands, session, viewport, root, moving, freeze=False):
        """One frame per remote request. No background playback or encoder queue."""
        with self.lock:
            if self.clients or not self.token:
                raise ValueError("Viewport is no longer available")
            if not self.remote:
                self.remote = True
                self.width,self.height = 640,400
            # Pull playback only advances on request. The last delivered frame
            # is already the paused scene, including the correct timeline.
            if (freeze and self.playing and len(commands)==1 and commands[0].get("kind")=="pause"
                    and self.revision==(session.app.revision(),bpy.context.scene.frame_current)):
                self.playing = False
                self.remote_time = time.monotonic()
                frame,first,last,fps,base,width = self.track_key
                return dict(clock=dict(frame=frame,first=first,last=last,fps=fps/base,quality=width),
                            playing=False,image=None)
            for cmd in commands:
                self.enqueue(cmd)
            self.pending = not self.playing or bool(commands)
        if self.playing and not commands:
            scene = bpy.context.scene
            fps = scene.render.fps/scene.render.fps_base
            elapsed = time.monotonic()-self.start
            if elapsed*fps < getattr(self,"next_sample",0):
                time.sleep(min(.05,self.next_sample/fps-elapsed))
            self.pending = True
        self.remote_time = time.monotonic()
        self.tick(session,viewport)
        if self.playing:
            scene = bpy.context.scene
            self.next_sample = int((self.remote_time-self.start)*scene.render.fps/scene.render.fps_base)+1
        w,h = self.width,self.height+self.width//40
        pixels = np.frombuffer(self.remote_pixels,np.uint8).reshape(h,w,4)
        self.remote_pixels = None
        data = self.jpeg(pixels,root,65 if moving or self.playing else 82)
        frame,first,last,fps,base,width = self.track_key
        return dict(clock=dict(frame=frame,first=first,last=last,fps=fps/base,quality=width),
                    playing=self.playing, image=dict(width=w,height=h,frame_seq=self.seq,
                    mime="image/jpeg",data_base64=data))

    def visual_context(self, root):
        if not self.latest or not (self.clients or self.remote):
            return None
        data,w,h,info = self.latest
        pixels = np.frombuffer(data,np.uint8).reshape(h,w,4)
        stride = max(1,(w+639)//640)
        return dict(info, jpeg=self.jpeg(pixels[::stride,::stride],root,78))

    @staticmethod
    def jpeg(pixels,root,quality):
        import base64
        import os
        import tempfile
        import OpenImageIO as oiio
        h,w = pixels.shape[:2]
        spec = oiio.ImageSpec(w,h,3,oiio.UINT8)
        spec.attribute("CompressionQuality",quality)
        with tempfile.TemporaryDirectory(dir=root) as folder:
            path = os.path.join(folder,"frame.jpg")
            out = oiio.ImageOutput.create(path)
            if not out.open(path,spec):
                raise RuntimeError(out.geterror())
            try:
                if not out.write_image(np.ascontiguousarray(pixels[:,:,:3])):
                    raise RuntimeError(out.geterror())
            finally:
                out.close()
            with open(path,"rb") as f:
                return base64.b64encode(f.read()).decode("ascii")

    def send(self, client):
        sock, frames = client
        previous = None
        sent = 0.
        try:
            while client in self.clients:
                try:
                    packet,clock,playing,final = frames.get(timeout=1)
                    sock.sendall(packet)
                    now = time.monotonic()
                    if clock!=previous and (not playing or final or now-sent>=.1):
                        frame,first,last,fps,base,width = clock
                        payload = json.dumps(dict(frame=frame,first=first,last=last,fps=fps/base,quality=width)).encode()
                        sock.sendall(struct.pack("<BI",2,len(payload))+payload)
                        previous,sent = clock,now
                except queue.Empty:
                    continue
        except OSError:
            sock.close()

    def broadcast(self, data, final, start):
        scene = bpy.context.scene
        key = (scene.frame_current,scene.frame_start,scene.frame_end,scene.render.fps,scene.render.fps_base,self.width)
        if key != self.track_key:
            self.track_data = timeline(scene,self.width)
            self.track_key = key
        if self.gate:
            l,t,r,b = self.gate
            image = np.frombuffer(data,np.uint8).reshape(self.height,self.width,4).copy()
            for strip in (image[:t],image[b:],image[t:b,:l],image[t:b,r:]):
                strip[:] = (19,20,22,255)
            data = image.tobytes()
        self.seq += 1
        self.latest = (data,self.width,self.height,dict(sequence=self.seq,frame=scene.frame_current,
            width=self.width,height=self.height,grid=self.grid,playing=self.playing,
            camera=scene.camera.name if self.camera_view and scene.camera else None,
            mode=self.shading,active=self.selection,selected=self.selected[:32],count=len(self.selected),
            orbit=list(self.pose),pan=list(self.pan)))
        self.last_frame = start
        if self.remote:
            self.remote_pixels = data+self.track_data
            return
        header = struct.pack("<BIQIIIIB", 1, len(data)+len(self.track_data)+25, self.seq, self.width, self.height+self.width//40, 1,
                             int((time.monotonic()-start)*100000), final)
        packet = b"".join((header,data,self.track_data))
        with self.lock:
            if final and self.pending:
                return
            for _, frames in self.clients:
                if frames.full():
                    try:
                        frames.get_nowait()
                    except queue.Empty:
                        pass
                frames.put_nowait((packet,key,self.playing,final))

    def sample(self):
        # Bound both the projection cost and retained memory independently of poly count.
        points, colors = [], []
        graph = bpy.context.evaluated_depsgraph_get()
        meshes = [o for o in bpy.context.visible_objects if o.type == "MESH" and not o.hide_render]
        evaluated = [obj.evaluated_get(graph) for obj in meshes[:60000]]
        budget = max(1, 70000 // max(1, len(meshes)))
        cached = {}
        for ev in evaluated:
            verts = ev.data.vertices
            if not verts:
                continue
            count = min(len(verts), budget)
            if ev.data not in cached:
                if len(verts) < 1000000:
                    data = np.empty(len(verts)*3, np.float32)
                    verts.foreach_get("co", data)
                    cached[ev.data] = data.reshape(-1,3)[::max(1,len(verts)//count)][:count].copy()
                else:
                    cached[ev.data] = np.array([verts[i*len(verts)//count].co[:] for i in range(count)], dtype=np.float32)
            coords = cached[ev.data]
            matrix = np.asarray(ev.matrix_world, dtype=np.float32)
            points.append(coords @ matrix[:3, :3].T + matrix[:3, 3])
            mat = ev.active_material
            color = mat.diffuse_color[:3] if mat else (.56, .57, .6)
            colors.append(np.tile(np.clip(np.array(color)**.45*230, 0, 255).astype(np.uint8), (count, 1)))
        self.points = np.concatenate(points) if points else np.empty((0,3))
        self.colors = np.concatenate(colors) if colors else np.empty((0,3))

    def draft(self, eye, target, lens):
        basis = np.asarray((self.basis or (target-eye).to_track_quat("-Z","Y")).to_matrix(), dtype=np.float32)
        xyz = (self.points - np.asarray(eye,dtype=np.float32)) @ basis
        depth = -xyz[:,2]
        x,y = self.project(xyz,depth,lens)
        keep = (depth>.001)&(x>=1)&(x<self.width-1)&(y>=1)&(y<self.height-1)
        x, y = x[keep].astype(int), y[keep].astype(int)
        order = np.argsort(-depth[keep])
        image = np.empty((self.height,self.width,4), np.uint8)
        image.view(np.uint32).fill(0xff3a332f)
        x, y, colors = x[order], y[order], self.colors[keep][order]
        for i,j in [(0,1),(1,0),(1,1),(0,0)]:
            image[y+j,x+i,:3] = colors
        return image.tobytes()

    def camera(self, params):
        self.gate = self.bounds = self.basis = None
        scene = bpy.context.scene
        cam = scene.camera
        if self.camera_view and cam and cam.data.type in ("PERSP","ORTHO"):
            # Use Blender's native sensor fit, lens shift, roll and pixel aspect.
            frame = cam.data.view_frame(scene=scene)
            ortho = cam.data.type == "ORTHO"
            k = 1/params["zoom"] if ortho else 1/abs(frame[0].z)
            xs,ys = [p.x*k for p in frame],[p.y*k for p in frame]
            w,h = self.width/2,self.height/2
            unit = max((max(xs)-min(xs))/self.width,(max(ys)-min(ys))/self.height)
            dx,dy = (max(xs)-min(xs))/(2*unit),(max(ys)-min(ys))/(2*unit)
            if dx<w-.5 or dy<h-.5:
                self.gate = round(w-dx),round(h-dy),round(w+dx),round(h+dy)
            cx,cy = (max(xs)+min(xs))/2,(max(ys)+min(ys))/2
            self.bounds = (cx-w*unit,cx+w*unit,cy-h*unit,cy+h*unit,ortho,cam.data.clip_start,cam.data.clip_end)
            original = cam.matrix_world.to_quaternion()
            self.basis = Quaternion((0,0,1),params["yaw"]) @ original @ Quaternion((1,0,0),-params["pitch"])
            distance = max(.1,(pose(params)[1]-cam.matrix_world.translation).length)
            target = cam.matrix_world.translation + original @ Vector((0,0,-distance)) + self.pan
            eye = target + self.basis @ Vector((0,0,distance if ortho else distance/params["zoom"]))
            return eye,target,cam.data.lens
        eye, target, lens = pose(params,self.native is not None)
        if self.center:
            point, radius = self.center
            eye = point + (eye-target).normalized() * (radius/params["zoom"])
            target = point
        return eye+self.pan, target+self.pan, lens

    def apply_camera(self, keyframe=False):
        cam = bpy.context.scene.camera
        if self.playing or not self.camera_view or not cam or cam.data.type not in ("PERSP","ORTHO"):
            raise ValueError("Pause in perspective or orthographic camera view first.")
        if cam.constraints or cam.library or cam.data.library:
            raise ValueError("Use a local camera without constraints.")
        if cam.animation_data and (not keyframe or cam.animation_data.drivers or cam.animation_data.nla_tracks):
            raise ValueError("Use a local camera without drivers or NLA and insert a key for animated transforms.")
        if cam.data.type=="ORTHO" and cam.data.animation_data:
            raise ValueError("Orthographic camera scale is animated.")
        params = dict(zip(("yaw","pitch","zoom"),self.pose))
        eye,_,_ = self.camera(params)
        if cam.data.type == "ORTHO":
            if cam.data.users > 1:
                raise ValueError("Shared orthographic camera data.")
            cam.data.ortho_scale /= params["zoom"]
        world = self.basis.to_matrix().to_4x4()
        world.translation = eye
        cam.matrix_world = world
        if keyframe:
            rotation = {"QUATERNION":"rotation_quaternion","AXIS_ANGLE":"rotation_axis_angle"}.get(cam.rotation_mode,"rotation_euler")
            for path in ("location",rotation):
                if not cam.keyframe_insert(data_path=path,frame=bpy.context.scene.frame_current):
                    raise ValueError("Camera keyframe insertion failed.")
        bpy.context.view_layer.update()
        if not np.allclose(cam.matrix_world,world,atol=1e-4):
            raise ValueError("Camera pose was overridden.")
        self.pan.zero()
        with self.lock:
            self.pose = [0.,0.,1.]
            self.pending = True
        return {"camera":cam.name, "position":list(cam.matrix_world.translation)}

    def controls(self, commands, params, session, now):
        scene = bpy.context.scene
        frame = scene.frame_current
        for cmd in commands:
            kind = cmd["kind"]
            if kind in ("play", "reverse"):
                self.playing = True
                self.direction = -1 if kind == "reverse" else 1
                self.start = now
                self.first = frame
            elif kind in ("pause","rewind","end"):
                self.playing = False
                if kind == "rewind":
                    frame = scene.frame_start
                elif kind == "end":
                    frame = scene.frame_end
            elif kind == "quality":
                width = cmd.get("quality")
                if type(width) is int and width in (640,960,1280):
                    self.width,self.height = width,width*5//8
            elif kind == "shading" and cmd.get("mode") in ("SOLID","WIREFRAME","MATERIAL"):
                self.shading = cmd["mode"]
            elif kind == "grid":
                self.grid = not self.grid
            elif kind == "seek":
                x = cmd.get("x")
                if isinstance(x,(int,float)) and math.isfinite(x):
                    self.playing = False
                    pad = round(self.width/128)
                    fraction = min(1,max(0,(x*(self.width-1)-pad)/(self.width-1-2*pad)))
                    frame = scene.frame_start + round(fraction*(scene.frame_end-scene.frame_start))
            elif kind in ("refresh","camera"):
                self.camera_view = bool(kind=="camera" and not self.camera_view and scene.camera and scene.camera.data.type in ("PERSP","ORTHO"))
                self.center = None
                self.pan.zero()
            elif kind in ("pick","pan"):
                x, y = cmd.get("x"), cmd.get("y")
                if not all(isinstance(v,(int,float)) and -2 <= v <= 2 for v in (x,y)):
                    continue
                eye, target, lens = self.camera(params)
                basis = self.basis or (target-eye).to_track_quat("-Z","Y")
                l,r,b,t,ortho = self.bounds[:5] if self.bounds else (-18/lens,18/lens,-11.25/lens,11.25/lens,False)
                if kind == "pan":
                    self.pan += basis @ Vector((-x*(r-l),y*(t-b),0))*(1 if ortho else (target-eye).length)
                else:
                    delta = basis @ Vector((l+x*(r-l),t-y*(t-b),0))
                    ray = basis @ Vector((0,0,-1))
                    if ortho:
                        eye += delta
                    else:
                        ray += delta
                    hit = scene.ray_cast(bpy.context.evaluated_depsgraph_get(),eye,ray.normalized())
                    obj = hit[4] if hit[0] else None
                    with session.app.quiet():
                        extend = cmd.get("extend") is True
                        layer = bpy.context.view_layer.objects
                        if not extend:
                            for old in bpy.context.selected_objects:
                                old.select_set(False)
                            layer.active = None
                        if obj and obj.name in layer:
                            obj = layer[obj.name]
                            obj.select_set(not extend or not obj.select_get())
                            layer.active = obj if obj.select_get() else next(iter(bpy.context.selected_objects),None)
                        session.app.flush()
                    self.selection = layer.active.name if layer.active else None
            elif kind == "focus":
                obj = scene.objects.get(self.selection or "") or bpy.context.active_object
                if obj:
                    self.selection = obj.name
                    self.camera_view = False
                    corners = [o.matrix_world @ Vector(v) for o in bpy.context.selected_objects or [obj] for v in o.bound_box]
                    point = sum(corners, Vector())/len(corners)
                    if self.native:
                        from native_view import selection_center
                        with session.app.quiet():
                            point = selection_center() or point
                            session.app.flush()
                    radius = max((v-point).length for v in corners)
                    self.center = point, max(.05, radius*(1+pose(params)[2]/9))
                    self.pan.zero()
                    with self.lock:
                        self.pose[2] = params["zoom"] = 1.
        if self.playing:
            fps = scene.render.fps/scene.render.fps_base
            offset = self.first - scene.frame_start + self.direction * int((now-self.start)*fps)
            frame = scene.frame_start + offset % max(1, scene.frame_end-scene.frame_start+1)
        if frame != scene.frame_current:
            with session.app.quiet():
                scene.frame_set(frame)
                session.app.flush()

    def project(self,xyz,depth,lens):
        l,r,b,t,ortho = self.bounds[:5] if self.bounds else (-18/lens,18/lens,-11.25/lens,11.25/lens,False)
        d = 1 if ortho else np.maximum(.001,depth)
        return (xyz[:,0]/d-l)*(self.width/(r-l)),(t-xyz[:,1]/d)*(self.height/(t-b))

    def marked(self, pixels, params):
        """A projected box for point and Workbench previews without a GPU selection mask."""
        if self.camera_view or self.playing or not self.selected:
            return pixels
        eye, target, lens = self.camera(params)
        rotation = (self.basis or (target-eye).to_track_quat("-Z","Y")).inverted()
        image = np.frombuffer(pixels, np.uint8).reshape(self.height,self.width,4).copy()
        for name in self.selected:
            obj = bpy.context.scene.objects.get(name)
            if not obj:
                continue
            corners = np.array([rotation @ (obj.matrix_world @ Vector(v) - eye) for v in obj.bound_box])
            visible = corners[corners[:,2]<-.001]
            if not len(visible):
                continue
            x,y = self.project(visible,-visible[:,2],lens)
            l,r = max(0,int(min(x))),min(self.width,int(max(x))+1)
            t,b = max(0,int(min(y))),min(self.height,int(max(y))+1)
            if l<r and t<b:
                box = image[t:b,l:r,:3]
                box[:2] = box[-2:] = box[:,:2] = box[:,-2:] = (255,139,20)
        return image.tobytes()

    def tick(self, session, viewport):
        if not self.clients and not self.remote:
            return
        now = time.monotonic()
        with self.lock:
            pending = self.pending
            self.input_ready.clear()
            self.pending = False
            params = dict(zip(("yaw","pitch","zoom"), self.pose))
            commands = list(self.commands)
            self.commands.clear()
        active = bpy.context.active_object
        selected = active.name if active and active.type == "MESH" and active.select_get() else None
        selection_changed = selected != self.selection
        if selection_changed:
            self.selection = selected
            pending = True
        if commands or self.playing:
            self.controls(commands, params, session, now)
        key = (session.app.revision(), bpy.context.scene.frame_current)
        if selection_changed or any(c["kind"]=="pick" for c in commands) or not self.revision or key[0]!=self.revision[0]:
            self.selected = tuple(o.name for o in bpy.context.selected_objects if o.type=="MESH")
        draft = pending or key != self.revision
        if not draft and (not self.settle or now < self.settle):
            return
        if self.native_error is None:
            try:
                from native_view import NativeView
                self.native = self.native or NativeView()
                with session.app.quiet():
                    try:
                        pixels = self.native.draw(self,*self.camera(params))
                    finally:
                        session.app.flush()
                self.revision = key
                self.settle = now+.16 if draft and not self.playing and not self.remote else None
                self.broadcast(pixels,not draft,now)
                return
            except Exception as exc:
                self.native_error = str(exc)[:240]
                if self.native:
                    self.native.close()
                    self.native = None
                self.revision = None
                self.shading = "SOLID"
        if key != self.revision:
            self.points = self.colors = None
            self.revision = key
        # Only local free navigation needs a quick draft before Workbench.
        self.settle = now+.45 if draft and not self.playing and not self.remote else None
        if draft and not self.remote and not self.playing and not self.camera_view and not any(c["kind"]=="seek" for c in commands):
            if self.points is None:
                self.sample()
            self.broadcast(self.marked(self.draft(*self.camera(params)), params), False, now)
            return
        scope = {"PARAMS":params, "DIRECT":True,"VIEW_POSE":self.camera(params),"BOUNDS":self.bounds,"BASIS":self.basis,
                 "VIEW_SIZE":(self.width,self.height)}
        with session.app.quiet():
            try:
                exec(viewport, scope)
            finally:
                session.app.flush()
        self.broadcast(self.marked(scope["pixels"], params), not draft, now)
