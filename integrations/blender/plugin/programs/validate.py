# SPDX-License-Identifier: GPL-3.0-or-later
import bpy
import numpy as np

bpy.context.view_layer.update()
rows = []
if not 1 <= len(PARAMS["checks"]) <= 128:
    raise ValueError("Provide 1–128 postconditions.")
for check in PARAMS["checks"]:
    try:
        root = bpy.context.scene
        if "object" in check:
            root = root.objects[check["object"]]
            if check.get("evaluated"):
                root = root.evaluated_get(bpy.context.evaluated_depsgraph_get())
        actual = root.path_resolve(check["path"])
        expected = check["value"]
        if isinstance(expected, (str, bool)) or expected is None:
            passed = actual == expected
        else:
            a, b = np.asarray(actual, float), np.asarray(expected, float)
            passed = a.shape == b.shape and np.allclose(a,b,rtol=0,atol=float(check.get("tolerance",1e-5)))
            actual = a.tolist()
        rows.append(dict(check, actual=actual, passed=bool(passed)))
    except Exception as exc:
        rows.append(dict(check, error=str(exc), passed=False))
result = {"checks":rows,"passed":all(row["passed"] for row in rows)}
