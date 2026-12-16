# SPDX-License-Identifier: GPL-3.0-or-later
"""A private stdin-only renderer for compatible stills. Never accept Python over the pipe."""
import contextlib
import json
import os
import queue
import threading

inbox = queue.Queue()


def receive():
    pending = b""
    try:
        while chunk := os.read(0, 16384):
            pending += chunk
            while b"\n" in pending:
                line, pending = pending.split(b"\n", 1)
                inbox.put(json.loads(line))
    finally:
        inbox.put(None)


program = compile(TEMPLATE % "{}", __file__, "exec")
threading.Thread(target=receive, daemon=True).start()
while True:
    try:
        request = inbox.get(timeout=60)
    except queue.Empty:
        break
    if request is None:
        break
    log, job = request
    scope = {"__file__":os.path.join(os.path.dirname(log),"job.py"), "_job":job}
    with open(log, "a", encoding="utf8") as output, contextlib.redirect_stdout(output):
        try:
            exec(program,scope)
        finally:
            if scope.get("slot"):
                scope["slot"].close()
            scope.clear()
