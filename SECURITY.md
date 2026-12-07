# Security policy

## Supported versions

The `0.2.x` release series receives security fixes.

## Report a vulnerability

Submit a private report with the affected version or commit, your operating system, the observed behavior, and the impact. Remove credentials and private repository data from any logs you share. [Report a vulnerability on GitHub](https://github.com/Sendatz/vega/security/advisories/new)

If the private form is unavailable, open a GitHub issue asking the maintainers for a private reporting channel. Keep vulnerability details in the private report. Maintainers use the private thread to triage the issue, verify a fix, and coordinate disclosure with the reporter. [GitHub issues](https://github.com/Sendatz/vega/issues)

We aim to send an initial triage response within 5 business days.

## Repository Trust Model

Review `.svega.json` and its executable settings before approving a repository. `svega` stores approval for the resolved repository path and the SHA-256 hash of the approved configuration in `~/.config/svega/trust.json`. If `XDG_CONFIG_HOME` is set, the store is `$XDG_CONFIG_HOME/svega/trust.json`. A change to `.svega.json` that changes the hash invalidates the approval. Review the new configuration before approving it again.

Repository Trust applies to shell commands in `checks` and `tests`, including each mode's `isolatedCommand`, as well as `verify.command`, `contract.routeExtractor`, and required workflow commands. A structured check parser such as `sarif`, `eslint-json`, or `vega-json` feeds findings into the ratchet. The check command still requires trust. Review any executable scripts or configuration those commands load, including Playwright config files.

Running a built-in tool with auto-detected executable repository configuration requires Repository Trust. Pure AST checks parse source without executing repository JavaScript and can run before approval.

Commands from the repository overlay require a matching `.svega.json` approval. A registered pack that supplies executable capabilities needs a verified SHA-256 pin and a source that matches `trustedSources` in the trust store. Packs inside the target repository also require repository approval. Run `svega pack add <source> --sha256 <hash>` with a checksum from a trusted release record. Add a reviewed source with `svega trust add-source <pattern>` and review pack updates before changing a pin. Approved commands run with the invoking user's permissions, subject to the execution controls below.

`svega contract --api-cwd <dir>` can scan backend source. If the resolved policy supplies `contract.routeExtractor`, the runner requires trust for that command before it can execute in the API directory.

### Bootstrap and declarative pattern checks

`svega pack bootstrap` preview inspects repository files (`package.json`, `.github/workflows/*.yml`, and Git history) without executing any command from the repository. Passing `--apply` is the explicit trust boundary that writes the pack under `~/.config/svega/packs/<id>`, records its SHA-256 pin, trusts its source, and seeds the initial baseline.

Declarative pattern checks (`guard.patternChecks`, added manually or via `svega pack add-rule`) are evaluated in-process on changed files without spawning subprocesses and therefore do not require executable trust approval. Regex patterns are bounded to 512 characters and structurally validated to reject nested quantifiers, quantified alternations, and backreferences.

Repro commands executed via `svega work repro` run with receipt-signing keys stripped from their environment.

## Test execution controls

`svega test --mode <name> [--isolated]` runs the test mode's declared command. With `--isolated` it requires and uses `isolatedCommand`. That command provides the actual isolation, such as a disposable test service or a container.

- `requireEnvFile` stops the run before launch if the file cannot be read inside the worktree or a required key is missing or has a different value. The test command is responsible for loading the file if it needs those values.
- `scrubEnv` deletes listed keys from the inherited process environment before applying the mode's `env` overrides. Keep scrubbed credentials out of the mode's environment and test inputs.
- `readOnlyWorktree` denies writes inside the target worktree for host commands on macOS. For direct Docker commands, use a read-only bind mount. On other platforms, supply the filesystem isolation in the command or its execution environment.

## Credentials for pack downloads

Store secret header values only in environment variables. In an HTTPS pack registration, reference the variable with `env:VAR_NAME`. For example, set the `Authorization` header to `env:SVEGA_PACK_AUTH` and supply the complete header value, including its scheme, in `SVEGA_PACK_AUTH`. The resolver expands the reference at request time and fails if the variable is missing. Keep raw credentials out of manifests, registrations, CLI arguments, and logs.

## Verdict and landing authentication

By default, `owner`, `verifier`, and `--by` are trusted local identity strings supplied by the caller. A caller can supply someone else's identity string.

HMAC receipt signing and issuer allowlists are opt-in. Set `SVEGA_VERIFIER_SIGNING_KEY` and `SVEGA_ROOT_SIGNING_KEY` for separate signing roles. `SVEGA_SIGNING_KEY` is the shared fallback. Set `SVEGA_REQUIRE_SIGNED_RECEIPTS=1` to require valid signatures, and use `SVEGA_AUTHORIZED_VERIFIERS` and `SVEGA_AUTHORIZED_ROOTS` to restrict issuers by role.

Receipt signing keys are stripped from Builder and test subprocess environments. Anyone who can verify an HMAC receipt with its key can also sign receipts. Keep the keys in trusted signing and landing environments and keep them out of untrusted workers' reach.

Merge authority depends on GitHub token scopes and the repository's branch protection and rulesets.

### Landing guard limits

When a Policy Pack enables `guard.requireLandingVerdict`, the installed PreToolUse hook refuses `gh pr merge`, `gh api repos/<org>/<repo>/pulls/<n>/merge -X PUT`, and direct `git push` to protected branches unless a valid independent passing verdict exists for the current patch ID and policy hash. The hook fails closed on unreadable verdict ledgers or timeouts.

This hook is a client-side seatbelt for agents operating through shell tools. It does not intercept merges performed through a web UI, direct HTTP clients (`curl`), or merge tools exposed by MCP servers. Server-side branch protection and repository rulesets remain the hard control that cannot be bypassed.

## Read-only verification

For a Codex Verifier, `svega mission` passes `--sandbox read-only`. Other harnesses rely on a post-run check that compares the worktree tree to the one recorded before review. That comparison detects changes present at the end of the run and provides no OS filesystem sandbox.

## Worktrees and Git history

`svega` keeps its generated configuration, temporary files, caches, locks, and evidence outside the target worktree. Missions create isolated job worktrees under the external cache. Commands you authorize can write to locations that their execution environment permits.

`svega` uses non-force pushes. Replace the angle-bracket placeholders with your values. For landing, fetch trunk and use a clean checkout of the pull request branch.

- **Mission draft PR.** With `--open-draft-pr`, finalization pushes the approved job branch and opens a draft pull request for review. Finalization requires a passing gate for the exact tree it commits. To finalize a prepared job, use its run and job IDs.

  ```sh
  svega mission finalize --run-id "<run-id>" --job-id "<job-id>" \
    --verdict approve --summary "<review-summary>" --open-draft-pr
  ```

  For a headless mission, supply the job manifest.

  ```sh
  svega mission run --jobs "<manifest-path>" --open-draft-pr
  ```

- **Stack handoff.** This mode evaluates trunk impact and validates the independent verdict for handoff. Supply the pull request number and the Git ref of its parent branch.

  ```sh
  svega land merge --mode stack --pr "<pr-number>" --base "<parent-ref>"
  ```

- **Full landing.** Only an explicit full landing invocation by an authorized operator or authorized automation can merge a pull request. Full landing requires a valid independent verdict, clean trunk impact, and a pinned head commit SHA.

  ```sh
  svega land merge --mode full --pr "<pr-number>"
  ```

  `svega` uses `gh pr merge <pr-number> --squash --match-head-commit <head-sha>` to bind the squash merge to that SHA. Add `--merge-queue` to the `svega` command to pass `--auto` to the GitHub CLI and request auto-merge. `svega` reads the state back from GitHub to verify the merge, queue entry, or pending auto-merge request.
