/*
 * git-helper — a tiny signed third-party app-bundle executable that keeps the
 * helper bundle as Git's TCC responsible process.
 *
 * Why: macOS TCC refuses to prompt for Apple platform binaries such as
 * /usr/bin/git ("Platform binary prompting is 'Deny'"). The existing disclaim
 * helper execs the target with responsibility_spawnattrs_setdisclaim, making
 * /usr/bin/git responsible for itself; on a removable volume that turns into a
 * silent EPERM instead of the one-time permission prompt a third-party app
 * gets. This helper is itself a Developer-ID-signed app bundle under
 * Contents/Resources/app/bin, so when coreSpawn runs `disclaim <git-helper>
 * /usr/bin/git ...` the helper becomes responsible for itself and forks Git as
 * its child (refusing any other target). TCC attributes Git's access to this
 * bundle, shows the usage-description
 * prompt once, and remembers the grant in System Settings -> Privacy &
 * Security -> Files & Folders. Git's own children (hooks, fsmonitor, filters)
 * inherit the helper's identity, never Agetor's.
 *
 * The helper stays alive as the parent and waits for Git, forwarding the
 * signals coreSpawn uses to stop a timed-out Git command and returning the
 * child's exit status. Exec'ing Git in place would replace the bundle image
 * and lose the third-party responsible process.
 */

#include <errno.h>
#include <limits.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

static volatile sig_atomic_t child_pid = -1;
static const char *const TRUSTED_GIT = "/usr/bin/git";

static void forward_signal(int sig) {
    pid_t pid = (pid_t)child_pid;
    if (pid > 0) kill(pid, sig);
}

int main(int argc, char **argv) {
    if (argc < 2) {
        fprintf(stderr, "usage: git-helper <command> [args...]\n");
        return 2;
    }

    /* Enforce the grant boundary at the launch point: only Apple's trusted
     * /usr/bin/git may run under this bundle's TCC identity. A planted binary
     * that happens to be named `git` stays on the direct disclaim path. We
     * resolve both paths and exec the fixed trusted path, never argv[1], so a
     * symlink swap after this check cannot redirect the exec. */
    char trusted[PATH_MAX];
    char target[PATH_MAX];
    if (realpath(TRUSTED_GIT, trusted) == NULL) {
        fprintf(stderr, "git-helper: cannot resolve %s: %s\n", TRUSTED_GIT, strerror(errno));
        return 126;
    }
    if (realpath(argv[1], target) == NULL || strcmp(trusted, target) != 0) {
        fprintf(stderr, "git-helper: refusing %s (only %s may run under this helper)\n",
                argv[1], TRUSTED_GIT);
        return 126;
    }

    /* Block the forwarded signals across fork + handler installation so a
     * signal sent early in the spawn is not lost or handled before child_pid
     * is set. */
    sigset_t blocked, previous;
    sigemptyset(&blocked);
    sigaddset(&blocked, SIGTERM);
    sigaddset(&blocked, SIGINT);
    sigaddset(&blocked, SIGHUP);
    sigaddset(&blocked, SIGQUIT);
    if (sigprocmask(SIG_BLOCK, &blocked, &previous) != 0) {
        fprintf(stderr, "git-helper: sigprocmask: %s\n", strerror(errno));
        return 127;
    }

    pid_t child = fork();
    if (child < 0) {
        fprintf(stderr, "git-helper: fork: %s\n", strerror(errno));
        return 127;
    }
    if (child == 0) {
        sigprocmask(SIG_SETMASK, &previous, NULL);
        signal(SIGTERM, SIG_DFL);
        signal(SIGINT, SIG_DFL);
        signal(SIGHUP, SIG_DFL);
        signal(SIGQUIT, SIG_DFL);
        execv(TRUSTED_GIT, &argv[1]);
        int err = errno;
        fprintf(stderr, "git-helper: exec %s failed: %s\n", TRUSTED_GIT, strerror(err));
        _exit(err == ENOENT ? 127 : 126);
    }

    child_pid = child;

    struct sigaction action;
    memset(&action, 0, sizeof(action));
    action.sa_handler = forward_signal;
    sigemptyset(&action.sa_mask);
    action.sa_flags = SA_RESTART;
    sigaction(SIGTERM, &action, NULL);
    sigaction(SIGINT, &action, NULL);
    sigaction(SIGHUP, &action, NULL);
    sigaction(SIGQUIT, &action, NULL);

    sigprocmask(SIG_SETMASK, &previous, NULL);

    int status = 0;
    for (;;) {
        pid_t done = waitpid(child, &status, 0);
        if (done == child) break;
        if (done < 0 && errno == EINTR) continue;
        fprintf(stderr, "git-helper: waitpid: %s\n", strerror(errno));
        return 127;
    }
    child_pid = -1;

    if (WIFEXITED(status)) return WEXITSTATUS(status);
    if (WIFSIGNALED(status)) {
        int sig = WTERMSIG(status);
        signal(sig, SIG_DFL);
        raise(sig);
        return 128 + sig;
    }
    return 1;
}
