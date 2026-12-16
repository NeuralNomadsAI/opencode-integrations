# SPDX-License-Identifier: GPL-3.0-or-later
"""Temporary OS allocation ceiling for a private worker, never the desktop host."""
import sys

def limit(mib):
    size = int(mib*1024*1024)
    if sys.platform=="linux":
        import resource
        previous = resource.getrlimit(resource.RLIMIT_AS)
        with open("/proc/self/statm") as stat:
            import os
            used = int(stat.read().split()[0])*os.sysconf("SC_PAGE_SIZE")
        if size < used+32*1024**2:
            raise ValueError("Limit below current virtual memory plus 32 MiB.")
        resource.setrlimit(resource.RLIMIT_AS,(size,previous[1]))
        return lambda:resource.setrlimit(resource.RLIMIT_AS,previous)
    if sys.platform!="win32":
        raise ValueError("Process memory limits require Windows or Linux.")
    import ctypes as c
    from ctypes import wintypes as w
    class Limits(c.Structure):
        _fields_ = [("times",c.c_int64*2),("flags",w.DWORD),("working",c.c_size_t*2),
                    ("count",w.DWORD),("affinity",c.c_size_t),("priority",w.DWORD),("schedule",w.DWORD),
                    ("io",c.c_uint64*6),("process",c.c_size_t),("job",c.c_size_t),("peaks",c.c_size_t*2)]
    class Counters(c.Structure):
        _fields_ = [("cb",w.DWORD),("faults",w.DWORD),("fields",c.c_size_t*8),("private",c.c_size_t)]
    api = c.WinDLL("kernel32",use_last_error=True)
    process = w.HANDLE(-1)
    info = Counters()
    if not api.K32GetProcessMemoryInfo(process,c.byref(info),c.sizeof(info)):
        raise c.WinError(c.get_last_error())
    if size < info.private+32*1024**2:
        raise ValueError("Limit below current private memory plus 32 MiB.")
    if not hasattr(limit,"handle"):
        api.CreateJobObjectW.restype = w.HANDLE
        handle = w.HANDLE(api.CreateJobObjectW(None,None))
        if not handle or not api.AssignProcessToJobObject(handle,process):
            error = c.get_last_error()
            if handle:
                api.CloseHandle(handle)
            raise c.WinError(error)
        limit.handle = handle
    def set_limit(value):
        limits = Limits()
        limits.flags = 0x100 if value else 0
        limits.process = value
        if not api.SetInformationJobObject(limit.handle,9,c.byref(limits),c.sizeof(limits)):
            raise c.WinError(c.get_last_error())
    set_limit(size)
    return lambda:set_limit(0)
