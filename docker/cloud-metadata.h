// Fixed filesystem RPCs for operations Landlock alone does not mediate.
// Resolve exactly once, relative to a pinned broker-selected directory fd.
// Never canonicalize the target using realpath() or follow a symlink out to
// discover that it was outside scope after the fact.
#include <sys/stat.h>
#include <stdlib.h>
#include <limits.h>

static int rpc_error(int e) {
    const char *code = e == ENOENT ? "ENOENT" : e == ENOTDIR ? "ENOTDIR" :
        e == EINVAL ? "EINVAL" : e == ENAMETOOLONG ? "ENAMETOOLONG" :
        e == ENOSYS ? "ENOSYS" : "EACCES";
    printf("{\"error\":\"File operation denied or unavailable (%s)\",\"code\":\"%s\"}", code, code);
    return 1;
}
static void json_chars(const unsigned char *p) {
    for (; *p; p++) {
        if (*p == '"' || *p == '\\') putchar('\\'), putchar(*p);
        else if (*p < 32) printf("\\u%04x", *p);
        else putchar(*p);
    }
}
static int metadata(int argc, char **argv) {
    if (argc != 9 || strlen(argv[6]) != 1 || argv[6][0] < '0' || argv[6][0] > '3') return rpc_error(EINVAL);
    const int index = argv[6][0] - '0';
    const char *root = index == 3 ? "/app/extension" : argv[1 + index];
    const char *op = argv[5], *relative = argv[7];
    if (!*relative || *relative == '/') return rpc_error(EACCES);
    const int chmod_op = !strcmp(op, "chmod");
    if (chmod_op && index == 3) return rpc_error(EACCES);
    const struct open_how root_how = {.flags=O_PATH | O_DIRECTORY | O_CLOEXEC, .resolve=RESOLVE_NO_SYMLINKS};
    int dir = syscall(SYS_openat2, AT_FDCWD, root, &root_how, sizeof(root_how));
    if (dir < 0) return rpc_error(errno);
    const int link_itself = !strcmp(op, "lstat") || !strcmp(op, "readlink");
    struct open_how how = {
        .flags = (chmod_op ? (O_RDONLY | O_NONBLOCK) : O_PATH) | O_CLOEXEC | (link_itself ? O_NOFOLLOW : 0),
        .resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS
    };
    const int fd = syscall(SYS_openat2, dir, relative, &how, sizeof(how));
    const int saved = errno; close(dir);
    if (fd < 0) return rpc_error(saved);
    if (!strcmp(op, "stat") || !strcmp(op, "lstat")) {
        struct stat s;
        if (fstat(fd, &s) != 0) return rpc_error(errno);
        printf("{\"value\":{\"size\":%lld,\"mode\":%u,\"uid\":%u,\"gid\":%u,\"mtimeMs\":%.6f,"
               "\"file\":%s,\"directory\":%s,\"symlink\":%s}}",
               (long long)s.st_size, (unsigned)s.st_mode, (unsigned)s.st_uid, (unsigned)s.st_gid,
               (double)s.st_mtim.tv_sec*1000 + (double)s.st_mtim.tv_nsec/1e6,
               S_ISREG(s.st_mode) ? "true" : "false", S_ISDIR(s.st_mode) ? "true" : "false",
               S_ISLNK(s.st_mode) ? "true" : "false");
    } else if (!strcmp(op, "access") || chmod_op) {
        char *end; errno = 0;
        const long mode = strtol(argv[8], &end, 10);
        if (!*argv[8] || *end || errno || mode < 0 || mode > (chmod_op ? 07777 : 7)) return rpc_error(EINVAL);
        if (chmod_op ? fchmod(fd, (mode_t)mode) :
            syscall(SYS_faccessat2, fd, "", (int)mode, AT_EMPTY_PATH | AT_EACCESS)) return rpc_error(errno);
        fputs("{}", stdout);
    } else if (!strcmp(op, "realpath") || !strcmp(op, "readlink")) {
        char target[PATH_MAX + 1];
        if (!strcmp(op, "readlink")) {
            ssize_t n = readlinkat(fd, "", target, sizeof(target)-1);
            if (n < 0) return rpc_error(errno);
            if (n == (ssize_t)sizeof(target)-1) return rpc_error(ENAMETOOLONG);
            target[n] = 0;
        } else {
            // Read the name of OUR descriptor. Does not resolve any symlink in
            // the user-supplied path or inspect its target.
            char descriptor[64];
            snprintf(descriptor, sizeof(descriptor), "/proc/self/fd/%d", fd);
            ssize_t n = readlink(descriptor, target, sizeof(target)-1);
            if (n < 0) return rpc_error(errno);
            if (n == (ssize_t)sizeof(target)-1) return rpc_error(ENAMETOOLONG);
            target[n] = 0;
            // A concurrent rename/deletion is not authorization for a different path.
            char expected[PATH_MAX + 1];
            int len = !strcmp(relative, ".") ? snprintf(expected,sizeof(expected),"%s",root) :
                snprintf(expected,sizeof(expected),"%s/%s",root,relative);
            if (len < 0 || len >= (int)sizeof(expected) || strcmp(expected,target)) return rpc_error(EACCES);
        }
        fputs("{\"value\":\"", stdout); json_chars((unsigned char *)target); fputs("\"}", stdout);
    } else return rpc_error(EINVAL);
    close(fd);
    return 0;
}
