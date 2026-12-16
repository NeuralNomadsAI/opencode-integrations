# SPDX-License-Identifier: GPL-3.0-or-later
"""Own output locks independently of Blender, including while a timed-out worker exits."""
import json
import os
from pathlib import Path
import runpy
import shutil
import stat
import sys
import tempfile


def main():
    guard = runpy.run_path(str(Path(__file__).with_name("write_guard.py")))
    request = json.loads(sys.stdin.buffer.readline())
    paths = [Path(p) for p in request["paths"]]
    folder = Path(request["folder"])
    with guard["reserve_outputs"]([str(p) for p in paths]):
        versions = [guard["disk_version"](path) for path in paths]
        modes = [stat.S_IMODE(path.stat().st_mode) for path in paths]
        folder.mkdir(parents=True)
        try:
            for index, path in enumerate(paths):
                if path.resolve(strict=True) != path or not path.is_file():
                    raise ValueError("Rollback requires regular files without symlinks.")
                shutil.copyfile(path, folder / str(index))
        except Exception:
            shutil.rmtree(folder)
            raise
        print("ready", flush=True)
        # EOF (parent lost) leaves backups intact, never guesses whether to restore.
        command = sys.stdin.buffer.readline()
        if command == b"restore\n":
            for index, path in enumerate(paths):
                if path.parent.resolve(strict=True) != path.parent:
                    raise ValueError("Output directory changed.")
                # Do not invalidate another worker's loaded file by replacing an untouched output.
                if not path.is_symlink() and guard["disk_version"](path) == versions[index]:
                    continue
                with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
                    staged = Path(tmp.name)
                try:
                    shutil.copyfile(folder / str(index), staged)
                    staged.chmod(modes[index])
                    os.replace(staged, path)
                finally:
                    staged.unlink(missing_ok=True)
        if command in (b"restore\n", b"commit\n"):
            shutil.rmtree(folder)


if __name__ == "__main__":
    main()
