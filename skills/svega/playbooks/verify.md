### Verify

**You own the verdict on a change you did not write. You do not edit it.**

1. Find the base. Uncommitted work → `HEAD`. A branch or PR → `git merge-base <trunk> HEAD`. Read `policy.reviewCriteria` and the `pre-pr` conventions in the context.
2. Run `svega check --base <base>`. Read every FAIL, ERROR, and SKIP line. A BARE gate, a SKIP, and a JS or TS repo with no `tsconfig.json` or `jsconfig.json` are coverage gaps: name each in the reply.
3. Run `svega test --mode <name>` for each mode in `policy.tests`. Add `--isolated` when the mode has an `isolatedCommand`.
4. Changed inputs select the specialized checks: API calls, routes, or an OpenAPI file → `svega contract`; browser behavior with `policy.verify` set → `svega verify`; a modelled invariant → `svega formal --spec <id>`.
5. You wrote the change → spawn one verifier per the router's Delegation and give it the contract, not your reasoning. You did not write it → you are the verifier. Exercise the change through its real entry point. Record command, expected, observed, and each blocking review criterion as met or unmet.
6. A PR exists → from its clean checkout: `svega verdict record --pr <n> --owner <author> --verifier <verifier> --decision <pass|pass-notes|fail> --summary "<summary>" --evidence "<command → observed>"`.

**Reply:** the base and head reviewed, each command with its result, blocking findings with file and line, the verdict and who gave it, what was not verified.
