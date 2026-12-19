# Roll out CI executable configuration approval

The [producer](../.github/workflows/ci-approval.yml) publishes a decision for each evaluated pull request merge. A successful job means the record was published. **Read the decision inside the artifact.** Both approval and denial can produce a green job. CI and release still run independently of this workflow.

## Establish the trust boundary

Land the producer on the default branch before testing it on another pull request. Check that repository and organization policies permit [`pull_request_target`](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target) and artifact storage. Protect every target branch whose base code the producer can execute.

On `opened`, `synchronize`, or `reopened`, GitHub loads the workflow from the base repository's default branch. The job checks out only `github.event.pull_request.base.sha` with credential persistence disabled. It runs the base copy of [ci-approval-producer.mjs](../scripts/ci-approval-producer.mjs) under Node 22 with `contents: read`.

The producer reads `refs/pull/<number>/merge`, the merge parents, and file contents at that merge SHA through the base repository's REST API, including for forks. It treats candidate data as inert bytes. It never checks out the head or merge, installs packages, imports candidate configuration, or runs PR scripts.

## Review and authorize a digest

1. Have an administrator independent of the PR author identify the exact test merge SHA in the base repository. Verify its first parent against the intended base and its second parent against the PR head. Obtain a separate, clean, data-only copy of that merge in an isolated review location. Keep it outside the producer workspace.
2. Inspect all covered files at the merge, including unchanged files. The [contract](../scripts/ci-approval-contract.mjs) covers root-level `.svega.json`, `.dependency-cruiser.cjs`, `.dependency-cruiser.js`, and `playwright.config.{ts,js,mjs,cjs}`. Use regular UTF-8 files up to 1 MiB each. Resolve symlinks, special files, or oversized inputs before approval.
3. From a **trusted checkout** with Node 22, run the digest helper against that separate copy. Replace the example path with the reviewed root.

   ```sh
   node scripts/ci-config-digest.mjs --root /path/to/reviewed-merge
   ```

   Compare the JSON `inputs` with the reviewed files. Use `configHash` (also returned as `trustConfigHash`). With only the overlay, this hashes the exact overlay text. With no files, it hashes empty text. With other files, it hashes the canonical array of the raw overlay text or `null` and the ordered `[path, content-sha256]` pairs. An individual file hash cannot substitute for this combined digest.
4. In the base repository, open **Settings → Secrets and variables → Actions → Variables**. Create or update the [repository variable](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-variables#creating-configuration-variables-for-a-repository) `SVEGA_APPROVED_CONFIG_SHA256` with the 64 lowercase hex characters from `configHash`. The workflow reads `vars.SVEGA_APPROVED_CONFIG_SHA256`. It needs no secret or named environment. Limit who can change the variable. The record includes a valid configured digest.
5. Re-run the producer for the same event or synchronize the PR to obtain fresh evidence. Check the revision again if the base or head moved. The variable authorizes one configuration across PRs. Changing or clearing it affects future evaluations and leaves existing artifacts intact.

## Inspect a hosted run

Download the artifact attached to the successful **CI executable config approval producer** run. The producer writes its name to the `artifact-name` step output. The ZIP contains one file, `approval-record.json`, with schema `svega/executable-config-approval/v1`.

```text
svega-executable-config-approval-pr-<number>-head-<head-sha>-run-<run-id>-attempt-<run-attempt>
```

Compare `repository`, `pullRequest.number`, `pullRequest.head` (including fork identity), and `pullRequest.mergeSha` with the event and tested merge. The event's `pullRequest.base.sha` may differ from `pullRequest.base.testedSha`, the merge's first parent. The producer requires exactly two parents and checks the second against the event head. It records the first parent without requiring equality to the event base.

Check `producer.workflowPath`, `eventName`, `workflowRef`, `runId`, `runAttempt`, and `artifactName` against GitHub's run and artifact metadata. Compare `executableConfig.inputs` and `executableConfig.configHash` with the independent review. For approval, `authorization.digest` must match that hash.

| Observed decision or reason | Operator response |
| --- | --- |
| `approved` / `digest-match` | Confirm the reviewed digest matches the exact tested merge. |
| `denied` / `missing-authorization`, `invalid-authorization`, or `digest-mismatch` | Review the inputs and repository variable. This repository includes `.dependency-cruiser.cjs`, so even an unrelated PR needs approval. |
| `denied` / `revision-binding-mismatch` or `unsupported-input` | Check the merge parents or correct the unsupported file. Obtain a fresh record. |
| `denied` / `merge-ref-missing` | No merge was evaluated. The record omits `mergeSha` and has a null digest. Check mergeability and retry once GitHub has a merge ref. |
| `not-required` / `no-executable-config` | Verify that the tested merge has no covered files at all. |

## Verify the reusable workflow before activation

The [approval requirement](../.github/workflows/ci-approval-required.yml) runs only through `workflow_call`. CI and release do not call it yet. It accepts no caller inputs or secrets. GitHub supplies the event, repository, revision, and read-only token.

The job checks the reusable workflow's repository, file path, and commit SHA before checkout. It loads the scripts from `job.workflow_repository` at `job.workflow_sha` into `enforcement`. These [job context fields](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#job-context) identify the workflow defining the job. They are unavailable on GitHub Enterprise Server, where validation fails. The job checks out `github.sha` separately into `candidate`. Neither checkout persists credentials. The scripts read candidate files as data without installing dependencies or executing candidate code.

- On `pull_request`, the [consumer](../scripts/ci-approval-consumer.mjs) checks the base repository's producer runs and artifacts. It binds the PR number and head SHA to the exact tested merge and recomputes the digest. It polls every five seconds for up to ten minutes. It skips stale merges and genuine `merge-ref-missing` records. An exact denial stops the scan. Malformed evidence or a timeout fails the job.
- On `push`, including release tag pushes, the [gate](../scripts/ci-approval-gate.mjs) compares the checkout digest directly with `vars.SVEGA_APPROVED_CONFIG_SHA256`.
- Other events fail before checkout.

On success, `decision` and `digest` are strings. An `approved` decision returns the reviewed SHA-256 digest. A verified empty set returns `not-required` and the SHA-256 digest of empty text. A failed check releases neither output.

## Activate enforcement separately

1. Verify hosted producer runs for a same-repository PR and a fork. Exercise missing, wrong, and exact approval in a controlled repository before changing a shared variable. Check the run attempt and artifact after a retry.
2. Land the reusable workflow and scripts on the default branch. Select the full reviewed commit SHA, using the squash commit if applicable. Configure `SVEGA_APPROVED_CONFIG_SHA256` as described above.
3. Use a separate test caller to verify the hosted PR and push cases. Confirm that denied checks block dependent jobs. Check both output values for approved and empty revisions.
4. Only after both hosted workflows pass those checks, add the following job to `ci.yml` and `release.yml` in a separate change. Replace `<full-commit-sha>` with the verified pin. Avoid branches, tags, PR refs, and relative workflow paths. [Relative paths resolve at the caller's commit](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows#calling-a-reusable-workflow).

```yaml
jobs:
  approval:
    uses: Sendatz/vega/.github/workflows/ci-approval-required.yml@<full-commit-sha>
    permissions:
      actions: read
      contents: read
```

Add `needs: approval` to the CI matrix job and the release build job. Require success before protected commands. Read `needs.approval.outputs.decision` and `needs.approval.outputs.digest` for the same tested revision. Keep the existing matrix and branch protections during bootstrap. Protect caller edits separately so a PR cannot remove the dependency or change its pin.
