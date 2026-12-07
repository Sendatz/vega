### Setup

**You own the gate. The operator owns one decision: trusting the commands it will run.**

1. Run `svega extend suggest --json`. Read `run:` lines in `.github/workflows/*.yml`, `Makefile` targets, and the conventions in the context. List every lint, typecheck, format, and test command with its source file and line.
2. Run each command once on the clean tree. A command that fails now is existing debt: it stays out of the gate and goes in the reply.
3. Show the passing commands as a table: command, source, `check` or `test`. Ask once: "Trust these commands to run in the gate?" No → stop and report the gate as BARE.
4. `<id>` is `<org>-<repo>` from `context.repo` (`<repo>` alone without an org). `<dir>` is `~/.config/svega/packs/<id>`. Run `svega pack init <id> --scope project --out <dir>`.
5. Edit `<dir>/svega-pack.json`: set `match.repos` to `["<org>/<repo>"]`; add each static command to `checks` as `{ "id": "<name>", "command": "<command>" }` with no `ratchetMode`; put the test command in `tests.unit.command`. Structured parsers and guards: `references/pack-templates.md`.
6. Run `svega pack validate <dir>`, `svega pack add <dir>`, then `svega trust add-source <absolute dir>`.
7. Run `svega check`, then `svega test --mode unit`. Every pack check prints its own line and passes. `requires trust approval` → rerun step 6. `SHA-256 mismatch` after an edit → show the operator the diff, then `svega pack sync --force`.
8. Run `svega pack explain`. The pack is listed and each check shows `(project/<id>)`.

**Reply:** the gate before and after, each command now gated and where it came from, each command left out and why, the pack path, and three requests the operator can now make.
