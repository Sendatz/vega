# CI approval producer and enforcement interface

`.github/workflows/ci-approval.yml` produces independent executable-config approval evidence for pull requests. It does not enforce that evidence. The enforcement consumer is phase two.

## Trust boundary

The trusted actor is the GitHub Actions workflow run for `.github/workflows/ci-approval.yml` from the base repository's default branch on `pull_request_target`. GitHub runs that workflow before the candidate can change it. No pull request author or committer identity is part of the trust decision.

The producer checks out only the trusted base repository. It does not check out the candidate. It reads the pull request merge ref, merge commit parents, and executable-config files through the GitHub REST API. Those reads use the base repository because `refs/pull/<number>/merge` and its test merge commit live there. The producer never executes candidate code.

The maintainer decision is the repository variable `SVEGA_APPROVED_CONFIG_SHA256`. The variable must contain the lowercase SHA-256 digest that the maintainer independently verified. The producer reads the base repository variable because the workflow runs on `pull_request_target`.

The evidence channel is the workflow-run artifact uploaded by `actions/upload-artifact`. GitHub binds that artifact to the producing workflow run. The job result means only that the producer finished. The job result is never the approval decision.

## Artifact record

The artifact name has this shape:

```text
svega-executable-config-approval-pr-<number>-head-<head-sha>-run-<run-id>-attempt-<run-attempt>
```

The artifact contains one JSON object with schema `svega/executable-config-approval/v1`. The authoritative fields are:

| Field | Meaning |
| --- | --- |
| `repository` | Base repository full name and numeric id when GitHub provides it. |
| `pullRequest.number` | Pull request number. |
| `pullRequest.base.ref` | Pull request base branch. |
| `pullRequest.base.sha` | Base SHA reported by the pull request event. |
| `pullRequest.base.testedSha` | First parent of the tested merge commit when a merge was evaluated. |
| `pullRequest.head` | Head ref, head SHA, head repository, and fork flag. |
| `pullRequest.mergeSha` | Current commit at `refs/pull/<number>/merge` when the ref exists. It is omitted when no merge could be evaluated. |
| `executableConfig.configHash` | Exact executable-config digest evaluated at `mergeSha`, or null when no merge could be evaluated. |
| `executableConfig.inputs` | Regular files used in the digest and their content digests. |
| `executableConfig.unsupported` | Executable input paths that are not regular content API files. |
| `authorization.variable` | `SVEGA_APPROVED_CONFIG_SHA256`. |
| `authorization.present` | Whether a nonempty variable value was present. |
| `authorization.digest` | Configured digest when it has a valid SHA-256 shape. Invalid values are never copied into evidence. |
| `decision` | `approved`, `denied`, or `not-required`. |
| `reason` | Machine-readable reason for the decision. |
| `producer` | Workflow path, event name, workflow ref, workflow SHA, decimal-string run id, decimal-string run attempt, job, artifact name, trusted actor, and evidence channel. |
| `createdAt` | UTC production time. |

`executableConfig.configHash` is the digest that `svega trust status` reports as `currentHash` for the same regular-file inputs. When no dependency-cruiser or Playwright input exists, the digest is the SHA-256 of the raw UTF-8 overlay text. When no overlay exists, the digest is the SHA-256 of empty text. When those inputs exist, the digest is Vega's canonical digest of the overlay and the `[path, content-sha256]` entries. The overlay is never encoded as a JSON string before hashing.

Only `decision: approved` is a positive approval. `not-required` means the tested merge has no executable-config input. It is not an approval. Candidate-state failures produce `denied` when the producer can finish. Missing artifacts, malformed records, infrastructure failures, and producer failures have no positive approval.

## Phase two consumer contract

The consumer must run in the ordinary `pull_request` workflow before any protected command. It must treat these values as the intended revision tuple:

1. `github.event.pull_request.number`.
2. `github.event.pull_request.head.sha`.
3. `github.sha`, the tested merge commit.
4. The base repository owner and name.

