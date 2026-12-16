# SPDX-License-Identifier: GPL-3.0-or-later
"""Exercise the same OS locks as Blender using two local processes."""
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile

program = Path(__file__).parents[1] / "plugin/programs/write_guard.py"
reserve = runpy.run_path(str(program))["reserve_outputs"]

if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as root:
        paths = [str(Path(root) / f"image_{i:04d}.png") for i in range(3)]
        Path(paths[0]).write_bytes(b"first")
        alias = str(Path(root) / "alias.png")
        os.link(paths[0], alias)
        child = subprocess.Popen(
            [sys.executable, "-c",
             "import runpy,sys\n"
             "reserve=runpy.run_path(sys.argv[1])['reserve_outputs']\n"
             "with reserve(sys.argv[2:]):\n"
             " print('ready',flush=True)\n"
             " sys.stdin.read()",
             str(program), *paths[:2]],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        )
        try:
            assert child.stdout.readline().strip() == "ready"
            for collision in ([alias], paths[1:], [paths[1]]):
                try:
                    with reserve(collision):
                        raise AssertionError("Concurrent writer accepted")
                except RuntimeError as error:
                    assert "Another Blender" in str(error)
            with reserve(paths[2:]):
                pass
        finally:
            child.kill()
            child.communicate(timeout=10)
        with reserve(paths):
            assert Path(alias).read_bytes() == b"first"
