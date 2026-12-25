# Cleanup

The coordinator, implementer, and independent reviewer each own their cleanup. Verify it on success, failure, cancellation, and resumption after an interruption.

## Ownership

- Record the task, owner, and exact name, ID, or path of each disposable resource as you create it. Use unique names for each run. Keep the record outside the scratch directory so it survives interruptions. An existing task evidence record there is a suitable place; a second file is not required.
- Before starting more work or resuming, check the record for your completed runs. Remove only resources you can match to your own finished work.
- Preserve active or unowned work, existing stopped databases, shared caches, and review evidence.
- Never delete by glob or guess ownership. This rule grants no new permission to delete data.
- Leave task worktrees to Vega lifecycle management.

## Containers and volumes

- Start temporary containers with `docker run --rm`. While they are running, record the container IDs and all mounted volume names with `docker inspect`, including anonymous volumes created by the image.
- For explicit removal of your own disposable container, use `docker rm -fv <container>`.
- Give each disposable Compose run its own project name and volumes. Verify all affected resources belong to this run before using `docker compose -p <project> down -v`. A unique project name alone does not isolate volumes with explicit names.
- Record named volumes at creation. Remove any remaining disposable ones you created with `docker volume rm <volume>`.
- Check the recorded IDs with `docker container inspect` and `docker volume inspect`. Confirm absence for every disposable container, anonymous volume, and named volume in your record. A connection or permission error leaves cleanup unverified.
- Never run `docker system prune`, `docker container prune`, or any other global prune.

## Scratch and caches

- Use a unique scratch directory outside every repository, under the external Vega cache. Keep verification and review copies, temporary `node_modules`, `NODE_COMPILE_CACHE`, raw `out/` output, and large logs inside it.
- Leave no disposable files in `.tmp/`. Never use `~/.cache/svega/` as a permanent workspace.
- Save concise proof outside scratch, then remove it immediately. Use a `finally` block or a shell trap like this one. Confirm the absolute cache path is trusted and outside the worktree first.

~~~sh
(
  set -eu
  root="${SVEGA_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/svega}/scratch"
  mkdir -p "$root"
  scratch=
  trap 'if [ -n "$scratch" ]; then rm -r -- "$scratch" </dev/null && [ ! -e "$scratch" ] || exit 1; fi' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  scratch=$(mktemp -d "$root/check.XXXXXXXX") || { scratch=; exit 1; }
  readonly scratch
  printf 'Allocated %s\n' "$scratch"
  TMPDIR="$scratch" NODE_COMPILE_CACHE="$scratch/compile" your-command
)
~~~

If allocation fails, do not trust or remove any path that `mktemp` printed.

A forced stop can skip traps. Reconcile every allocation with the record when resuming.

## Browsers

- In Playwright or Chrome scripts, call `await browser.close()` in a `finally` block.
- Close only browsers you launched and remove only profiles you created after shutdown. Never use `kill -9`.

## Completion

- Verify that every recorded disposable resource is gone, including after a failure or interruption.
- Include a cleanup line with the resources removed and how you checked them. Report `none` if you created nothing.
- If removal or verification is missing or fails, the work stays incomplete. Report the blocker and the exact resource.
- At a handoff, pass on the record of anything that remains.
- The coordinator must reconcile every role’s record and verify cleanup before closing the task, including stopped, cancelled, and superseded workers. A passing test or review alone cannot close the task.
