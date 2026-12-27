# Check nine bug candidates offline

This example records nine synthetic calculator changes with the real Vega CLI. It then runs the original test and a separate acceptance test against each candidate implementation.

## Run it

Use a POSIX system with Node.js 22 or later, npm and Git 2.28 or later. Review this checkout first, because the example runs its code.

The example ignores your `PATH`. It looks for `node`, `npm` and `git` only in the directory of the running Node executable, then `/usr/bin`, then `/bin`. Run `node -p process.execPath` to see that executable. Both npm and Git must be in one of these directories.

1. Run `npm ci` and `npm run build` at the root of the checkout. Build again after any source change.
2. Run `node examples/repro-verification/observe.mjs` with no arguments.

The example refuses arguments, and it refuses a Vega cache inside this checkout. Set `SVEGA_CACHE_DIR` to an external directory if needed.

## Read the result

The command prints one JSON document. It exits 0 only when `matched` is true, 1 when an observation differs, and 2 when it refuses to start. If SIGHUP, SIGINT or SIGTERM stops it during a case, it prints no JSON and exits 129, 130 or 143. If it cannot remove a case directory, it prints no JSON and exits 1, or 129, 130 or 143 if one of those signals also arrived. If more than one of these signals arrives, the first one delivered sets the status.

| Cases | Expected `kind` | Expected `failed` |
| --- | --- | --- |
| 1, 2, 6, 8 | `pass` | none |
| 3, 4, 5 | `fail` | `regression`, `acceptance` |
| 7 | `fail` | `acceptance` |
| 9 | `fail` | `regression` |

- `taskPassed` is the result of `svega task run-checks`. It is separate from `kind`, and it is `null` if the case stopped on an error.
- `runs` holds the exit code and TAP result lines of three separate Node processes: the old code with the old test, the candidate with the old test, and the candidate with the acceptance test.
- `controls` repeats the check with a missing approval, a stale gate and a stale target. Each must hold with zero source reads and zero test processes.
- `reason` explains a `hold`. A hold never counts as a pass. If npm fails before the original test reports its failure, the row holds, even if Vega recorded that exit as a proof. If a later Vega version rejects one of these candidates earlier, the row holds and this example needs another review.

## What is fixed

The cases come from [cases.mjs](cases.mjs) and the reviewed outcomes from [expected.json](expected.json). The expected outcomes are read only after all cases have run. The test command, file paths, Git identity and dates are also fixed.

Each case uses a new private directory under the Vega cache, with its own repository, home, configuration and cache. The directory is removed when the case ends. If that removal fails, the example starts no other case and names the directory on stderr. It does not retry, so fix the cause and delete that directory yourself.

After a closed terminal (SIGHUP), Ctrl-C (SIGINT) or SIGTERM, the example finishes the current case, removes that case's directory and starts no other case. This can take a while if a child process is slow, and sending another of these signals does not speed it up. It never touches directories from other runs. If removal fails after the terminal has closed, you may not see the message that names the directory.

A hard stop, such as SIGKILL, a crash or a power loss, skips this cleanup. So does any other signal that ends the process, such as SIGQUIT. The `repro-example-*` directory then stays under the Vega cache. Delete it yourself once no run is using it.

The example sets npm to offline mode, installs no packages, adds no Git remote and passes no credentials. It grants no trust and changes no permissions.

## Limits

- The acceptance test adds two examples with a negative first operand. It does not specify all arithmetic. Correct here means agreement with these fixtures.
- The approved file digests come from this reviewed fixture data. The example does not show how to approve changes in another project.
- Private directories are not a sandbox. Do not use this example to run code you have not reviewed.
- The example makes no comparison with running the same tests directly in CI.
