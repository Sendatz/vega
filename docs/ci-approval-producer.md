# CI approval producer interface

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
| `pullRequest.base.testedSha` | First parent of the tested merge commit. |
| `pullRequest.head` | Head ref, head SHA, head repository, and fork flag. |
| `pullRequest.mergeSha` | Current commit at `refs/pull/<number>/merge`. |
| `executableConfig.configHash` | Exact executable-config digest evaluated at `mergeSha`. |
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
5. Reject the artifact unless the schema, repository, pull request number, head SHA, and merge SHA exactly match the intended tuple.
6. Reject the artifact unless `producer.workflowPath` is `.github/workflows/ci-approval.yml`, `producer.eventName` is `pull_request_target`, `producer.runId` equals the decimal-string form of the containing numeric run id, `producer.runAttempt` equals the decimal-string form of the containing run attempt, and `producer.artifactName` equals the artifact name.
7. Compute the consumer-side executable-config digest for the tested merge revision with Vega's algorithm. Require exact string equality with `executableConfig.configHash` before releasing protected executable configuration.
8. Treat absent evidence as missing, revision differences as stale or mismatched, and `denied` as a negative independent decision.
9. Let only an exact `approved` decision release protected executable configuration. Let `not-required` release only a revision with no executable-config input.
10. Never use a candidate-created commit status, a candidate-created check run, a link supplied by the candidate, or the producer job conclusion alone as authority.

`producer.runId` and `producer.runAttempt` are decimal strings because GitHub exposes them to the producer as environment strings. Convert numeric API values with `String` before comparing them.

## Hosted activation prerequisites

The first pull request cannot produce hosted evidence for itself because `pull_request_target` loads workflows only from the default branch. After this producer lands on the default branch, a maintainer must complete these prerequisites:

1. Allow `pull_request_target` in the repository's applicable Actions event policy. GitHub's default policy blocks this event in affected public repositories.
2. Review the executable-config inputs at the intended pull request merge revision.
3. Set repository variable `SVEGA_APPROVED_CONFIG_SHA256` to the reviewed digest.
4. Re-run the producer workflow or synchronize the pull request so a new attempt reads the variable.
5. Keep Actions artifact storage enabled. No secret is required.
6. Keep the existing required checks unchanged until the consumer exists. Do not require the producer job as a replacement for the matrix during bootstrap.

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
