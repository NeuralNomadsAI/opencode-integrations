# SPDX-License-Identifier: GPL-3.0-or-later
"""Cooperative main-thread adapters for enabled extensions. No arbitrary module paths."""
import json
import sys
import time


class Extensions:
    def __init__(self, active):
        self.active = set(active)
        self.adapters = {}
        self.errors = {}
        self.due = {}
        self.running = {}
        for name in sorted(self.active):
            module = sys.modules.get(name)
            if module and callable(vars(module).get("opencode_headless")):
                self.adapters[name] = module.opencode_headless

    def describe(self):
        return [{"module": name, "adapter": name in self.adapters, "running": name in self.running,
                 "error": self.errors.get(name)} for name in sorted(self.active)]

    def call(self, name, operation, params):
        if name not in self.adapters:
            raise ValueError("No compatible headless adapter registered for this enabled extension.")
        if name not in self.running:
            self.running[name] = self.adapters[name]()
        adapter = self.running[name]
        if operation == "stop":
            if hasattr(adapter, "close"):
                adapter.close()
            del self.running[name]
            return {"stopped": name}
        if operation == "start":
            result = {"started":name}
        else:
            result = adapter.request(operation, params)
        self.errors.pop(name, None)
        self.due[name] = 0
        if len(json.dumps(result, allow_nan=False)) > 16384:
            raise ValueError("Adapter response exceeds 16 KiB.")
        return result

    def tick(self):
        now = time.monotonic()
        for name, adapter in tuple(self.running.items()):
            if now < self.due.get(name, 0) or not hasattr(adapter, "tick"):
                continue
            try:
                delay = adapter.tick()
                self.due[name] = now + min(60., max(.05, float(delay or .15)))
            except Exception as exc:
                self.errors[name] = str(exc)[:240]
                self.due[name] = float("inf")

    def close(self):
        for name in list(self.running):
            try:
                self.call(name,"stop",{})
            except Exception:
                pass
