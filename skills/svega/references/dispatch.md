# Dispatch records

`svega task dispatch` records which supervisor asked for which worker. It starts, stops, and queries no worker. These records grant no permission. Route choice, failure, retry, and approval rules stay as written in the skill and playbooks.

## Read

Run this in the target repository before any write, launch, or replacement. It does not change dispatch state. Keep the JSON private because it can contain host receipts.

    svega task dispatch --json

It prints `repo` and `state`. A `null` state means this local Vega cache holds no record. Otherwise `state` holds `repo`, `owner`, `generation`, and `requests`. Each request holds `requestId`, `taskId`, `stage`, `observedHead`, `expiresAt`, `status`, and after confirmation `receipt`.

| Read result | What to do |
| --- | --- |
| Success | Compare every request with the host records, active workers, and task ledger. |
| The installed `svega` has no `task dispatch` action | Use a separate manual inventory of tasks, workers, branches, and host receipts. |
| The action exists and the read fails | Hold. Start and replace nothing. Keep the state file as it is and report the error. |

A missing record proves nothing about the host. Work can predate the record, come from a manual launch, or be recorded in another cache or on another machine. Inventory the host before reserving.

## Write

Send one flat JSON object on stdin.

    svega task dispatch --action - --json

Every action has `kind`, `repo`, `owner`, and `generation`. Copy `repo` from the read. Once state exists, keep the exact `owner` and `generation` assigned to you. Stop on a mismatch. Send exactly the listed fields, each once. The CLI supplies the clock, so send no `now` field.

| `kind` | Added fields | Effect |
| --- | --- | --- |
| `reserve` | `requestId`, `taskId`, `stage`, `observedHead`, `expiresAt` | Creates a `reserved` request. |
| `issue` | `requestId` | Moves `reserved` to `issued` before the deadline. |
| `expire` | `requestId` | At or after the deadline, moves `reserved` to `released` and `issued` to `unknown`. Other statuses stay. |
| `uncertain` | `requestId` | Moves `issued` to `unknown`. |
| `confirm` | `requestId`, `receipt` | Moves `issued` or `unknown` to `confirmed`. |
| `complete` | `requestId`, `receipt` | Moves `confirmed` to `completed` with the same receipt. |
| `handoff` | `nextOwner` | Changes the owner and adds 1 to the generation. |

`taskId` looks like `task-1`. `stage` is `design`, `implement`, `full-check`, `review`, or `land`. `observedHead` is the full lowercase commit ID. `expiresAt` is a positive integer in milliseconds since the Unix epoch. `receipt` is the identifier the host returned for this launch. One receipt belongs to one request.

A success exits 0 and prints `repo`, `changed`, and `state`. A refused write exits nonzero with an error on stderr. On any error, read again before doing anything else.

## Reserve, issue, and start once

1. Reserve when the read and the host inventory show no outstanding worker for the task. The first write on a `null` state is a `reserve` with `generation` 1 and your supervisor name as `owner`. A task holds one `reserved`, `issued`, `unknown`, or `confirmed` request at a time. A `completed` request bars a new reservation for that task, stage, and head together. A `released` request ID cannot be reused. New `full-check` reservations share one slot across the local ledger.
2. Issue when you are ready to start the worker now. `reserve` and `issue` verify the task stage, absence of an active run, registered clean worktree and branch, exact head, and ancestry from the task base.
3. Check that `issue` exited 0, `changed` is `true`, `owner` and `generation` are yours, and your exact `requestId` is `issued` with the intended `taskId`, `stage`, and `observedHead`. Use the task's registered worktree and branch, with that head still checked out.
4. Only if these checks pass and you still own dispatch, start it once through the route already chosen. Put the request ID in the worker request so the host record can be found later.

These two inputs illustrate the first reservation on an empty ledger. Replace each capitalized value with the current repo key, full task head and a future deadline. Check each response before proceeding.

    svega task dispatch --action - --json <<'JSON'
    {"kind":"reserve","repo":"REPO","owner":"supervisor-a","generation":1,"requestId":"task-1-implement-1","taskId":"task-1","stage":"implement","observedHead":"FULL_HEAD","expiresAt":EXPIRES_AT_MS}
    JSON

    svega task dispatch --action - --json <<'JSON'
    {"kind":"issue","repo":"REPO","owner":"supervisor-a","generation":1,"requestId":"task-1-implement-1"}
    JSON

A `reserve` with `changed: false` means the same request already exists. Read its status. It permits no launch by itself.

## Reconcile, confirm, and complete

Never start the worker again because of an error, a failure, `changed: false`, a timeout, or a lost response. This applies to both the `issue` call and the host launch.

| Status after a read | Next step |
| --- | --- |
| `reserved` | Decide whether to issue. After the deadline, send `expire`. |
| `issued` with a verified host receipt | Record `confirm` immediately with that receipt, then track the run to completion. |
| `issued` with no host receipt at reconciliation | Start nothing. Look up the request on the host. With a receipt, send `confirm`. Otherwise send `uncertain` and hold. |
| `unknown` | Look up the request on the host. With a receipt, send `confirm`. Otherwise hold. |
| `confirmed` | Keep the work with that worker. Send `complete` once the host shows that the worker ended. |
| `completed` or `released` | No action on this request. |

Use only a receipt the host returned for the same request. Never invent one. An absent worker or an empty host search does not prove that nothing started. No action releases an `issued`, `unknown`, or `confirmed` request without its receipt. Report the hold and its task, stage, head, and request ID.

`complete` records that a run ended. It records no success and permits no retry. Check results and review verdicts stay in the task ledger.

After a lost response from a record write, read first. If the change persisted, repeating `confirm` or `complete` with the same receipt changes nothing.

## Hand off

One supervisor owns dispatch at a time. Take over only when the supervisor role is yours.

1. Coordinate a halt to the previous supervisor’s writes and launches. If the old supervisor cannot be reached, keep starts on hold until the host rules out competing launches.
2. Read and verify that the supervisor and generation match the expected outgoing owner.
3. As the agreed successor, send `handoff` with the `owner` and `generation` from that read and your name as `nextOwner`.
4. Read again and reconcile every `reserved`, `issued`, `unknown`, and `confirmed` request against the host.

`handoff` needs existing state and keeps every request. Writes with the old owner or generation are refused. A replaced supervisor stops and does not copy the new values. An `issued` request from before the handoff permits no launch by the successor.

## Limits

- `owner` and `generation` detect stale writers. They authenticate nobody and cannot stop a host launch.
- `confirm`, `complete`, `uncertain`, `expire`, and `handoff` do not check the task worktree.
- The CLI does not verify that a receipt is real or that a worker ran.
- A manual inventory writes no dispatch record.
