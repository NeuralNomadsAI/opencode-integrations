# SPDX-License-Identifier: GPL-3.0-or-later
"""Use the operators and library loaders of the running Blender build."""
import bpy
import json
import re
from pathlib import Path

P = PARAMS
context = bpy.context
scene = context.scene

def finished(status):
    if "FINISHED" not in status:
        raise RuntimeError("Blender operator returned "+str(status))

def export():
    path = Path(P["path"])
    formats = {
        ".glb":("export_scene.gltf","use_selection"),".gltf":("export_scene.gltf","use_selection"),
        ".fbx":("export_scene.fbx","use_selection"),".abc":("wm.alembic_export","selected"),
        ".stl":("wm.stl_export","export_selected_objects"),".obj":("wm.obj_export","export_selected_objects"),
        **{suffix:("wm.usd_export","selected_objects_only") for suffix in (".usd",".usda",".usdc",".usdz")}}
    ext = path.suffix.lower()
    if not path.is_absolute() or ext not in formats or path.exists():
        raise ValueError("Provide a new absolute file with a supported export extension.")
    name,selection = formats[ext]
    group,method = name.split(".")
    op = getattr(getattr(bpy.ops,group),method)
    props = op.get_rna_type().properties
    args = dict(P.get("options",{}))
    if set(args)-set(props.keys()) or set(args)&{"directory","files","filepath","rna_type","filter_glob"}:
        raise ValueError("Unknown or reserved export options.")
    if P.get("selected") and not context.selected_objects:
        raise ValueError("Selection is empty.")
    args.update(filepath=str(path),check_existing=False)
    args[selection] = bool(P.get("selected"))
    if "as_background_job" in props:
        args["as_background_job"] = False
    if ext in (".glb",".gltf"):
        args["export_format"] = "GLB" if ext==".glb" else "GLTF_SEPARATE"
    path.parent.mkdir(parents=True,exist_ok=True)
    with reserve_outputs([path]):
        if os.path.lexists(path):
            raise ValueError("Export destination already exists.")
        finished(op(**args))
        if not path.is_file() or not path.stat().st_size:
            raise RuntimeError("Exporter did not write the requested file.")
        return dict(path=str(path),bytes=path.stat().st_size,operator=name)

