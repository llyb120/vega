// Runs after setpriv, before Node loads the worker or sees any task-controlled
// environment. The kernel applies the same policy to every subsequent exec.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/landlock.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

// Bookworm build headers can predate ABI 3. Runtime support is probed separately.
#ifndef LANDLOCK_ACCESS_FS_TRUNCATE
#define LANDLOCK_ACCESS_FS_TRUNCATE (1ULL << 14)
#endif

#define READ (LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR)
#define WRITE (LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE)
#define WORK (READ | WRITE | LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_REFER | \
              LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE | \
              LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG | \
              LANDLOCK_ACCESS_FS_MAKE_SOCK | LANDLOCK_ACCESS_FS_MAKE_FIFO | \
              LANDLOCK_ACCESS_FS_MAKE_SYM)

static void fail(const char *operation) {
    perror(operation);
    exit(125);
}

static void allow(int ruleset, const char *path, uint64_t access, int optional) {
    int fd = open(path, O_PATH | O_CLOEXEC);
    if (fd < 0) {
        if (optional && errno == ENOENT) return;
        fail(path);
    }
    const struct landlock_path_beneath_attr rule = {
        .allowed_access = access, .parent_fd = fd
    };
    if (syscall(SYS_landlock_add_rule, ruleset, LANDLOCK_RULE_PATH_BENEATH, &rule, 0))
        fail(path);
    close(fd);
}

int main(int argc, char **argv) {
    if (argc == 2 && !strcmp(argv[1], "--probe")) {
        long abi = syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
        if (abi < 0 && errno != ENOSYS && errno != EOPNOTSUPP && errno != EPERM)
            fail("Landlock ABI probe");
        return abi >= 3 ? 0 : 77;
    }
    if (argc < 5 || getuid() < 10001 || geteuid() != getuid()) return 125;
    const int browser = !strcmp(argv[2], "browser");
    if (!browser && strcmp(argv[2], "task")) return 125;
    const struct landlock_ruleset_attr attr = {
        .handled_access_fs = WORK | LANDLOCK_ACCESS_FS_MAKE_CHAR | LANDLOCK_ACCESS_FS_MAKE_BLOCK
    };
    int ruleset = syscall(SYS_landlock_create_ruleset, &attr, sizeof(attr), 0);
    if (ruleset < 0) fail("landlock_create_ruleset");

    // argv[1] is the root-owned guard, never a user-supplied cwd, HOME or TMPDIR.
    allow(ruleset, argv[1], WORK, 0);
    allow(ruleset, "/usr", READ | LANDLOCK_ACCESS_FS_EXECUTE, 0);
    allow(ruleset, "/tmp", WORK, 0);
    allow(ruleset, "/dev/shm", WORK, 1);
    // Chromium sets up its own user namespace by writing UID/GID mappings.
    // Only the private browser gets procfs writes subject to normal UID checks.
    allow(ruleset, "/proc", READ | (browser ? LANDLOCK_ACCESS_FS_WRITE_FILE : 0), 0);

    // Keep system libraries, browser resources and the resolver working.
    // Do not grant blanket access to /etc, /app, /run, /var or other mounts.
    const char *dirs[] = {
        "/app/extension", "/etc/ssl/certs", "/etc/fonts", "/etc/chromium",
        "/etc/chromium.d", "/etc/ssh/ssh_config.d", "/var/cache/fontconfig",
        "/sys/devices", "/sys/fs/cgroup", NULL
    };
    const char *files[] = {
        "/app/docker/cloud-worker.mjs", "/app/docker/cloud-run.mjs", "/app/shared/cloud-wire.mjs",
        "/etc/ld.so.cache", "/etc/hostname", "/etc/hosts", "/etc/resolv.conf",
        "/etc/nsswitch.conf", "/etc/gai.conf", "/etc/host.conf", "/etc/services",
        "/etc/protocols", "/etc/passwd", "/etc/group", "/etc/localtime", "/etc/timezone",
        "/etc/os-release", "/etc/debian_version", "/etc/ssl/openssl.cnf", "/etc/mime.types",
        "/etc/ssh/ssh_config", "/etc/gitconfig", "/etc/pip.conf", "/dev/urandom", "/dev/random", NULL
    };
    const char *devices[] = { "/dev/null", "/dev/zero", "/dev/full", "/dev/tty", "/dev/ptmx", NULL };
    for (size_t i = 0; dirs[i]; i++) allow(ruleset, dirs[i], READ, 1);
    for (size_t i = 0; files[i]; i++) allow(ruleset, files[i], LANDLOCK_ACCESS_FS_READ_FILE, 1);
    for (size_t i = 0; devices[i]; i++) allow(ruleset, devices[i], LANDLOCK_ACCESS_FS_READ_FILE | WRITE, 1);
    allow(ruleset, "/dev/pts", READ | WRITE, 1);

    if (syscall(SYS_landlock_restrict_self, ruleset, 0)) fail("landlock_restrict_self");
    close(ruleset);
    execv(argv[3], &argv[3]);
    fail("exec cloud worker");
}
