"""Single filesystem RPC after setpriv + Landlock. Never follow a workload symlink.

The broker selects the roots, not the request. Every transition anchors to a
directory fd; recursive helpers never fall back to pathname-based traversal.
"""
import base64
import contextlib
import errno
import json
import os
import secrets
import signal
import stat
import sys

DIR = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
LEAF = os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
LIMIT = 96 * 1024 * 1024


def deny():
    raise PermissionError(errno.EACCES, "Path outside the tenant file allowlist")


def root_relative(roots, path, reading):
    if not isinstance(path, str) or not os.path.isabs(path) or ".." in path.split("/"):
        deny()
    path = os.path.normpath(path)
    for root in roots if reading else roots[:3]:
        if path == root:
            return root, []
        if path.startswith(root + "/"):
            return root, path[len(root)+1:].split("/")
    deny()


@contextlib.contextmanager
def parent_fd(roots, path, reading, parents=False):
    root, parts = root_relative(roots, path, reading)
    fd = os.open(root, os.O_PATH | DIR)
    try:
        for name in parts[:-1]:
            try:
                child = os.open(name, os.O_PATH | DIR, dir_fd=fd)
            except FileNotFoundError:
                if not parents:
                    raise
                try:
                    os.mkdir(name, 0o700, dir_fd=fd)
                except FileExistsError:
                    pass
                child = os.open(name, os.O_PATH | DIR, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd, parts[-1] if parts else "."
    finally:
        os.close(fd)


@contextlib.contextmanager
def opened(parent, name, flags, mode=0o600):
    fd = os.open(name, flags | LEAF, mode, dir_fd=parent)
    try:
        yield fd
    finally:
        os.close(fd)


def mode_opt(value, default):
    if value is None:
        return default
    mode = int(value, 8) if isinstance(value, str) else value
    if type(mode) is not int or not 0 <= mode <= 0o7777:
        raise ValueError("Invalid file mode")
    return mode


def bytes_result(b, encoding):
    if encoding is None or encoding == "buffer":
        return {"$bytes": base64.b64encode(b).decode("ascii")}
    if encoding == "hex":
        return b.hex()
    if encoding in ("base64", "base64url"):
        result = base64.b64encode(b) if encoding == "base64" else base64.urlsafe_b64encode(b).rstrip(b"=")
        return result.decode("ascii")
    return b.decode(encoding, "replace")


def rm_at(parent, name, recursive):
    st = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if not stat.S_ISDIR(st.st_mode):
        os.unlink(name, dir_fd=parent)
        return
    if not recursive:
        raise IsADirectoryError(errno.EISDIR, "Recursive option required")
    with opened(parent, name, os.O_RDONLY | DIR) as sub:
        for item in os.listdir(sub):
            rm_at(sub, item, True)
    os.rmdir(name, dir_fd=parent)


def cp_at(src, srcname, dst, dstname, opts, ancestors):
    # Do not dereference even relative leaf symlinks; reject rather than copy an
    # unexpected target. EEXIST handling also never follows destination symlinks.
    st = os.stat(srcname, dir_fd=src, follow_symlinks=False)
    if stat.S_ISLNK(st.st_mode):
        deny()
    if stat.S_ISDIR(st.st_mode):
        if not opts.get("recursive"):
            raise IsADirectoryError(errno.EISDIR, "Recursive option required")
        with opened(src, srcname, os.O_RDONLY | DIR) as sf:
            key = (os.fstat(sf).st_dev, os.fstat(sf).st_ino)
            if key in ancestors:
                raise ValueError("Recursive copy into itself")
            try:
                os.mkdir(dstname, 0o700, dir_fd=dst)
            except FileExistsError:
                pass
            with opened(dst, dstname, os.O_RDONLY | DIR) as df:
                new_key = (os.fstat(df).st_dev, os.fstat(df).st_ino)
                if key == new_key or new_key in ancestors:
                    raise ValueError("Recursive copy into itself")
                seen = ancestors | {key, new_key}
                for item in os.listdir(sf):
                    cp_at(sf, item, df, item, opts, seen)
        return
    if not stat.S_ISREG(st.st_mode):
        deny()
    with opened(src, srcname, os.O_RDONLY) as sf:
        actual = os.fstat(sf)
        if not stat.S_ISREG(actual.st_mode):
            deny()
        flags = os.O_WRONLY | os.O_CREAT
        if not opts.get("force", True):
            flags |= os.O_EXCL
        try:
            df = os.open(dstname, flags | LEAF, actual.st_mode & 0o777, dir_fd=dst)
        except FileExistsError:
            if opts.get("errorOnExist"):
                raise
            return
        try:
            out = os.fstat(df)
            if not stat.S_ISREG(out.st_mode) or (out.st_ino, out.st_dev) == (actual.st_ino, actual.st_dev):
                deny()
            os.ftruncate(df, 0)
            with os.fdopen(sf, "rb", closefd=False) as inp, os.fdopen(df, "wb", closefd=False) as dest:
                while True:
                    chunk = inp.read(65536)
                    if not chunk:
                        break
                    dest.write(chunk)
        finally:
            os.close(df)


def dispatch(roots, method, args):
    if method == "signal":
        pid, sig = args
        if type(pid) is not int or pid == 0 or sig not in (0, "SIGTERM", "SIGKILL"):
            raise ValueError("Invalid process signal")
        os.kill(pid, 0 if sig == 0 else getattr(signal, sig))
        return
    allowed = {"readFile", "readRange", "writeFile", "readdir", "mkdir", "mkdtemp", "rm", "unlink", "rename", "cp"}
    if method not in allowed:
        raise ValueError("Unsupported filesystem operation")
    source = args[0]
    opts = args[-1] if isinstance(args[-1], dict) else {}
    reading = method in ("readFile", "readRange", "readdir", "cp")
    with parent_fd(roots, source, reading, method == "mkdir" and opts.get("recursive")) as (src, name):
        if name == "." and not reading and method != "mkdir":
            deny()
        if method in ("readFile", "readRange"):
            with opened(src, name, os.O_RDONLY) as fd, os.fdopen(fd, "rb", closefd=False) as inp:
                st = os.fstat(fd)
                if not stat.S_ISREG(st.st_mode):
                    deny()
                if method == "readRange":
                    off, size = args[1:]
                    if type(off) is not int or off < 0 or type(size) is not int or not 0 < size <= 32*1024*1024:
                        raise ValueError("Invalid read range")
                    inp.seek(off)
                    return bytes_result(inp.read(size), None)
                limit = 64 * 1024 * 1024
                if st.st_size > limit:
                    raise ValueError("Regular file up to 64MiB required")
                data = inp.read(limit+1)
                if len(data) > limit:
                    raise ValueError("Regular file up to 64MiB required")
                enc = args[1] if len(args) > 1 and isinstance(args[1], str) else opts.get("encoding")
                return bytes_result(data, enc)
        if method == "writeFile":
            content = args[1]
            flag = opts.get("flag", "w")
            flags = {"w": os.O_CREAT | os.O_TRUNC, "wx": os.O_CREAT | os.O_EXCL,
                     "a": os.O_CREAT | os.O_APPEND, "ax": os.O_CREAT | os.O_EXCL | os.O_APPEND}
            if flag not in flags:
                raise ValueError("Unsupported file write flag")
            if isinstance(content, dict) and "$bytes" in content:
                content = base64.b64decode(content["$bytes"], validate=True)
            elif isinstance(content, str):
                enc = args[2] if len(args) > 2 and isinstance(args[2], str) else opts.get("encoding", "utf8")
                content = content.encode(enc)
            else:
                raise ValueError("Invalid file data")
            with opened(src, name, os.O_WRONLY | flags[flag], mode_opt(opts.get("mode"), 0o600)) as fd:
                if not stat.S_ISREG(os.fstat(fd).st_mode):
                    deny()
                with os.fdopen(fd, "wb", closefd=False) as out:
                    out.write(content)
        elif method == "readdir":
            if opts.get("recursive"):
                raise ValueError("Recursive readdir unsupported; enumerate a directory at a time")
            with opened(src, name, os.O_RDONLY | DIR) as fd:
                children = sorted(os.listdir(fd))
                if not opts.get("withFileTypes"):
                    return children
                result = []
                for child in children:
                    st = os.stat(child, dir_fd=fd, follow_symlinks=False)
                    result.append(dict(name=child, file=stat.S_ISREG(st.st_mode), directory=stat.S_ISDIR(st.st_mode), symlink=stat.S_ISLNK(st.st_mode)))
                return result
        elif method == "mkdir":
            try:
                os.mkdir(name, mode_opt(opts.get("mode"), 0o700), dir_fd=src)
            except FileExistsError:
                if not opts.get("recursive"):
                    raise
                with opened(src, name, os.O_PATH | DIR):
                    pass
        elif method == "mkdtemp":
            for _ in range(64):
                suffix = secrets.token_hex(4)
                try:
                    os.mkdir(name + suffix, 0o700, dir_fd=src)
                    return source + suffix
                except FileExistsError:
                    pass
            raise FileExistsError(errno.EEXIST, "Could not allocate a private temp directory")
        elif method == "unlink":
            os.unlink(name, dir_fd=src)
        elif method == "rm":
            try:
                rm_at(src, name, opts.get("recursive", False))
            except FileNotFoundError:
                if not opts.get("force"):
                    raise
        else:
            with parent_fd(roots, args[1], False) as (dst, other):
                if other == ".":
                    deny()
                if method == "rename":
                    os.rename(name, other, src_dir_fd=src, dst_dir_fd=dst)
                else:
                    if opts.get("dereference") or os.path.commonpath([args[1], source]) == os.path.normpath(source):
                        deny()
                    cp_at(src, name, dst, other, opts, set())


def main():
    if len(sys.argv) not in (4,5) or os.getuid() < 10001 or os.getuid() != os.geteuid():
        raise ValueError("Tenant filesystem identity missing")
    os.umask(0o077)
    if len(sys.argv) == 5 and sys.argv[4] == "--clear-keys":
        roots = [*sys.argv[1:4], "/app/extension"]
        dispatch(roots, "rm", [os.path.join(roots[2],"keys"), {"recursive":True,"force":True}])
        return {}
    data = sys.stdin.buffer.read(LIMIT+1)
    if len(data) > LIMIT:
        raise ValueError("Cloud request too large")
    req = json.loads(data)
    try:
        value = dispatch([*sys.argv[1:], "/app/extension"], req["method"], req["args"])
    except FileNotFoundError:
        if req["method"] != "rm" or not (len(req["args"]) > 1 and isinstance(req["args"][1],dict) and req["args"][1].get("force")):
            raise
        value = None
    return {"value": value}


if __name__ == "__main__":
    try:
        print(json.dumps(main(), separators=(",", ":")))
    except Exception as exc:
        number = getattr(exc, "errno", None)
        code = "EACCES" if number in (errno.EXDEV, errno.ELOOP, errno.ENOTDIR) else errno.errorcode.get(number, "EINVAL")
        print(json.dumps({"code": code, "error": f"Tenant file operation failed ({code})"}))
        sys.exit(1)