def assets():
    action = P.get("action","libraries")
    if action=="libraries":
        return [{"name":lib.name,"path":lib.path} for lib in context.preferences.filepaths.asset_libraries]
    path = Path(P["path"])
    if not path.is_absolute():
        raise ValueError("Use an absolute library path.")
    if action=="catalog":
        rows = []
        for line in (path/"blender_assets.cats.txt").read_text(encoding="utf-8-sig").splitlines():
            if line and not line.startswith(("#","VERSION")):
                uuid,folder,label = line.split(":",2)
                rows.append(dict(uuid=uuid,folder=folder,label=label))
        return rows
    kind = P.get("kind","objects")
    if path.suffix.lower()!=".blend" or kind not in ("objects","collections","materials","worlds","actions","node_groups","meshes","images","brushes"):
        raise ValueError("Expected a .blend and a supported data-block kind.")
    if action not in ("list","append","link","override"):
        raise ValueError("Unknown library action.")
    if action=="list" and P.get("catalog"):
        # Metadata lives on loaded IDs. Read it in an isolated Blender.
        import subprocess,json,tempfile
        with tempfile.TemporaryDirectory() as folder:
            dest = Path(folder)/"catalog.json"
            code = ("import bpy,json;json.dump([(i.name,i.asset_data.catalog_id) for i in bpy.data."+kind+
                    " if i.asset_data],open("+repr(str(dest))+",'w'))")
            subprocess.run([bpy.app.binary_path,"-b","--factory-startup","--disable-autoexec",str(path),
                            "--python-exit-code","1","--python-expr",code],check=True,timeout=90,
                           stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
            return [n for n,c in json.loads(dest.read_text()) if c==P["catalog"]]
    with bpy.data.libraries.load(str(path),link=action in ("link","override"),
            create_liboverrides=action=="override",assets_only=bool(P.get("assets_only",False))) as (src,dst):
        available = getattr(src,kind)
        if action=="list":
            return sorted(available)
        names = P["names"]
        if not isinstance(names,list) or not names or set(names)-set(available):
            raise ValueError("Missing or unavailable library names.")
        setattr(dst,kind,names[:])
    loaded = []
    for item in getattr(dst,kind):
        if not item or (action=="override" and not item.override_library):
            raise RuntimeError("Blender could not load or override the requested ID.")
        if kind=="objects" and not any(o==item for o in scene.objects):
            scene.collection.objects.link(item)
        if kind=="collections" and not any(c==item for c in scene.collection.children):
            scene.collection.children.link(item)
        if not item.users and not item.library:
            item.use_fake_user = True
        loaded.append(dict(name=item.name_full,linked=bool(item.library),override=bool(item.override_library)))
    return loaded

def rigid_keys(obj,start,end):
    # Blender 5.3's rigidbody.bake_to_keyframes uses a UI-only keying set.
    # Capture world transforms before removing the body, then key RNA directly.
    if obj.rigid_body.type!="ACTIVE" or obj.constraints or obj.library:
        raise ValueError("Conversion requires a local unconstrained active body.")
    if obj.animation_data and (obj.animation_data.drivers or obj.animation_data.nla_tracks):
        raise ValueError("Cannot replace driven or NLA transforms.")
    cache = scene.rigidbody_world.point_cache
    if start<cache.frame_start or end>cache.frame_end or (not cache.is_baked and end-cache.frame_start>10000):
        raise ValueError("Check the rigid body cache range or bake before conversion.")
    original = scene.frame_current
    poses = {}
    try:
        for frame in range(start if cache.is_baked else cache.frame_start,end+1):
            scene.frame_set(frame)
            if frame>=start:
                poses[frame] = obj.matrix_world.copy()
        with context.temp_override(active_object=obj,object=obj,selected_objects=[obj],selected_editable_objects=[obj]):
            finished(bpy.ops.rigidbody.object_remove())
        rotation = {"QUATERNION":"rotation_quaternion","AXIS_ANGLE":"rotation_axis_angle"}.get(obj.rotation_mode,"rotation_euler")
        previous = None
        for frame,world in poses.items():
            scene.frame_set(frame)
            obj.matrix_world = world
            value = getattr(obj,rotation)
            if previous is not None:
                if rotation=="rotation_quaternion" and value.dot(previous)<0:
                    value.negate()
                elif rotation=="rotation_euler":
                    value.make_compatible(previous)
            previous = value.copy() if rotation!="rotation_axis_angle" else None
            for path in ("location",rotation):
                if not obj.keyframe_insert(data_path=path,frame=frame):
                    raise RuntimeError("Key insertion failed: "+path)
        error = 0.
        for frame,world in poses.items():
            scene.frame_set(frame)
            error = max(error,max(abs(v) for row in obj.matrix_world-world for v in row))
        if error>1e-4:
            raise RuntimeError("Converted transforms diverge: "+str(error))
        return {"action":obj.animation_data.action.name,"range":[start,end],"max_matrix_error":error}
    finally:
        scene.frame_set(original)

def node_disk_state(modifier,bake,frames):
    """Blender 5.3 exposes no is_baked flag. Verify only known on-disk simulation layouts."""
    target=modifier.bake_target if bake.bake_target=="INHERIT" else bake.bake_target
    directory=bake.directory if bake.use_custom_path else modifier.bake_directory
    if target!="DISK" or not directory or not bake.node or bake.node.type!="SIMULATION_OUTPUT":
        return None
    root=Path(bpy.path.abspath(directory,library=modifier.id_data.library))
    if not bake.use_custom_path:
        root/=str(bake.bake_id)
    meta=root/"meta"
    first,last=frames
    if not root.is_absolute() or first<0 or not 0<=last-first<=10000:
        return None
    try:
        if not meta.is_dir() or not any(meta.glob("*.json")):
            return False
        # Blobs may be shared by multiple frames. Check references, not one blob per frame.
        sizes={}
        def intact(value):
            if isinstance(value,list):
                return all(map(intact,value))
            if not isinstance(value,dict):
                return True
            if {"name","start","size"}<=value.keys():
                name=value["name"]
                if not re.fullmatch(r"\d+_\d+\.blob",name):
                    return False
                if name not in sizes:
                    sizes[name]=(root/"blobs"/name).stat().st_size
                return 0<=value["start"]<=value["start"]+value["size"]<=sizes[name]
            return all(map(intact,value.values()))
        remaining=32*1024*1024
        for frame in range(first,last+1):
            with (meta/f"{frame:05d}_00000.json").open("rb") as stream:
                data=stream.read(min(remaining,2*1024*1024)+1)
            remaining-=len(data)
            if remaining<0 or len(data)>2*1024*1024:
                return None
            record=json.loads(data)
            if not isinstance(record,dict) or record.get("version")!=3 or not isinstance(record.get("items"),dict):
                return None
            if not intact(record["items"]):
                return None
        return True
    except (OSError,ValueError,TypeError,RecursionError):
        return None

def physics():
    action = P.get("action","status")
    system = P.get("system","point")
    obj = scene.objects[P["object"]] if P.get("object") else context.active_object
    if action=="keyframes":
        if system!="rigid" or not obj or not obj.rigid_body:
            raise ValueError("Conversion requires a rigid body.")
        start,end = int(P.get("start",scene.frame_start)),int(P.get("end",scene.frame_end))
        if not 0 <= end-start <= 10000:
            raise ValueError("Expected 1–10001 frames.")
        return rigid_keys(obj,start,end)
    if action not in ("status","validate","bake","free"):
        raise ValueError("Unknown cache operation.")
    inspect = action in ("status","validate")
    if action=="validate" and int(P.get("start",scene.frame_start))>int(P.get("end",scene.frame_end)):
        raise ValueError("Invalid validation range.")
    caches = []
    if system in ("all","point","rigid") and scene.rigidbody_world:
        caches.append(("rigid",obj,scene.rigidbody_world.point_cache))
    for o in ([obj] if P.get("object") else scene.objects):
        for m in o.modifiers:
            if m.type in ("CLOTH","SOFT_BODY") and system in ("all","point",m.type.lower()):
                caches.append((m.type.lower(),o,m.point_cache))
            if system in ("all","fluid") and m.type=="FLUID" and m.domain_settings:
                caches.append(("fluid",o,m.domain_settings))
            if system in ("all","nodes") and m.type=="NODES" and len(m.bakes):
                caches.append(("nodes",o,m))
        if system in ("all","point","particles"):
            caches.extend(("particles",o,s.point_cache) for s in o.particle_systems)
    if not caches and action!="status":
        raise ValueError("No matching simulation cache.")
    rows = []
    handled = set()
    for kind,o,cache in caches:
        if not inspect:
            bake = action=="bake"
            with context.temp_override(object=o,active_object=o,selected_objects=[o],selected_editable_objects=[o]):
                if kind=="nodes":
                    if o not in handled:
                        op = bpy.ops.object.simulation_nodes_cache_bake if bake else bpy.ops.object.simulation_nodes_cache_delete
                        finished(op(selected=False))
                        handled.add(o)
                elif kind=="fluid":
                    if cache.cache_type!="ALL":
                        raise ValueError("Fluid bake_all requires domain cache_type ALL.")
                    finished(bpy.ops.fluid.bake_all() if bake else bpy.ops.fluid.free_all())
                else:
                    if bake and ("start" in P or "end" in P):
                        start,end = int(P.get("start",cache.frame_start)),int(P.get("end",cache.frame_end))
                        if start>end or cache.is_baked:
                            raise ValueError("Invalid cache range or existing bake.")
                        cache.frame_start,cache.frame_end = start,end
                        if (cache.frame_start,cache.frame_end)!=(start,end):
                            raise ValueError("Blender clamped the cache range.")
                    with context.temp_override(point_cache=cache):
                        finished(bpy.ops.ptcache.bake(bake=True) if bake else bpy.ops.ptcache.free_bake())
        problems=[]
        details={}
        ranges=[]
        if kind=="nodes":
            ranges=[(b.frame_start,b.frame_end) if b.use_custom_simulation_frame_range
                    else (scene.frame_start,scene.frame_end) for b in cache.bakes]
            states=[]
            details["bakes"]=[]
            for b,frames in zip(cache.bakes,ranges):
                observed=getattr(b,"is_baked",None)
                source="rna"
                if observed is None and action!="status":
                    observed=node_disk_state(cache,b,frames)
                    source="disk"
                states.append(observed)
                details["bakes"].append(dict(id=b.bake_id,target=b.bake_target,mode=b.bake_mode,state=observed,
                                             evidence=source if observed is not None else None))
            state = None if None in states else all(states)
            if action=="free" and any(states):
                problems.append("remaining_bake")
        elif kind=="fluid":
            state = cache.has_cache_baked_data
            ranges=[(cache.cache_frame_start,cache.cache_frame_end)]
            details.update(directory=bpy.path.abspath(cache.cache_directory),baking=cache.is_cache_baking_any)
            if cache.is_cache_baking_any:
                problems.append("bake_in_progress")
            for part in ("noise","mesh","particles"):
                if getattr(cache,"use_"+part,False) and not getattr(cache,"has_cache_baked_"+part):
                    problems.append("missing_"+part)
        else:
            state = cache.is_baked
            ranges=[(cache.frame_start,cache.frame_end)]
            details.update(info=cache.info,step=cache.frame_step)
        outdated = bool(getattr(cache,"is_outdated",False))
        if state is None:
            problems.append("unobservable_bake_state")
        if state and outdated:
            problems.append("outdated")
        if action in ("validate","bake"):
            if state is False:
                problems.append("unbaked")
            for start,end in ranges:
                if start>P.get("start",scene.frame_start if inspect else start) or end<P.get("end",scene.frame_end if inspect else end):
                    problems.append("range_incomplete")
        if action=="free" and state:
            problems.append("still_baked")
        if action=="free" and state is False:
            problems=[]
        rows.append(dict(system=kind,object=o.name if o else None,baked=state,outdated=outdated,ranges=ranges,
                         verified=not problems,problems=problems,details=details,
                         suggestion="inspect_cache" if state is None else "rebake" if problems else None))
    return rows

result = {"export":export,"assets":assets,"physics":physics}[P["operation"]]()
