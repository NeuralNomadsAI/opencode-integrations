# SPDX-License-Identifier: GPL-3.0-or-later
"""Use the enabled BlenderKit extension and its own client. No desktop event loop in -b."""
import importlib
import os
import time
from queue import SimpleQueue


class Kit:
    def __init__(self, module):
        self.client = importlib.import_module(module + ".client_lib")
        self.download = importlib.import_module(module + ".download")
        self.timer = importlib.import_module(module + ".timer")
        self.tasks = importlib.import_module(module + ".client_tasks")
        self.state = importlib.import_module(module + ".global_vars")
        self.last = 0
        self.cancel = SimpleQueue()

    def connect(self, tasks):
        """Associate each new Link task with just the extension downloads it started."""
        start = tasks.start
        watch = tasks.watch
        self.previous = set()

        def begin(kind, title, run, setup=None):
            ids = set(self.download.download_tasks) - self.previous
            if kind != "blenderkit" or not ids:
                return start(kind, title, run, setup)

            def register(task):
                if setup:
                    setup(task)
                task.on_cancel = lambda: self.cancel.put(ids)

            return start(kind, title, run, register)

        def follow(task, check, timeout, interval=1.0):
            def checked():
                if task.cancelled.is_set():
                    from opencode_link.tasks import TaskFailure
                    raise TaskFailure("Cancelled.")
                return check()
            return watch(task, checked, timeout, interval)

        tasks.start = begin
        tasks.watch = follow

    def pump(self):
        reports = self.client.get_reports(os.getpid())
        self.state.CLIENT_RUNNING = self.state.CLIENT_ACCESSIBLE = True
        for report in reports:
            if report["task_type"] == "asset_download" and report["task_id"] in self.download.download_tasks:
                keys = "data task_id app_id task_type message message_detailed progress status result"
                task = self.tasks.Task(**{key: report[key] for key in keys.split()})
                self.timer.handle_task(task)

    def ensure(self):
        for attempt in range(40):
            try:
                self.pump()
                self.previous = set(self.download.download_tasks)
                return
            except OSError:
                if attempt == 0:
                    self.client.start_blenderkit_client()
                time.sleep(.2)
        raise RuntimeError("BlenderKit client unavailable. Check the extension's client log.")

    def tick(self):
        while not self.cancel.empty():
            for key in self.cancel.get():
                if self.download.download_tasks.pop(key, None) is not None:
                    try:
                        self.client.cancel_download(key)
                    except OSError:
                        pass
        if not self.download.download_tasks or time.monotonic() - self.last < .15:
            return
        self.last = time.monotonic()
        try:
            self.pump()
        except OSError:
            self.state.CLIENT_ACCESSIBLE = False
        except Exception as error:
            self.download.cancel_running_downloads(str(error)[:200])

    def request(self, operation, params):
        if operation == "ensure":
            self.ensure()
        elif operation != "status":
            raise ValueError("Use ensure/status or blender_import to search, import and cancel.")
        return {"downloads":len(self.download.download_tasks),"accessible":bool(self.state.CLIENT_ACCESSIBLE)}

    def close(self):
        if self.download.download_tasks:
            raise RuntimeError("Cancel active downloads before stopping the adapter.")
