# Security policy

## Supported versions

The `0.2.x` release series receives security fixes.

## Report a vulnerability

Submit a private report with the affected version or commit, your operating system, the observed behavior, and the impact. Remove credentials and private repository data from any logs you share. [Report a vulnerability on GitHub](https://github.com/Sendatz/vega/security/advisories/new)

If the private form is unavailable, open a GitHub issue asking the maintainers for a private reporting channel. Keep vulnerability details in the private report. Maintainers use the private thread to triage the issue, verify a fix, and coordinate disclosure with the reporter. [GitHub issues](https://github.com/Sendatz/vega/issues)

We aim to send an initial triage response within 5 business days.

## Approving commands

Review `.svega.json` and its executable settings before approving a repository configuration. `svega` stores approval for the resolved repository path and the SHA-256 hash of the approved configuration in `~/.config/svega/trust.json` (or `$XDG_CONFIG_HOME/svega/trust.json`). Any change to `.svega.json` that changes its hash invalidates the approval and reports that the configuration changed since approval. Review the new configuration before approving it again with `svega trust approve`.

Command approval applies to shell commands in `checks` and `tests` (including each mode's `isolatedCommand`), `verify.command`, `contract.routeExtractor`, and required workflow commands. A structured parser such as `sarif`, `eslint-json`, or `vega-json` formats findings for the finding filter, and the check command still requires approval. Review any scripts or configuration files those commands load, including Playwright config files.

Running a built-in tool with auto-detected executable repository configuration requires repository approval. Pure AST checks parse source files without executing repository JavaScript and can run before approval.

Commands from repository configuration require a matching `.svega.json` approval. A registered external rule set that supplies executable commands requires both a verified SHA-256 checksum pin and a source matching `trustedSources` in the trust store. Rule sets stored inside the target repository also require repository approval. Register an external rule set with `svega rules register <source> --sha256 <hash>` using a checksum from a trusted release record. Add a reviewed source pattern with `svega trust add-source <pattern>`, and review rule file diffs before updating checksum pins. Approved commands run with the invoking user's permissions, subject to the test execution controls below.

`svega check-api --api-cwd <dir>` can scan backend source. When the resolved rules supply `contract.routeExtractor`, Vega requires command approval before running that extractor in the API directory.

### Rule generation and file pattern checks

`svega rules generate` preview inspects repository files (`package.json`, `.github/workflows/*.yml`, and Git history) without executing any command from the repository. Passing `--apply` is the explicit approval step that writes the rule file under `~/.config/svega/packs/<id>`, pins its SHA-256 checksum, approves its source, and records existing findings.

File pattern checks (`filePatternChecks`, added manually or with `svega rules add-pattern-check`) run in-process on changed files without spawning a shell command and therefore do not require executable command approval. Regular expressions are bounded to 512 characters and validated structurally to reject nested quantifiers, quantified alternations, and backreferences.

Base reproduction commands executed through `svega task reproduce` run with review-signing keys stripped from their environment.

## Test execution controls

`svega test --mode <name> [--isolated]` runs the test mode's configured command. Passing `--isolated` requires and runs `isolatedCommand`, and that command supplies the actual isolation (such as a disposable container or test service).

- `requireEnvFile` stops the run before launch if the listed file cannot be read inside the worktree or if a required key is missing or has a different value. The test command is responsible for loading the file itself.
- `scrubEnv` removes listed keys from the inherited process environment before applying the mode's `env` overrides. Keep scrubbed credentials out of the mode's environment and test inputs.
- `readOnlyWorktree` denies writes inside the target worktree for host commands on macOS. For direct Docker commands, mount the worktree read-only. On other platforms, provide filesystem isolation in the command or its execution environment.

## Credentials for rule downloads

Store secret header values only in environment variables. In an HTTPS rule set registration, reference the variable with `env:VAR_NAME`. For example, set the `Authorization` header to `env:SVEGA_PACK_AUTH` and provide the complete header value (including its scheme) in `SVEGA_PACK_AUTH`. Vega expands the reference at request time and fails if the variable is missing. Keep raw credentials out of rule files, registrations, CLI arguments, and logs.

## Checks before protected branch updates

When a rule set enables `guard.requirePassingReview`, the installed `PreToolUse` hook refuses `gh pr merge`, `gh api repos/<org>/<repo>/pulls/<n>/merge -X PUT`, and direct `git push` targeting protected branches unless a valid independent passing review exists for the current patch ID and rule hash. The hook fails closed if the review store is unreadable or a check times out.

This hook acts only in supported coding tools that run shell commands through `PreToolUse`. It does not intercept merges performed through the GitHub web UI, direct HTTP clients (`curl`), or merge tools exposed by MCP servers. Server-side branch protection and repository rulesets remain separate and are required as the control that cannot be bypassed.

## Review records and signing

By default, `--owner`, `--verifier`, and `--by` are local identity strings supplied by the caller. A caller can supply someone else's identity string without cryptographic authentication.

HMAC signing for review records and issuer allowlists are optional. Set `SVEGA_VERIFIER_SIGNING_KEY` for independent reviewers and `SVEGA_ROOT_SIGNING_KEY` for rule-change approvers (`SVEGA_SIGNING_KEY` is the shared fallback). Set `SVEGA_REQUIRE_SIGNED_RECEIPTS=1` to require valid signatures, and use `SVEGA_AUTHORIZED_VERIFIERS` and `SVEGA_AUTHORIZED_ROOTS` to restrict allowed reviewers and rule-change approvers by role.

Signing keys are stripped from implementer, reproduction, and test subprocess environments. Anyone who holds a shared HMAC key to verify a signature can also create signatures. Keep signing keys in trusted signing and merge environments, out of reach of untrusted workers.

Merge confirmation and local Git reconciliation are distinct facts. GitHub confirms a pull request merge; offline reconciliation can only establish that a commit is an ancestor of the target branch in local Git. Merge authority depends on GitHub token scopes and the repository's branch protection and rulesets.

## Read-only review

For a Codex reviewer, `svega job-run` passes `--sandbox read-only`. Other coding tools rely on a post-run check that compares the worktree tree against the state recorded before review. That comparison detects changes present at the end of the run and does not provide an OS filesystem sandbox.

## Worktrees and Git history

`svega` keeps its own configuration, temporary files, caches, locks, and evidence outside the target worktree. Automated runs create isolated worktrees under the external cache. Approved project commands can still write to locations permitted by their execution environment.

`svega` uses non-force pushes. Replace the angle-bracket placeholders with your values. Before checking or requesting a merge, fetch the target branch and use a clean checkout of the pull request branch.

- **Automated draft PR.** Passing `--open-draft-pr` pushes the accepted job branch and opens a draft pull request for review. Finishing requires passing checks for the exact tree being committed.

  ```sh
  svega job-run finish --run-id "<run-id>" --job-id "<job-id>" \
    --verdict approve --summary "<review-summary>" --open-draft-pr
  ```

  For a noninteractive batch run, supply the job manifest:

  ```sh
  svega job-run run --jobs "<manifest-path>" --open-draft-pr
  ```

- **Dependent PR assessment (read-only).** Evaluating a pull request based on another pull request checks the change against its parent branch and target branch without merging:

  ```sh
  svega pr check-merge --stacked --pr "<pr-number>" --base "<parent-ref>"
  ```

- **Explicit merge request.** Only an explicit merge command run by an authorized user or automation requests a pull request merge. Merging requires a valid independent review, a passing merge assessment, and a pinned head commit SHA:

  ```sh
  svega pr merge --pr "<pr-number>"
  ```

  `svega` invokes `gh pr merge <pr-number> --squash --match-head-commit <head-sha>` to bind the squash merge to that commit SHA. Add `--auto-merge` to pass `--auto` to the GitHub CLI when the repository uses auto-merge or a merge queue. `svega` reads state back from GitHub to report whether the PR was merged, added to a queue, or had auto-merge enabled.