The consumer needs `actions: read` permission to list and download artifacts, in addition to the existing `contents: read` permission. It does not need `checks` or `statuses` write permission. The consumer must follow these rules:

1. Call the list-workflow-runs endpoint for workflow file `ci-approval.yml` with event `pull_request_target` and status `completed` in the base repository. Paginate backward until a match or a time-bounded cutoff.
2. Require `path` to be `.github/workflows/ci-approval.yml` and the run conclusion to be `success`. This proves that production finished, not that the decision is positive.
3. List artifacts attached to that workflow run. Select artifacts with the pull request and head SHA prefix.
4. Download the artifact and parse the JSON as data.
5. Reject the artifact unless the schema, repository, pull request number, and head SHA exactly match the intended tuple.
6. Reject the artifact unless `producer.workflowPath` is `.github/workflows/ci-approval.yml`, `producer.eventName` is `pull_request_target`, `producer.runId` equals the decimal-string form of the containing numeric run id, `producer.runAttempt` equals the decimal-string form of the containing run attempt, and `producer.artifactName` equals the artifact name.
7. Classify whether the record speaks for the tested merge before applying its decision. An authentic `denied` / `merge-ref-missing` record has no evaluated merge, so it is unbound rather than a denial; continue scanning or polling without letting it approve or deny the candidate. Treat a record for a different merge SHA as stale. Only a record whose merge SHA exactly matches the tested merge speaks for this revision, and an exact `denied` record is authoritative.
8. Compute the consumer-side executable-config digest for the tested merge revision with Vega's algorithm. Require exact string equality with `executableConfig.configHash` before releasing protected executable configuration.
9. Treat absent evidence as missing, revision differences as stale or mismatched, and exact `denied` evidence as a negative independent decision.
10. Let only an exact `approved` decision release protected executable configuration. Let `not-required` release only a revision with no executable-config input.
11. Never use a candidate-created commit status, a candidate-created check run, a link supplied by the candidate, or the producer job conclusion alone as authority.

`producer.runId` and `producer.runAttempt` are decimal strings because GitHub exposes them to the producer as environment strings. Convert numeric API values with `String` before comparing them.

## Trusted reusable enforcement

`.github/workflows/ci-approval-required.yml` is the additive enforcement implementation. It has only `workflow_call` as a trigger, no caller-supplied inputs, no secrets, and read-only `actions` and `contents` permissions. Until a caller adopts it, it does not run and the existing CI and release workflows remain unchanged.

For `pull_request` events, the reusable job derives the repository, pull request number, head SHA, and tested merge SHA from the server-generated event context. It checks out the tested merge revision only as data. It runs `scripts/ci-approval-consumer.mjs` from the separate trusted enforcement checkout. The consumer waits with a bounded poll for the run-attached artifact, validates the intended revision tuple and producer identity, and recomputes the executable-config digest with Vega's algorithm. It emits only the exact approved digest or a verified `not-required` decision. For `push` events, the job checks out the tested revision only as data and runs `scripts/ci-approval-gate.mjs`. The gate compares the recomputed digest with `SVEGA_APPROVED_CONFIG_SHA256`.

The eventual caller must pin the reusable workflow with a full commit SHA:

```yaml
jobs:
  approval:
    uses: Sendatz/vega/.github/workflows/ci-approval-required.yml@<trusted-workflow-commit>
    permissions:
      actions: read
      contents: read
```

GitHub resolves `{owner}/{repo}/.github/workflows/{filename}@{ref}` when it loads the caller workflow. The ref may be a SHA, tag, or branch, and GitHub documents the commit SHA as the safest choice. Do not use `main`, a moving tag, `refs/pull/<number>/...`, a pull request head SHA, or a same-repository `./` or `$/` reference for trusted enforcement. Those refs either move or resolve to candidate-controlled workflow content in a `pull_request` run. A required status check name also does not pin the workflow file that produced the check.

