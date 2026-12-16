# SPDX-License-Identifier: GPL-3.0-or-later
"""Cooperative, non-blocking byte-range locks. The OS releases them on process exit."""
import contextlib
import hashlib
import os
import tempfile


def disk_version(path):
    try:
        info = os.stat(path)
    except FileNotFoundError:
        return None
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def canonical(path):
    return os.path.normcase(os.path.realpath(path))


def check_current(path):
    if "_oc_disk_version" not in globals():
        raise RuntimeError("Update OpenCode Link before saving over the open document.")
    if disk_version(path) != _oc_disk_version:
        raise RuntimeError("The .blend changed on disk. Save under another name or reload the file.")


def destination_key(paths):
    digest = hashlib.sha256()
    for path in paths:
        digest.update(repr((canonical(path), disk_version(path))).encode("utf8"))
    return digest.hexdigest()


@contextlib.contextmanager
def reserve_outputs(paths):
    # One descriptor even for long sequences. Lock both the path (atomic replacement)
    # and existing file identity (hard links). Hash collisions only cause a refusal.
    keys = set()
    for path in paths:
        keys.add(canonical(path))
        version = disk_version(path)
        if version and version[1]:
            keys.add(repr(version[:2]))
    offsets = {int.from_bytes(hashlib.sha256(k.encode("utf8")).digest()[:4], "big") >> 1 for k in keys}
    root = os.path.join(tempfile.gettempdir(), "opencode-blender-output")
    os.makedirs(root, mode=0o700, exist_ok=True)
    with open(os.path.join(root, "writers.lock"), "a+b", buffering=0) as lock:
        try:
            if os.name == "nt":
                import msvcrt
                for offset in offsets:
                    lock.seek(offset)
                    msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                for offset in offsets:
                    fcntl.lockf(lock, fcntl.LOCK_EX | fcntl.LOCK_NB, 1, offset)
        except OSError as error:
            raise RuntimeError("Another Blender is writing this destination. Choose another path.") from error
        yield
