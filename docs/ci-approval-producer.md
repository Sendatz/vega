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

## Activate enforcement separately

1. Verify hosted producer runs for a same-repository PR and a fork. Exercise missing, wrong, and exact approval in a controlled repository before changing a shared variable. Check the run attempt and artifact after a retry.
2. Land and verify a trusted reusable consumer separately. Grant it `actions: read` and `contents: read`. Keep trusted scripts separate from the tested checkout. On `pull_request`, [ci-approval-consumer.mjs](../scripts/ci-approval-consumer.mjs) validates run provenance, PR, head, and exact merge, then recomputes the inputs and digest. It skips other merges and genuine `merge-ref-missing` evidence while scanning within its time limit. An exact denial stops the scan. Missing or malformed evidence grants nothing. Verify that only an exact approval or a verified empty set releases a digest. On pushes, test [ci-approval-gate.mjs](../scripts/ci-approval-gate.mjs) against the variable directly.
3. Only after both hosted checks pass, pin the reviewed reusable workflow by full commit SHA in a separate change to `ci.yml` and `release.yml`. Require it before protected commands. Keep the existing matrix and branch protections during bootstrap. A producer job result alone cannot serve as an approval check.