Inside the reusable workflow, `job.workflow_repository`, `job.workflow_file_path`, and `job.workflow_sha` are GitHub's server-generated identity for the workflow file that defines the current job. `github.workflow_ref` and `github.workflow_sha` describe the top-level caller workflow instead. They are the wrong source for enforcement code. The reusable workflow validates the repository, file path, and SHA shape. It then checks out `job.workflow_repository` at `job.workflow_sha` into `enforcement`. GitHub therefore resolves the trusted enforcement scripts at the same immutable commit as the resolved reusable workflow. The candidate checkout is separate, uses no persisted credentials, and is never used as enforcement code.

## Rollout order

1. Land the producer change first so `.github/workflows/ci-approval.yml` exists on the default branch for `pull_request_target`.
2. Land this reusable enforcement prerequisite second while `.github/workflows/ci.yml` and `.github/workflows/release.yml` remain byte-identical to the producer change. The existing Ubuntu and macOS required jobs can still start because their workflow definitions do not yet call the reusable workflow.
3. Select the immutable trusted revision after the prerequisite lands on the default branch. Use the full SHA of the commit in the default-branch ancestry that contains the reviewed reusable workflow and scripts. If the prerequisite branch is merged without squashing, its final reviewed branch head can be that commit. If the landing uses a squash commit, use the squash commit instead. Do not pin a pull request ref. Do not pin a moving branch.
4. In the follow-on caller change, hardcode that full SHA in both CI and release caller jobs as shown above. The reusable workflow then resolves its enforcement checkout to the same SHA through `job.workflow_sha`; no separate caller-controlled trusted-ref input is needed or allowed.
5. Only after the caller change exists, complete the hosted activation steps below and evaluate formal job adoption. Required-check, ruleset, CODEOWNERS, or organization policy for candidate workflow-file edits remains an independent maintainer decision.

## Hosted activation prerequisites

The first pull request cannot produce hosted evidence for itself because `pull_request_target` loads workflows only from the default branch. After the producer and trusted reusable enforcement land on the default branch, a maintainer must complete these prerequisites:

1. Allow `pull_request_target` in the repository's applicable Actions event policy. GitHub's default policy blocks this event in affected public repositories.
2. Review the executable-config inputs at the intended pull request merge revision.
3. Set repository variable `SVEGA_APPROVED_CONFIG_SHA256` to the reviewed digest.
4. Re-run the producer workflow or synchronize the pull request so a new attempt reads the variable.
5. Keep Actions artifact storage enabled. No secret is required.
6. Keep the existing Ubuntu and macOS matrix check names unchanged during bootstrap. Do not require the producer job as a replacement for the matrix.
7. Decide whether candidate edits to workflow files are controlled by review policy alone or by a hosted ruleset-required workflow pinned to the trusted implementation. Required status checks alone do not pin the candidate workflow definition.

## Hosted activation verification

After the producer lands and a maintainer sets the variable, verify activation on a test pull request:

1. Open or synchronize a harmless pull request.
2. Confirm that the `CI executable config approval producer` workflow starts on `pull_request_target`.
3. Confirm that the run uses `.github/workflows/ci-approval.yml` from the default branch.
4. Download the run artifact and compare the repository, pull request number, head SHA, merge SHA, tested base SHA, digest, decision, run id, run attempt, and artifact name with the API data for that run.
5. Repeat for a fork-shaped pull request.
6. Verify missing and mismatched variable values produce `denied` records. Verify the exact digest produces `approved`.
7. Confirm that the existing Ubuntu and macOS matrix checks, release workflow, required-check list, and branch protection settings are unchanged.

## References

- [GitHub guidance for secure `pull_request_target` workflows](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target)
- [GitHub workflow artifacts](https://docs.github.com/en/actions/concepts/workflows-and-actions/workflow-artifacts)
- [GitHub Actions artifact API](https://docs.github.com/en/rest/actions/artifacts)
- [GitHub workflow run API](https://docs.github.com/en/rest/actions/workflow-runs)
- [GitHub reusable workflow reference rules](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows#calling-a-reusable-workflow)
- [GitHub Actions job context](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#job-context)
