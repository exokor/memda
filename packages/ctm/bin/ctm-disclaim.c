// ctm-disclaim — run a command as its OWN TCC "responsible process".
//
// macOS attributes Screen Recording (and other TCC permissions) to the *responsible
// process*, which children inherit from their parent — all the way up to the launchd
// daemon. CTM runs from a self-signed .app bundle (com.memda.ctm) that macOS won't let a
// background daemon grant a Screen Recording prompt for, so `screencapture` it spawns is
// denied. But the user's real `node` binary is already granted Screen Recording.
//
// responsibility_spawnattrs_setdisclaim() (the same private spawn attribute LaunchServices
// uses when it `open`s an app) breaks the inheritance: the spawned process becomes its own
// responsible process. So `ctm-disclaim <real-node> -e "<run screencapture>"` makes that
// node its own responsible identity (the granted "node"), and the screencapture it spawns
// inherits that granted identity instead of com.memda.ctm.
//
// Usage: ctm-disclaim <command> [args...]   (exits with the command's exit status)

#include <spawn.h>
#include <sys/wait.h>
#include <unistd.h>
#include <stdio.h>

extern int responsibility_spawnattrs_setdisclaim(posix_spawnattr_t *attrs, int disclaim);

int main(int argc, char **argv, char **envp) {
    if (argc < 2) {
        fprintf(stderr, "usage: ctm-disclaim <command> [args...]\n");
        return 2;
    }
    posix_spawnattr_t attr;
    posix_spawnattr_init(&attr);
    responsibility_spawnattrs_setdisclaim(&attr, 1);
    pid_t pid;
    int rc = posix_spawnp(&pid, argv[1], NULL, &attr, &argv[1], envp);
    posix_spawnattr_destroy(&attr);
    if (rc != 0) {
        fprintf(stderr, "ctm-disclaim: spawn failed (%d)\n", rc);
        return rc;
    }
    int status;
    if (waitpid(pid, &status, 0) < 0) return 1;
    return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}
