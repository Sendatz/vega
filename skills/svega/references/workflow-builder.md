# Build and verify a native mission

Create a jobs manifest under the external Vega cache. Each job needs a unique `id` and a `role`. Use `prompt` for acceptance criteria and `cwd` for a focus directory inside the repository. The manifest accepts a `jobs` array.

```json
{
  "jobs": [
    {
      "id": "empty-input",
      "role": "build",
      "prompt": "Add a regression test for empty input and fix the parser."
    }
  ]
}
```

1. **Prepare.** Choose the worktree owner from `context.execution`:
   - **Orchestrator-managed (`orchestrator-native`):** Create or select the worktree through the orchestrator first, then attach Vega with `svega mission prepare --mode orchestrator-native --worktree <path>` (or set `"worktree": "<path>"` per job in the manifest). Vega records `worktreeOwnership: "external"` and never creates or deletes that worktree.
   - **Vega-managed (`harness-native` or no external orchestrator):** Run `svega mission prepare --mode harness-native` with the jobs manifest and base ref. Vega creates an isolated worktree under `SVEGA_CACHE_DIR` (`worktreeOwnership: "vega"`).
   Keep the returned `runId`, each `jobId`, `baseSha`, `worktreePath`, `builderTarget`, `verifierTarget`, both prompts, and `gateCommands`.
2. **Build.** Use the chosen native worker route (for `orchestrator-native`, launch through the orchestrator's worker API, never raw shell CLI spawning). Give each builder its `builderPrompt` and `worktreePath`. Keep all changes in that worktree and let the coordinator handle finalization. Wait for the builder to finish and review the handoff before running the gate.
3. **Gate and verify.** Run `svega mission gate --run-id "$run_id" --job-id "$job_id"` for the same run and job. Inspect its checks, diff summary, and `treeSha`. Resolve any failures before approval. Give a fresh independent verifier the `verifierPrompt`, exact gated diff, evidence, and applicable `pre-pr` conventions and `reviewCriteria`. The verifier reads the worktree and returns `verdict`, `summary`, and `blockingReasons`. Any edits after the gate require a fresh gate and review.
4. **Finalize.** Run `svega mission finalize` with the run ID, job ID, and verifier result. Use `approve` when the gate passed and the verifier found no blockers. Use `reject` for a failed job you intend to close or `escalate` when a decision is needed. For Vega-managed worktrees, review retention before finalization because it removes the prepared worktree and may remove its branch; external worktrees are always left intact for their orchestrator. Choose draft PR publication only when authorized. Record the final outcome and evidence for `svega digest`.
