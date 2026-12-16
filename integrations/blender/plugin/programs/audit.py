# SPDX-License-Identifier: GPL-3.0-or-later
"""Observe assignment targets without replaying the source expressions."""
import ast
import builtins
import bpy
import math
from mathutils import Color, Euler, Matrix, Quaternion, Vector


def snapshot(v):
    if isinstance(v, (int, float, str)):
        return v
    if isinstance(v,Matrix):
        return tuple(float(x) for row in v for x in row)
    if (type(v) in (tuple,list,Color,Euler,Quaternion,Vector) or type(v).__name__=="bpy_prop_array") and len(v) <= 16:
        return tuple(float(x) for x in v)
    raise TypeError


def same(a, b):
    if isinstance(a, tuple):
        return len(a) == len(b) and all(same(x, y) for x, y in zip(a, b))
    if isinstance(a, str):
        return a == b
    return math.isfinite(a) and math.isclose(a, b, abs_tol=1e-6, rel_tol=1e-5)


def bounded(v):
    if isinstance(v, tuple):
        return [bounded(x) for x in v]
    return v if isinstance(v, (int, float)) and math.isfinite(v) else str(v)[:256]


def channels(root):
    anim = root.animation_data
    if not anim:
        return {}
    found = {}
    if anim.action and anim.action_slot:
        for layer in anim.action.layers:
            for strip in layer.strips:
                bag = strip.channelbag(anim.action_slot)
                if bag:
                    for curve in bag.fcurves:
                        if not curve.mute:
                            found[curve.data_path, curve.array_index] = curve
    for curve in anim.drivers:
        if not curve.mute:
            found[curve.data_path, curve.array_index] = None
    return found


