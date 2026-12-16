# SPDX-License-Identifier: GPL-3.0-or-later
"""Shared launch policy, prepended to programs that run a child Blender."""

def blender_child(path, script, role, *, factory=False):
    import os
    import subprocess
    import sys
    import bpy

    flags = sys.argv[:sys.argv.index("--")] if "--" in sys.argv else sys.argv
    command = [bpy.app.binary_path, "-b"]
    if factory or "--factory-startup" in flags:
        command.append("--factory-startup")
    command.extend(["--disable-autoexec", path, "--python-exit-code", "1", "--python", script])
    env = {k: v for k, v in os.environ.items()
           if not k.upper().startswith("BLENDER_SYSTEM_") and k.upper() not in ("OPENCODE_LINK_OFFER_KEY", "OPENCODE_LINK_PREFIX")}
    env["OPENCODE_LINK_ROLE"] = role
    options = dict(stderr=subprocess.STDOUT, close_fds=True, env=env)
    if os.name == "nt":
        options["creationflags"] = subprocess.CREATE_NO_WINDOW
        if role == "render":
            options["creationflags"] |= subprocess.CREATE_NEW_PROCESS_GROUP
    elif role == "render":
        options["start_new_session"] = True
    return command, options
