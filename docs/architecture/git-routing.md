# Git routing

Svega answers a small set of Git commands inside its own process and sends every other command to the installed Git.

The in-process route accepts named reads such as `rev-parse`, `status`, `diff` and `merge-base`. It also accepts the few writes that production needs, which are `add`, `commit`, `read-tree`, `push`, deleting a branch, and adding or removing a worktree. The command is identified after global options are skipped. Anything unknown goes to the installed Git once with its arguments unchanged.

Merge, cherry-pick, reset, rebase, clean, mv, rm, checkout, switch and restore always use the installed Git in production. In-process versions of these commands remain only for test preparation.

A fast path may decline only before it changes anything. Once it has tried to write, a failure is reported with its original cause and no second attempt is made. This holds even when a partly created worktree has been cleaned up.

Set `SVEGA_NATIVE_GIT=1` to turn off the fast paths, including direct commits, snapshots, worktree changes and finding the repository root. Trust checks and locks still run, and the installed Git finds the repository root. Candidate workspaces follow the same switch: the installed Git creates the private repository, reads commits and trees, merges, checks out, verifies the checkout and lists changed paths, even when an earlier call filled the in-process caches. Svega still writes the workspace's object alternates, shallow file and detached `HEAD` itself.

Two tests list every production Git command that is not a fast read. `src/core/git-calls.test.ts` covers `src/core`, and `src/core/git-other-calls.test.ts` covers the rest. A new command must be reviewed and added to the matching list. The scan follows constant arrays and known wrappers. It cannot see a program name or command that is built at run time.