def run(source, namespace, filename, options):
    frames = options.get("frames", [])
    if not isinstance(frames, list) or len(frames) > 16 or any(type(f) != int or abs(f) > 1048574 for f in frames):
        raise ValueError("audit.frames expects up to 16 integer frames.")
    findings, pending, curves = [], {}, {}
    checked = skipped = problems = 0

    def report(info, code, suggestion, **extra):
        nonlocal problems
        problems += 1
        if len(findings) < 48:
            findings.append(dict(info, code=code, suggestion=suggestion, **extra))

    def observe(owner, prop, index, line, value):
        nonlocal checked, skipped
        if not isinstance(owner, bpy.types.bpy_struct) or checked >= 10000:
            return
        try:
            requested = snapshot(value)
            actual = getattr(owner, prop)
            if index is not None:
                if isinstance(index, str):
                    index = ("wxyz" if type(actual).__name__ == "Quaternion" else "xyz").index(index)
                if type(index) != int:
                    return
                if index < 0:
                    index += len(actual)
                actual = actual[index]
            actual = snapshot(actual)
            checked += 1
            info = dict(line=line, owner=str(owner)[:150], property=prop, index=index, requested=bounded(requested))
            if not same(requested, actual):
                report(info, "readback", "Check RNA range, units or naming collisions.", actual=bounded(actual))
            if isinstance(owner, bpy.types.NodeSocket) and prop == "default_value" and owner.is_linked and not owner.is_output:
                report(info, "linked_input", "Edit the upstream output or disconnect this socket.")
            root = owner.id_data
            if not root or not hasattr(root, "animation_data"):
                return
            path = owner.path_from_id(prop)
            key = root.session_uid, path, index
            if key in pending or len(pending) < 512:
                pending[key] = (root, actual, info, bpy.context.scene.frame_current)
            else:
                skipped += 1
        except (AttributeError, TypeError, ReferenceError, ValueError, OverflowError, RuntimeError, IndexError):
            skipped += 1

    # Wrap only the assignment target, so +=, indexed writes and RHS side
    # effects retain Python's original evaluation order.
    class Target:
        __slots__ = ("_state",)

        def __init__(self, state):
            object.__setattr__(self, "_state", state)

        def __getattr__(self, name):
            return getattr(self._state[3], name)

        def __setattr__(self, name, value):
            owner, prop, line, obj = self._state
            setattr(obj, name, value)
            observe(owner, prop or name, name if prop else None, line, value)

        def __getitem__(self, index):
            return self._state[3][index]

        def __setitem__(self, index, value):
            owner, prop, line, obj = self._state
            obj[index] = value
            observe(owner, prop, index, line, value)

    def target(owner, prop, line):
        value = getattr(owner, prop) if prop else owner
        if checked>=10000 or not isinstance(owner, bpy.types.bpy_struct):
            return value
        return Target((owner,prop,line,value))

    def indirect(fn, line, /, *args, **kwargs):
        result=fn(*args,**kwargs)
        if fn is builtins.setattr and len(args)==3:
            observe(args[0],args[1],None,line,args[2])
        elif isinstance(result,set) and "CANCELLED" in result and type(fn).__name__ in ("BPyOpFunction","_BPyOpsSubModOp"):
            report(dict(line=line,operator=str(fn)[:160]),"cancelled","Check operator context and selection.")
        return result

    class Watch(ast.NodeTransformer):
        def visit_Call(self,node):
            self.generic_visit(node)
            fn=node.func
            base=fn
            while isinstance(base,ast.Attribute) and isinstance(base.value,ast.Attribute):
                base=base.value
            direct=isinstance(base,ast.Attribute) and isinstance(base.value,ast.Name) and (base.value.id,base.attr) in (("builtins","setattr"),("bpy","ops"))
            if (isinstance(fn,ast.Name) and fn.id=="setattr") or direct:
                node.args[:0]=[fn,ast.Constant(node.lineno)]
                node.func=ast.Name("_opencode_indirect",ast.Load())
            return node

        def wrap(self, node):
            if not isinstance(node.ctx, ast.Store):
                return node
            obj, prop = node.value, None
            if isinstance(node, ast.Subscript) or node.attr in ("x", "y", "z", "w"):
                if not isinstance(obj, ast.Attribute):
                    return node
                obj, prop = obj.value, obj.attr
            if isinstance(node, ast.Attribute) and node.attr.startswith("_"):
                return node
            node.value = ast.Call(ast.Name("_opencode_rna_target", ast.Load()),
                                  [obj, ast.Constant(prop), ast.Constant(node.lineno)], [])
            return node
        visit_Attribute = visit_Subscript = wrap

    # Invariants span imported helpers, operators, handlers and other indirect writes.
    protected=options.get("protect",[])
    if not isinstance(protected,list) or len(protected)>64:
        raise ValueError("audit.protect expects at most 64 scene or object paths.")
    def read_guard(spec):
        root=bpy.context.scene
        if "object" in spec:
            root=root.objects[spec["object"]]
            if spec.get("evaluated"):
                root=root.evaluated_get(bpy.context.evaluated_depsgraph_get())
        return snapshot(root.path_resolve(spec["path"]))
    before=[read_guard(spec) for spec in protected]
    tree = Watch().visit(ast.parse(source, filename))
    namespace["_opencode_rna_target"] = target
    namespace["_opencode_indirect"] = indirect
    exec(compile(ast.fix_missing_locations(tree), filename, "exec", dont_inherit=True), namespace)
    scene = bpy.context.scene
    old, sub, camera = scene.frame_current, scene.frame_subframe, scene.camera
    if pending or protected:
        bpy.context.view_layer.update()
    for spec,expected in zip(protected,before):
        info=dict(owner=spec.get("object","scene"),property=spec["path"],requested=bounded(expected))
        try:
            actual=read_guard(spec)
            if not same(expected,actual):
                report(info,"protected_change","Check indirect side effects.",actual=bounded(actual))
        except (AttributeError,TypeError,KeyError,ValueError,RuntimeError,ReferenceError,IndexError):
            report(info,"protected_missing","Restore the protected object or property.")
    seen = set()
    try:
        for frame in [None, *dict.fromkeys(frames)]:
            if frame is not None:
                scene.frame_set(frame)
            graph = bpy.context.evaluated_depsgraph_get() if pending else None
            for (uid, path, index), (root, expected, info, written) in pending.items():
                try:
                    if uid not in curves:
                        curves[uid] = channels(root)
                    if frame is None:
                        for (p, i), curve in curves[uid].items():
                            if p != path or (index is not None and i != index):
                                continue
                            if curve is None:
                                report(info, "driven", "Edit the driver or its input variable.", channel=i)
                            elif not any(abs(k.co.x-written)<1e-5 and same(k.co.y,expected[i] if isinstance(expected,tuple) else expected)
                                         for k in curve.keyframe_points):
                                report(info, "unkeyed", "Insert a key on the animated channel.", channel=i, frame=written)
                    ev = root.evaluated_get(graph)
                    value = ev.path_resolve(path)
                    actual = snapshot(value if index is None else value[index])
                    # A later intentional write supersedes an earlier one.
                    latest = root.path_resolve(path)
                    if frame is None and not same(expected, snapshot(latest if index is None else latest[index])):
                        if not any(k[0] == path for k in curves[uid]):
                            continue
                    if not same(expected, actual):
                        report(info, "overridden", "Check drivers, keys and evaluated values.",
                               frame=scene.frame_current, actual=bounded(actual))
                    if isinstance(ev, bpy.types.Object) and path in ("location","rotation_euler","rotation_quaternion","scale","matrix_world") and ev.constraints and (uid,frame) not in seen:
                        seen.add((uid,frame))
                        if ev.parent and ev.parent_type != "OBJECT":
                            skipped += 1
                            continue
                        base = ev.parent.matrix_world @ ev.matrix_parent_inverse @ ev.matrix_basis if ev.parent else ev.matrix_basis
                        delta = max(abs(a-b) for r,s in zip(base,ev.matrix_world) for a,b in zip(r,s))
                        if delta > 1e-5:
                            report(info, "constrained", "Inspect constraint targets and influence before editing the transform.",
                                   frame=scene.frame_current, matrix_delta=delta,
                                   constraints=[c.name for c in ev.constraints if not c.mute][:8])
                except (AttributeError, ReferenceError, TypeError, ValueError, RuntimeError, IndexError, KeyError):
                    skipped += 1
    finally:
        if frames:
            scene.frame_set(old, subframe=sub)
            if scene.camera != camera:
                scene.camera = camera
    return dict(checked=checked, protected=len(protected), tracked=len(pending), skipped=skipped, frames=frames,
                problems=problems, mismatches=findings, limit_reached=checked>=10000 or len(pending)>=512)
