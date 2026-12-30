# SPDX-License-Identifier: GPL-3.0-or-later
"""Private background OpenCode Link. Only its parent receives the authenticated offer."""

import json
import os
import sys
import tempfile
import threading
import time
import traceback
from queue import Empty, Queue

import addon_utils
import bpy


def main():
    # This process imports helpers from the installed package, which can be read-only.
    sys.dont_write_bytecode = True
    prefix = os.environ.pop("OPENCODE_LINK_PREFIX")
    root = sys.argv[sys.argv.index("--") + 1]
    # Replace the user's Link only in this process. Leave their saved preferences alone.
    active, failed = [], []
    for name in list(bpy.context.preferences.addons.keys()):
        enabled = addon_utils.check(name)[1]
        if name.rsplit(".", 1)[-1] == "opencode_link":
            if enabled:
                addon_utils.disable(name, default_set=False)
            continue
        (active if enabled else failed).append(name)
    sys.path.insert(0, root)
    from opencode_link import addon, advertiser
    from opencode_link.wire import Listener
    from opencode_link.handlers import addons

    sys.path.insert(0, os.path.dirname(__file__))
    from live import Live
    from memory_limit import limit
    reset_limit = None
    from extension_hub import Extensions
    extensions = Extensions(active)
    live = None
    kit = None
    kit_name = next((name for name in active if name.split(".")[-1] == "blenderkit"), None)
    if kit_name:
        # Adapt only this worker's copy of Link. Preparation runs on Blender's main
        # thread before the search handler hands its HTTP work to a background thread.
        from kit_client import Kit
        extensions.adapters[kit_name] = lambda: kit or Kit(kit_name)
        headers = addons._get_blenderkit_api_headers
        http = addons._http_get_json
        datablocks = addons._iter_blenderkit_datablocks

        def include_hdr():
            yield from datablocks()
            # BlenderKit stores the HDR asset identity on the image, not its world.
            for image in bpy.data.images:
                props = getattr(image, "blenderkit", None)
                if props is not None:
                    yield "IMAGE", image, props

        def prepare():
            nonlocal kit
            extensions.call(kit_name,"start",{})
            if kit is None:
                kit = extensions.running[kit_name]
                kit.connect(addons.tasks_module.current())
            kit.ensure()
            return headers()

        def request(url, headers=None):
            if kit and url.startswith("https://www.blenderkit.com/api/v1/search/"):
                return kit.client.blocking_request(url, "GET", headers or {}).json()
            return http(url, headers)

        addons._get_blenderkit_api_headers = prepare
        addons._http_get_json = request
        addons._iter_blenderkit_datablocks = include_hdr

    # Register the normal document handlers without advertising to other OpenCode services.
    os.environ["OPENCODE_LINK_ROLE"] = "verify"
    addon.register()
    session = addon.session()
    # The file was loaded before the add-on registered its load_post handler.
    if bpy.data.filepath:
        session.app.loaded()
    else:
        session.app.refresh_document()
    # Install before accepting requests. Wake the main thread *after* enqueue,
    # without polling an idle scene or changing Link's dispatch/authorization.
    wake = threading.Event()
    class WakeQueue(Queue):
        def put(self, *args, **kwargs):
            super().put(*args, **kwargs)
            wake.set()

    session.app._jobs = WakeQueue()
    session.listener = Listener(session.core.handle)
    closed = threading.Event()
    refresh = threading.Event()
    discard = threading.Event()
    previews = Queue()
    still_programs = None
    with open(os.path.join(os.path.dirname(__file__), "viewport.py"), encoding="utf8") as script:
        viewport = compile(script.read(), "viewport.py", "exec")

    def dirty():
        return session.app.unsaved_changes() and bool(bpy.data.filepath or session.app.revision() or bpy.data.is_dirty)

    def watch_parent():
        try:
            stream = sys.stdin.buffer
            while command := stream.read(1):
                if command == b"D":
                    discard.set()
                elif command == b"V":
                    previews.put(json.loads(stream.readline(65536)))
                else:
                    refresh.set()
                wake.set()
        finally:
            closed.set()
            wake.set()

    threading.Thread(target=watch_parent, daemon=True).start()
    last = None
    view_error = None
    last_sent = 0
    # One busy interval per main-thread operation, including multi-frame
    # checks and scripts. Separate production processes never run this handler.
    paused_at = None
    dispatching = False
    @bpy.app.handlers.persistent
    def render_started(scene, *_):
        nonlocal paused_at
        if dispatching and paused_at is None:
            paused_at = time.monotonic()
            if live:
                with live.lock:
                    live.rendering = True
            render_frame(scene)

    @bpy.app.handlers.persistent
    def render_frame(scene, *_):
        if dispatching and paused_at is not None:
            data = json.dumps({"rendering": True, "frame": scene.frame_current})
            os.write(1, ("\n"+prefix+data+"\n").encode("ascii"))

    bpy.app.handlers.render_init.append(render_started)
    bpy.app.handlers.render_pre.append(render_frame)
    try:
        while not closed.is_set():
            dispatching = False  # Exclude the viewport's own Workbench fallback.
            if paused_at is not None:
                elapsed = time.monotonic()-paused_at
                if live and live.playing:
                    live.start += elapsed
                if live and live.remote:
                    live.remote_time += elapsed
                if live:
                    with live.lock:
                        live.rendering = False
                paused_at = None
                os.write(1, ("\n"+prefix+'{"rendering":false}\n').encode("ascii"))
            if extensions.running:
                extensions.tick()
            if live and live.clients:
                try:
                    live.tick(session, viewport)
                except Exception:
                    view_error = traceback.format_exc()[-400:]
                    live.enable(False)
            elif live and live.remote:
                if live.playing and time.monotonic()-live.remote_time > 5:
                    live.playing = False
                if time.monotonic()-live.remote_time > 30:
                    if live.native:
                        live.native.close()
                        live.native = None
            elif live and live.revision is not None:
                # The panel may have closed without explicitly stopping its stream.
                live.enable(False)
            # Only the bundled Workbench program, on the same thread as the host.
            # Avoid the general Python tool's full before/after scene inspections.
            try:
                request = previews.get_nowait()
            except Empty:
                request = None
            if request is not None:
                params = request["params"]
                if "internal" in params:
                    try:
                        action = params["internal"]
                        if action == "visual_context":
                            value = live.visual_context(root) if live and live.seq != params.get("previous") else None
                        elif action == "saved_still":
                            # Fixed bundled programs only; never execute caller code over stdin.
                            args = params["args"]
                            if params["handle"] != session.app.script_handle() or not session.app.code_execution_allowed():
                                raise ValueError("Stale Blender binding or disabled execution.")
                            if (args.get("unsaved","refuse")!="refuse" or args.get("renderMode")!="auto" or
                                    not args["output"].lower().endswith(".png") or "#" in os.path.basename(args["output"])):
                                raise ValueError("Expected a single saved still.")
                            if still_programs is None:
                                def source(name):
                                    with open(os.path.join(os.path.dirname(__file__),name),encoding="utf8") as file:
                                        return file.read()
                                guard = source("write_guard.py")
                                still_programs=(compile(source("health.py"),"health.py","exec"),
                                                compile(guard+"\n"+source("child.py")+"\n"+source("render.py"),"render.py","exec"),
                                                guard.replace("%","%%")+"\n"+source("render_job.py"),source("render_pool.py"))
                            health,render,job,pool = still_programs
                            scope={"PARAMS":dict(args,private_worker=True),"JOB":job,"POOL":pool}
                            try:
                                exec(health,scope)
                                report=scope.pop("result")
                                exec(render,scope)
                                value=dict(scope["result"],preflight=report)
                            finally:
                                scope.clear()
                        elif action == "remote_view":
                            value = live.pull(params["commands"],session,viewport,root,params["moving"],params.get("freeze",False))
                        elif action == "memory":
                            if reset_limit:
                                reset_limit()
                                reset_limit = None
                            if params["mb"]:
                                reset_limit = limit(params["mb"])
                            value = {"limit":params["mb"]}
                        elif action == "apply_camera":
                            revision = session.app.revision()
                            value = live.apply_camera(params.get("keyframe",False))
                            session.app.undo_push("Apply viewport framing")
                            session.app.flush()
                            if revision == session.app.revision():
                                session.app.bump_revision()
                        elif action == "extensions":
                            value = extensions.describe()
                        elif action == "extension":
                            value = extensions.call(params["module"],params["operation"],params["args"])
                        elif action == "rollback_python":
                            binary = "python.exe" if os.name == "nt" else "python%d.%d" % sys.version_info[:2]
                            value = os.path.join(sys.prefix, "bin", binary)
                        elif action == "disk_version":
                            version = session.app.disk_version()
                            if (not version or version != session.app._disk_version or
                                    bpy.data.filepath != params["path"] or dirty() or
                                    session.app.revision() != params["revision"]):
                                raise RuntimeError("Scene or .blend changed on disk. Reload or save under another name.")
                            # Preserve full-width file IDs and nanosecond timestamps through JSON.
                            value = repr(version)
                        elif action == "checkpoint":
                            path = params["path"]
                            with session.app.quiet():
                                saved = bpy.ops.wm.save_as_mainfile(filepath=path, copy=True, compress=False, check_existing=False)
                                session.app.flush()
                            if "FINISHED" not in saved or not os.path.isfile(path):
                                raise RuntimeError("Checkpoint failed")
                            value = {"saved":path}
                        else:
                            raise ValueError("Unknown worker operation")
                        reply = {"endpoint":json.dumps(value)}
                    except Exception as exc:
                        reply = {"error":str(exc)[:300]}
                    os.write(1, ("\n"+prefix+json.dumps({"previewID":request["id"],**reply})+"\n").encode("ascii"))
                    if params["internal"] != "remote_view":
                        continue
                if "stream" in request["params"]:
                    try:
                        if live is None:
                            live = Live()
                        view_error = None
                        reply = {"endpoint": json.dumps(live.enable(request["params"]["stream"]))}
                    except OSError as exc:
                        reply = {"error": str(exc)}
                    message = json.dumps({"previewID": request["id"], **reply})
                    os.write(1, ("\n" + prefix + message + "\n").encode("ascii"))
                    continue
            if request is not None and "internal" not in request["params"]:
                scope = {"PARAMS": request["params"]}
                try:
                    # The temporary scene triggers depsgraph callbacks. Flush its removal
                    # inside Link's quiet section just like a read-only host program.
                    with session.app.quiet():
                        try:
                            exec(viewport, scope)
                        finally:
                            session.app.flush()
                    reply = scope["result"]
                except Exception as exc:
                    reply = {"error": str(exc)[:300]}
                message = json.dumps({"previewID": request["id"], **reply})
                os.write(1, ("\n" + prefix + message + "\n").encode("ascii"))
                del scope, message, reply
            port, token, handle, label = session.snapshot()
            scene = bpy.context.scene
            renderer = None
            if live and (live.clients or (live.remote and time.monotonic()-live.remote_time <= 30)):
                renderer = "Blender GPU" if live.native else "Workbench" if live.native_error is not None else "Starting"
            state = {
                "file": bpy.data.filepath,
                "dirty": dirty(),
                "revision": session.app.revision(),
                "engine": scene.render.engine,
                "frame": scene.frame_current,
                "viewError": view_error,
                "playing": bool(live and live.playing),
                "reverse": bool(live and live.playing and live.direction < 0),
                "selection": live.selection if live else None,
                "selectedCount": len(live.selected) if live else 0,
                "cameraView": bool(live and live.camera_view),
                "cameraAnimated": bool(scene.camera and scene.camera.animation_data),
                "extensionsRunning": bool(extensions.running),
                "range": [scene.frame_start,scene.frame_end],
                "objects": len(scene.objects),
                "version": bpy.app.version_string,
                "viewport": renderer,
                "nativeError": live.native_error if live else None,
                "shading": live.shading if live else "SOLID",
                "grid": bool(live and live.grid),
                "addons": active,
                "failedAddons": failed,
            }
            requested = refresh.is_set()
            if requested or time.monotonic()-last_sent >= 10 or (state != last and (not state["playing"] or not last or not last["playing"]
                                               or state["reverse"] != last["reverse"] or time.monotonic()-last_sent>.4)):
                last_sent = time.monotonic()
                refresh.clear()
                offer = {
                    "host": "127.0.0.1", "port": port, "token": token,
                    "script_handle": handle, "label": "Headless: " + label,
                    "protocol": advertiser.PROTOCOL, "offer_key": advertiser.OFFER_KEY,
                }
                message = json.dumps({"offer": offer, "state": state, "requested": requested}, ensure_ascii=True)
                os.write(1, ("\n" + prefix + message + "\n").encode("ascii"))
                last = state
            dispatching = True
            if live and live.clients and (live.settle or live.playing):
                # Link's regular pump sleeps 10 ms after every drain. During a
                # gesture wake on input instead, while still servicing host calls.
                session.app.drain()
                live.input_ready.wait(.01)
                delay = live.last_frame + 1/120 - time.monotonic()
                if delay > 0:
                    time.sleep(delay)
            elif not live or not (live.clients or live.remote):
                wake.wait(.1)
                wake.clear()
                session.app.drain()
                if not session.app._jobs.empty():
                    wake.set()
            else:
                addon.pump(.01 if live and (live.clients or live.remote) else .1, lambda: closed.is_set() or refresh.is_set() or not previews.empty() or
                           bool(live and live.clients and live.pending))
    finally:
        if render_started in bpy.app.handlers.render_init:
            bpy.app.handlers.render_init.remove(render_started)
        if render_frame in bpy.app.handlers.render_pre:
            bpy.app.handlers.render_pre.remove(render_frame)
        if live:
            live.enable(False)
        try:
            # A plugin reload or lost parent is not an explicit discard. Never overwrite the original.
            if not discard.is_set() and dirty():
                folder = tempfile.mkdtemp(prefix="opencode-blender-recovery-", dir=os.path.dirname(root))
                bpy.ops.wm.save_as_mainfile(filepath=os.path.join(folder, "recovery.blend"), copy=True)
        finally:
            extensions.close()
            addon.unregister()


main()
