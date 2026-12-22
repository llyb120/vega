// Non-setuid launcher, entered via setpriv before tenant variables or program.
// Linux only. There is deliberately no directory-only or unsandboxed path.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/landlock.h>
#include <linux/openat2.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef LANDLOCK_ACCESS_FS_TRUNCATE
#define LANDLOCK_ACCESS_FS_TRUNCATE (1ULL << 14)
#endif
#define R LANDLOCK_ACCESS_FS_READ_FILE
#define X LANDLOCK_ACCESS_FS_EXECUTE
#define RD (R | LANDLOCK_ACCESS_FS_READ_DIR)
#define W (LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE)
#define PRIVATE (RD | X | W | LANDLOCK_ACCESS_FS_REFER | LANDLOCK_ACCESS_FS_REMOVE_DIR | \
                 LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_MAKE_DIR | \
                 LANDLOCK_ACCESS_FS_MAKE_REG | LANDLOCK_ACCESS_FS_MAKE_SOCK | \
                 LANDLOCK_ACCESS_FS_MAKE_FIFO | LANDLOCK_ACCESS_FS_MAKE_SYM)

#include "cloud-metadata.h"

static void failed(const char *op) { perror(op); _exit(125); }

// No directory walk, realpath, mount inventory or existence checks outside the
// enumerated entries. Reject symlink components rather than following image
// configuration aliases into an unapproved mount. Grant only the pinned inode.
static void allow(int rules, const char *p, uint64_t rights, int optional) {
    const struct open_how how = {
        .flags = O_PATH | O_CLOEXEC | ((rights & LANDLOCK_ACCESS_FS_READ_DIR) ? O_DIRECTORY : 0),
        .resolve = RESOLVE_NO_SYMLINKS
    };
    int fd = syscall(SYS_openat2, AT_FDCWD, p, &how, sizeof(how));
    if (fd < 0) {
        if (optional && (errno == ENOENT || errno == ELOOP || errno == ENOTDIR)) return;
        failed("open approved runtime resource");
    }
    const struct landlock_path_beneath_attr rule = {.parent_fd = fd, .allowed_access = rights};
    if (syscall(SYS_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &rule, 0)) failed("add filesystem allow rule");
    close(fd);
}

int main(int argc, char **argv) {
    const int notify = argc > 1 && !strcmp(argv[1], "--notify");
    if (notify) { argv++; argc--; }
    const int check = argc == 2 && !strcmp(argv[1], "--check-kernel");
    if ((!check && argc < 5) || !getuid() || getuid() != geteuid()) return 125;
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)) failed("no_new_privs");
    if (syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION) < 3) return 77;
    const struct landlock_ruleset_attr attr = {
        .handled_access_fs = PRIVATE | LANDLOCK_ACCESS_FS_MAKE_CHAR | LANDLOCK_ACCESS_FS_MAKE_BLOCK
    };
    int rules = syscall(SYS_landlock_create_ruleset, &attr, sizeof(attr), 0);
    if (rules < 0) failed("create filesystem policy");
    if (!check) {
        // The broker supplies these paths under a root-owned guard; never take
        // the allowlist from request.cwd, HOME, TMPDIR, command or arguments.
        for (int i = 1; i <= 3; i++) allow(rules, argv[i], PRIVATE, 0);
        const char *exec_dirs[] = {
            "/usr/bin", "/usr/lib", "/usr/lib64", "/usr/libexec", "/usr/local/bin",
            "/usr/local/lib", "/usr/local/go", NULL
        };
        const char *read_dirs[] = {
            "/app/extension", "/usr/share/fonts", "/usr/share/fontconfig", "/usr/share/locale",
            "/usr/share/zoneinfo", "/usr/share/git-core", "/usr/share/gitweb", "/usr/share/terminfo",
            "/usr/share/ca-certificates", "/etc/ssl/certs", "/etc/fonts", "/etc/chromium.d",
            "/etc/chromium/policies", "/var/cache/fontconfig", NULL
        };
        const char *files[] = {
            "/app/docker/cloud-run.mjs", "/app/docker/cloud-files.py", "/app/shared/cloud-wire.mjs",
            "/etc/ld.so.cache", "/etc/hosts", "/etc/resolv.conf", "/etc/nsswitch.conf",
            "/etc/passwd", "/etc/group", "/etc/gai.conf", "/etc/hostname", "/etc/services",
            "/etc/ssl/openssl.cnf", "/etc/ssh/ssh_config", "/etc/mime.types",
            "/proc/cpuinfo", "/proc/meminfo", "/dev/random", "/dev/urandom", NULL
        };
        for (int i = 0; exec_dirs[i]; i++) allow(rules, exec_dirs[i], RD | X, 1);
        for (int i = 0; read_dirs[i]; i++) allow(rules, read_dirs[i], RD, 1);
        for (int i = 0; files[i]; i++) allow(rules, files[i], R, 1);
        allow(rules, "/dev/null", R | W, 0);
        allow(rules, "/dev/zero", R | W, 0);
    }
    if (syscall(SYS_landlock_restrict_self, rules, 0)) failed("enforce filesystem policy");
    close(rules);
    if (check) return 0; // Actual installation, not merely an ABI version read.
    int command_index = 4;
    if (!strcmp(argv[4], "--chdir")) {
        if (argc < 8 || strlen(argv[5]) != 1 || argv[5][0] < '0' || argv[5][0] > '2' || argv[6][0] == '/') return 126;
        struct open_how dir = {.flags=O_PATH | O_DIRECTORY | O_CLOEXEC, .resolve=RESOLVE_NO_SYMLINKS};
        int anchor = syscall(SYS_openat2, AT_FDCWD, argv[1+argv[5][0]-'0'], &dir, sizeof(dir));
        if (anchor < 0) return 126;
        dir.resolve |= RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS;
        int cwd = syscall(SYS_openat2, anchor, argv[6], &dir, sizeof(dir)); close(anchor);
        if (cwd < 0 || fchdir(cwd) < 0) { fputs("Cloud working directory outside allowed scope or unavailable\n", stderr); return 126; }
        close(cwd);
        command_index = 7; // child inherits the pinned directory, never chdir by untrusted pathname
    }
    if (notify) {
        const unsigned char ok = 1;
        if (write(5, &ok, 1) != 1) failed("notify policy installed");
        close(5); // Never exposed to the user program.
    }
    if (!strcmp(argv[4], "--metadata")) return metadata(argc, argv);
    execv(argv[command_index], &argv[command_index]);
    failed("start confined worker");
}
