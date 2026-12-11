#!/usr/bin/env python3
"""Bounded, off-thread kernel incarnation sample. Never disclose argv or env."""
import ctypes
import errno
import json
import os
import platform
import re
import sys


def resume_thread(argv):
    for index, arg in enumerate(argv[:-1]):
        if arg == b'resume':
            value = argv[index + 1].decode('utf-8', errors='replace')
            if re.fullmatch(r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}', value):
                return value
    return None


def darwin(pid):
    class Bsd(ctypes.Structure):
        _fields_ = [(n, ctypes.c_uint32) for n in ('flags', 'status', 'xstatus', 'pid', 'ppid', 'uid', 'gid', 'ruid', 'rgid', 'svuid', 'svgid', 'reserved')] + [('comm', ctypes.c_char * 16), ('name', ctypes.c_char * 32)] + [(n, ctypes.c_uint32) for n in ('nfiles', 'pgid', 'pjobc', 'tdev', 'tpgid')] + [('nice', ctypes.c_int32), ('startSec', ctypes.c_uint64), ('startUsec', ctypes.c_uint64)]
    lib = ctypes.CDLL('/usr/lib/libproc.dylib', use_errno=True)
    lib.proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
    lib.proc_pidinfo.restype = ctypes.c_int
    lib.proc_pidpath.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]
    lib.proc_pidpath.restype = ctypes.c_int
    value = Bsd()
    ctypes.set_errno(0)
    count = lib.proc_pidinfo(pid, 3, 0, ctypes.byref(value), ctypes.sizeof(value))
    if count != ctypes.sizeof(value):
        if count == 0 and ctypes.get_errno() == errno.ESRCH:
            return {'state': 'dead', 'pid': pid}
        raise RuntimeError('process identity unavailable')
    if value.pid != pid:
        raise RuntimeError('process identity mismatch')
    executable = ctypes.create_string_buffer(4096)
    if lib.proc_pidpath(pid, executable, len(executable)) <= 0:
        raise RuntimeError('executable unavailable')
    libc = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
    libc.sysctlbyname.argtypes = [ctypes.c_char_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_size_t), ctypes.c_void_p, ctypes.c_size_t]
    libc.sysctlbyname.restype = ctypes.c_int
    boot = ctypes.create_string_buffer(128)
    size = ctypes.c_size_t(len(boot))
    if libc.sysctlbyname(b'kern.bootsessionuuid', boot, ctypes.byref(size), None, 0) != 0:
        raise RuntimeError('boot identity unavailable')
    libc.sysctl.argtypes = [ctypes.POINTER(ctypes.c_int), ctypes.c_uint, ctypes.c_void_p, ctypes.POINTER(ctypes.c_size_t), ctypes.c_void_p, ctypes.c_size_t]
    libc.sysctl.restype = ctypes.c_int
    mib = (ctypes.c_int * 3)(1, 49, pid)  # CTL_KERN, KERN_PROCARGS2, pid
    args = ctypes.create_string_buffer(1024 * 1024)
    size = ctypes.c_size_t(len(args))
    native_thread = None
    if libc.sysctl(mib, 3, args, ctypes.byref(size), None, 0) == 0:
        raw = args.raw[:size.value]
        argc = int.from_bytes(raw[:4], sys.byteorder)
        # Skip executable path and padding; exactly argc entries, never env.
        start = raw.find(b'\0', 4)
        while 0 <= start < len(raw) and raw[start] == 0:
            start += 1
        if 0 <= argc <= 4096 and start >= 0:
            native_thread = resume_thread(raw[start:].split(b'\0', argc)[:argc])
    after = Bsd()
    if lib.proc_pidinfo(pid, 3, 0, ctypes.byref(after), ctypes.sizeof(after)) != ctypes.sizeof(after) or (after.pid, after.startSec, after.startUsec) != (value.pid, value.startSec, value.startUsec):
        raise RuntimeError('process changed during sample')
    return {'state': 'alive', 'pid': pid, 'uid': value.uid,
            'birth': 'darwin:%s:%s:%s' % (boot.value.decode(), value.startSec, value.startUsec),
            'executable': executable.value.decode(), 'nativeThreadId': native_thread}


def linux(pid):
    proc = '/proc/%d' % pid
    try:
        with open(proc + '/stat') as stream:
            raw = stream.read(16384)
    except FileNotFoundError:
        # Only the proc incarnation file's absence proves death. An absent
        # exe/cmdline below can instead be a live zombie or observation race.
        return {'state': 'dead', 'pid': pid}
    fields = raw.rsplit(')', 1)[1].split()
    with open('/proc/sys/kernel/random/boot_id') as stream:
        boot = stream.read(128).strip()
    with open(proc + '/cmdline', 'rb') as stream:
        argv = stream.read(1024 * 1024).split(b'\0')
    result = {'state': 'alive', 'pid': pid, 'uid': os.stat(proc).st_uid,
              'birth': 'linux:%s:%s' % (boot, fields[19]),
              'executable': os.readlink(proc + '/exe'), 'nativeThreadId': resume_thread(argv)}
    with open(proc + '/stat') as stream:
        if stream.read(16384).rsplit(')', 1)[1].split()[19] != fields[19]:
            raise RuntimeError('process changed during sample')
    return result


pid = int(sys.argv[1])
try:
    if pid <= 0:
        raise ValueError('positive pid required')
    system = platform.system()
    if system == 'Darwin':
        result = darwin(pid)
    elif system == 'Linux':
        result = linux(pid)
    else:
        raise RuntimeError('unsupported platform')
except Exception:
    result = {'state': 'unknown', 'pid': pid, 'reason': 'kernel identity unavailable'}
print(json.dumps(result))
