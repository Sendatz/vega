# Vega CLI reference

## Primary commands

| Command | What it does | Example |
| --- | --- | --- |
| `init` | Set up Vega and install its integration in detected coding tools | `svega init` |
| `doctor` | Find problems with the installation or this repository's settings | `svega doctor` |
| `status` | Show check settings, open tasks, and the next step | `svega status` |
| `check` | Run static checks on the current changes | `svega check --base <base>` |
| `pack` | Create and manage rule packs for checks, tests, and restricted operations | `svega pack show-active` |
| `trust` | Manage approvals to run commands from this repository or a rule source | `svega trust status` |
| `task` | Track a bug fix or change from creation through review and merge | `svega task status` |

## Everything else

**Setup**
- `integrations`: Install or remove integrations for chosen coding tools
- `config`: Show or change user settings
- `upgrade`: Preview or apply updates to installed integrations and rule files (`--check-remote` checks upstream versions read-only)
- `help`: Show commands and options

**Repository**
- `context`: Print machine-readable repository settings and execution route
- `repositories`: Choose which organizations and folders Vega applies to
- `extensions`: Register repository instructions, procedures, and conventions

**Checks**
- `test`: Run a configured test suite (`svega test --mode <name>`)
- `test-ui`: Run configured UI or custom verification
- `check-api`: Check API clients against OpenAPI and server routes
- `check-model`: Verify Quint models (`svega check-model --spec <id>`). For coverage, missing tools, and reviewing changed files, read `references/model-checks.md`.
- `baseline`: Show or record saved existing findings (`svega baseline record`)

**Tasks**
- `run-summary`: Summarize past runs and suggested tasks since a date
- `check-history`: Show recent static check runs

**Automation**
- `agents`: Configure which coding tool handles each role
- `select-agent`: Preview which coding tool would handle a job
- `run-agent`: Run one prompt noninteractively with a coding tool
- `run-jobs`: Run a manifest of prompt jobs noninteractively
- `suggest-tasks`: Suggest tasks from bugs, tickets, maintenance, or impact
- `schedule`: Print scheduler configuration for recurring checks or jobs
- `fix-suggestions`: Run noninteractive fixes for suggested tasks
- `worker-tools`: List detected worktree and agent managers or print setup examples

**Advanced**
- `pr`: Record and check PR reviews, rule-change approvals, and merges
- `job-run`: Run an automated implementation, check, and review cycle
- `parallel-tasks`: Existing parallel-task records
- `hook`: Coding-tool hook callback entry point

## Troubleshooting

| Symptom | Next step |
| --- | --- |
| Repository configuration awaits approval (`.svega.json` or repo rules) | Review `.svega.json`, then run `svega trust approve` |
| External rule source awaits approval | Review the source, then run `svega trust add-source <source-pattern>` |
| SHA-256 checksum mismatch for a rule set | Review the rule file diff; run `svega pack sync --update-all-checksums` only if you intend to update every registered checksum pin |
| Registered rule set requires a SHA-256 pin | Run `svega pack sync` |
| A rule set applies to the wrong repositories | Add `match.repos` in its `svega-pack.json`, then review and run `svega pack sync --update-all-checksums` |
| Turn off `pstack` for one repository | Set `{"pstack":{"enabled":false}}` in `.svega.json` |
| Turn off `pstack` everywhere | Run `svega config set pstack off` |
