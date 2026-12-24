# Model checks with Quint

Use small bounded Quint models when a rule depends on how multiple steps, retries, actors, or failures interleave. Use ordinary tests when the behavior reduces to one input and one expected output.

## 1. Decide whether a change needs a model

Ask two questions during planning or root-cause analysis:

1. **What must always remain true?**
2. **Which sequence of actions can break it?**

Author a model only when both answers are concrete and a small state machine admits competing orders, repeated actions, failure between steps, or multiple actors. Name one allowed sequence and one forbidden outcome. If you decline a model for a risky area, state why in one sentence in the expected result or review.

| Change | Decision |
| --- | --- |
| Retry and acknowledgement both update a payment | Model "one request creates at most one debit." Exercise delivery, lost acknowledgement, and repeated delivery in both orders. |
| Permission revocation races with a cached decision | Model the revocation boundary across actors and state whether in-flight requests finish. A login caption change needs no model. |
| Backfill restarts while old and new writers are active | Model interruption, resume, and cutover with the conserved records or visibility rule. Adding a nullable column without a transition needs a migration test. |
| Two workers claim or cancel the same job | Model exclusive ownership and the exact point where a retry claims the job. A queue-length display change needs ordinary tests. |
| Formatter, copy, styles, generated files, CRUD mapping, or pure value calculation | Use ordinary tests. Model a UI reducer only when it coordinates stateful transitions with a real invariant. |

## 2. Storage locations and adoption modes

Vega discovers models from two locations and matches `coveredFiles` against changed repository paths by exact file or directory-component prefix:

- **Repository-owned models:** Store models under `formal/` in the target checkout, or list nonstandard repository-relative roots in `repositoryModelDirs` (for example `["specs/quint"]`) inside the project rule set. Maintain these files through the repository's normal commit and review workflow.
- **External rule set models:** Store `formal/manifest.json` and `*.qnt` files alongside `svega-pack.json` under `${XDG_CONFIG_HOME:-$HOME/.config}/svega/packs/<id>/` with `"formalDir": "formal"`. Even in an external pack, every `coveredFiles` path and `syncedCommitSha` anchor refers to the target repository.

Adoption starts **advisory** by default and becomes **required** only when a project rule set opts in via `requiredModelChecks`:

```json
{
  "formalDir": "formal",
  "repositoryModelDirs": ["specs/quint"],
  "requiredModelChecks": [{ "source": "pack", "id": "retry-once" }]
}
```

- **Unrelated changes:** Vega starts no solver process when no covered path, model, mutant, or manifest changed.
- **Proven violation or surviving broken mutant:** Blocks `svega check`, `svega task run-checks`, and `svega check-model` in both advisory and required modes.
- **Missing Quint or JDK 21+ / Apalache backend:** Advisory mode warns with `inconclusive` and points to `svega doctor`. Required mode blocks until the operator installs the optional toolchain (`npm install -g @informalsystems/quint` and JDK 21+).
- **Covered implementation changed since `syncedCommitSha`:** Advisory mode reports `drift` as a warning alongside solver results. Required mode blocks until the diff is reviewed and the anchor is updated.

## 3. Worked example: at-most-once retry

Write the smallest state, actions, safety invariant, reachable positive witness (`witnessTest`), and a broken sibling mutant (`*.broken.qnt`) that violates the same invariant.

`retry.qnt`:

```quint
module Retry {
  var applied: int
  action init = applied' = 0
  action deliver = all { applied == 0, applied' = 1 }
  action retry = all { applied > 0, applied' = applied }
  action step = any { deliver, retry }
  val atMostOnce = applied <= 1
  run retryAfterDeliveryTest = init.then(deliver).then(retry).expect(applied == 1)
}
```

`retry.broken.qnt` keeps `init`, `deliver`, `step`, and `atMostOnce` identical and changes only `retry` to `applied' = applied + 1`. Its shortest failing trace is `0 -> 1 -> 2`.

`manifest.json` (set `main` explicitly because the mutant filename differs from the module name):

```json
{
  "specs": [
    {
      "id": "retry-once",
      "file": "retry.qnt",
      "main": "Retry",
      "invariant": "atMostOnce",
      "witnessTest": "retryAfterDeliveryTest",
      "bounds": "4",
      "coveredFiles": ["src/jobs/deliver.ts", "src/jobs/retry.ts"],
      "syncedCommitSha": "<full target implementation commit>"
    }
  ]
}
```

Run the positive model, witness test, and negative control from the target checkout:

```sh
svega check-model --spec retry-once --verify-mutants
```

When drafting an external pack model outside the approved pack directory, pass `--dir <draft-dir>` while running from the target checkout. Record the exact command and the outcomes for the witness, positive model, and broken mutant. Also write an implementation test at the real entry point — for example, delivering the same request twice and delivering a different request twice to catch accidental global deduplication. State any abstraction boundaries (such as one request key or bounded retries) that remain outside the model.

## 4. Update `syncedCommitSha` without a circular SHA

Never set `syncedCommitSha` to the hash of the commit that writes the anchor itself, and keep the model directory outside its own `coveredFiles`.

1. Commit the implementation change first (**commit A**).
2. Inspect the covered diff from the previous anchor to commit A. Verify the positive model, the witness test, the broken mutant, and a concrete implementation test against commit A.
3. Record commit A as `syncedCommitSha`:
   - For repository-owned models, record commit A in a subsequent model-only **commit B**.
   - For external rule set models, draft the updated bytes and have the owner review the diff and approve the checksum update separately. Remember that `svega pack sync --update-all-checksums` updates all registered packs; inspect every pending diff before approving.
4. Rerun `svega task run-checks <id>` with the effective approved pack before recording the independent review.

A squash merge leaves commit A out of trunk history. Keep source commit A in place (with repository-owned models, separate from model-only commit B) and land with `svega task merge <id> --merge-commit` (see `references/cli.md` for limits). After landing, fetch the target branch, run `git merge-base --is-ancestor <commit A> origin/<trunk>` and require exit code 0. Then rerun `svega check-model --spec <id> --verify-mutants` on the landed trunk.

Never weaken an invariant, lower bounds, delete a mutant, shrink `coveredFiles`, demote `requiredModelChecks`, or edit the expected result to silence a counterexample. Any change to the business rule requires explicit rule-change review.

## 5. Independent reviewer checklist

Give the independent reviewer the expected behavior, commit, and model selector or approved pack identity — never the implementer's rationale as evidence.

1. Compare the implementation diff against the model actions and abstraction boundaries.
2. Verify one permitted sequence (witness) and one forbidden sequence (broken mutant).
3. Rerun `svega check-model --spec <id> --verify-mutants` from the clean task checkout and run a real entry-point implementation test.
4. Inspect the old-to-new `syncedCommitSha` diff and confirm no invariant, bound, mutant, or coverage rule was weakened.
5. Record the verdict with `svega task record-review` (or `svega pr record-review`) including the observed command, property, bound, counterexample, reviewed revision, and any outstanding advisory gaps. If missing tools or environment limits prevented execution, report that verbatim. Owner approval of a pack checksum does not replace independent task review.
