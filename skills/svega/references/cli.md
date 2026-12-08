# Vega CLI reference

## Primary commands

| Command | What it decides | Copy |
| --- | --- | --- |
| `init` | Install guards and skills into your agent harnesses | `svega init` |
| `status` | Show this repository's gate, open work, and next step | `svega status` |
| `doctor` | Diagnose the installation and this repository | `svega doctor` |
| `context` | Inspect detected stack, policy, and execution route | `svega context --json` |
| `check` | Run the gate on the current diff | `svega check --base <base>` |
| `test` | Run a test mode the policy defines | `svega test --mode unit` |
| `pack` | Create, register, and inspect Policy Packs | `svega pack explain` |
| `trust` | Approve the commands the gate may run | `svega trust status` |
| `work` | Track work from framing and repro through gate, verdict, and landing | `svega work status` |
| `evolve` | Turn repeated mistakes into enforced rules | `svega evolve mine --json` |

## Everything else

**Start**
- `config`: Show or change user settings
- `install`: Install or remove guards and skills for chosen harnesses
- `upgrade`: Detect and apply harness, skill, and policy pack upgrades
- `help`: Show commands

**Gate**
- `verify`: Run the policy's browser verification
- `contract`: Check API clients against the server contract
- `formal`: Run formal models
- `baseline`: Show or record the baseline of existing findings
- `scope`: Choose which organizations and folders Vega acts in
- `extend`: Register repository skills, workflows, and conventions

**Work**
- `digest`: Summarize outcomes since a date
- `log`: Show recent gate runs

**Automation**
- `agents`: Choose which agent takes which role
- `route`: Show which agent a job would go to
- `run`: Dispatch one prompt to an agent CLI, headless
- `batch`: Dispatch a manifest of prompts, headless
- `scout`: Find candidate work
- `schedule`: Emit a scheduler entry for a nightly mode
- `nightly-audit`: Run the full gate and report
- `nightly-fix`: Fix what the nightly audit found
- `ticket-harvester`: Find candidate work in tickets
- `impact-scout`: Find candidate work ranked by impact
- `orchestrators`: List detected orchestrators

**Plumbing**
- `fleet`: Track parallel work from reproduction to merge
- `verdict`: Record and check independent verdicts
- `land`: Decide whether a verified PR may merge, and merge it
- `mission`: Run a headless build, gate, and verify loop
- `hook`: Harness hook entry point

## Troubleshooting

| Symptom | Next step |
| --- | --- |
| `requires trust approval for <pack>` | `svega trust add-source <pack source>` |
| `requires trust approval for .svega.json` | `svega trust approve` |
| `SHA-256 mismatch for pack <id>` | Review the pack diff, then `svega pack sync --force` |
| `requires a SHA-256 pin` | `svega pack sync` |
| A pack applies to the wrong repositories | Add `match.repos` to its manifest, then `svega pack sync --force` |
| pstack must be off for one repository | `{"pstack":{"enabled":false}}` in `.svega.json` |
| pstack must be off everywhere | `svega config set pstack off` |
