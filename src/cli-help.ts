import type { ParseArgsOptionsConfig } from 'node:util';

const flag = { type: 'boolean' } as const;
const option = { type: 'string' } as const;
const globalOptions = {
  cwd: option, home: option, json: flag, help: { ...flag, short: 'h' },
};
const pstackOptions = { pstack: flag, 'no-pstack': flag };
const repeated = { ...option, multiple: true } as const;
const jobOptions = { jobs: option, prompt: option, 'job-id': option, role: option, target: option };
const scoutOptions = { source: repeated, lens: repeated, tracker: option, base: option, backlog: option, 'business-context': option, 'dry-run': flag };
const scoutUsage = '[--source <bugs|tickets|maintenance|impact>] [--tracker <github|linear>] [--base <ref>] [--backlog <path|->] [--business-context <text>] [--dry-run]';
const dispatchOptions = { ...jobOptions, 'dry-run': flag, base: option, parallel: flag, concurrency: option, 'keep-branches': option };
const prOptions = { pr: option, base: option, head: option };
const measurementOptions = { cost: option, attempts: option, 'duration-ms': option };
const measuredCostOptions = { 'run-id': repeated, 'job-id': repeated, attempt: repeated, 'cost-usd': repeated };
type CommandGroup = 'setup' | 'repository' | 'checks' | 'tasks' | 'automation' | 'advanced';

interface CommandDefinition {
  readonly usage: string;
  readonly options: ParseArgsOptionsConfig;
  readonly summary: string;
  readonly group: CommandGroup;
  readonly primary?: true;
}

const commandGroupOrder: readonly { readonly id: CommandGroup; readonly heading: string }[] = [
  { id: 'setup', heading: 'Setup' },
  { id: 'repository', heading: 'Repository' },
  { id: 'checks', heading: 'Checks' },
  { id: 'tasks', heading: 'Tasks' },
  { id: 'automation', heading: 'Automation' },
  { id: 'advanced', heading: 'Advanced' },
];

const taskCommands = {
  task: {
    usage: 'add "<title>" [--bug | --change] [--expected-result <text>] [--owner <id>] [--harness <id>] [--model <full-id>] [--branch <name>] [--worktree <path>] [--base <ref>]\n'
      + '       svega task reproduce <id> [--accept-passing-base] [--timeout-ms <n>] -- <command...>\n'
      + '       svega task run-checks <id> [--test-mode <name>] [--max-diff-lines <n>] [--hard-max-diff-lines <n>] [--harness <id> --model <full-id>]\n'
      + '       svega task record-review <id> (--pass | --pass-with-notes | --fail) --by <reviewerId> --evidence <text> [--evidence <text> ...] [--summary <text>] [--scope-target <key> --scope-decision <approve|split> --scope-reason <text>]\n'
      + '       svega task split <id> --children <file|-> [--base <ref>]\n'
      + '       svega task approve-exception <id> --finding <id> --by <id> --reason <text> --proof <text> --expires-at <UTC>\n'
      + '       svega task check-merge <id> [--merge-commit | [--stacked] [--auto-merge] [--merge-queue] [--risk-auto]] [--trunk <ref>]\n'
      + '       svega task merge <id> [--merge-commit | [--auto-merge] [--merge-queue] [--risk-auto]] [--dry-run] [--trunk <ref>]\n'
      + '       svega task stop <id> --reason <cannot-reproduce|expected-behavior|high-risk|user-requested-stop> [--note <text>]\n'
      + '       svega task status\n'
      + '       svega task next\n'
      + '       svega task dispatch [--action -] [--json]\n'
      + '       svega task check-worker <task-id> <worker-id> <observation-file>\n'
      + '       svega task intervention start <task-id> --by <operator> [--reason <text>] [--cause <cause-id>] [--at <UTC>]\n'
      + '       svega task intervention end <task-id> [--id <int-id>] [--by <operator>] [--outcome <resolved|handed-back|stopped>] [--cause <cause-id>] [--reason <text>] [--at <UTC>]\n'
      + '       svega task intervention list [<task-id>]\n'
      + '       svega task record-regression <task-id> --by <operator> [--detected-at <UTC>] [--merged-at <UTC>] [--pr <n>] [--cause <cause-id>] [--fix-pr <n>] [--revert-sha <sha>] [--summary <text>]\n'
      + '       svega task regressions [<task-id>]\n'
      + '       svega task plan-next --json\n'
      + '       svega task plan-waves --tasks <file|->',
    options: {
      tasks: option, bug: flag, change: flag, 'expected-result': option, contract: option, owner: option, model: option, harness: option, branch: option, worktree: option,
      base: option, 'accept-passing-base': flag, 'allow-pass': flag, 'timeout-ms': option, 'test-mode': option, 'max-diff-lines': option, 'hard-max-diff-lines': option,
      children: option,
      pass: flag, 'pass-with-notes': flag, 'pass-notes': flag, fail: flag, by: option, evidence: repeated, summary: option,
      finding: option, proof: option, 'expires-at': option,
      'scope-target': option, 'scope-decision': option, 'scope-reason': option,
      stacked: flag, 'auto-merge': flag, merge: flag, 'merge-commit': flag, mode: option, trunk: option, 'merge-queue': flag, 'risk-auto': flag, 'dry-run': flag, reason: option, note: option,
      at: option, id: option, outcome: option, cause: option, 'detected-at': option, 'merged-at': option, pr: option,
      'fix-pr': option, 'revert-sha': option,
    },
    summary: 'Track a bug fix or change from creation through review and merge.',
    group: 'tasks',
    primary: true,
  },
  'run-summary': {
    usage: '[--since <date>] [--markdown]',
    options: { since: option, markdown: flag },
    summary: 'Summarize past runs and suggested tasks since a date.',
    group: 'tasks',
  },
  'check-history': {
    usage: '[--limit <n>]',
    options: { limit: option },
    summary: 'Show recent static check runs.',
    group: 'tasks',
  },
  agents: {
    usage: 'list | init | use <target> | set-role <role> <target> | set-weights <spec> | economics [--samples <path>] [--recommend] | compare --input <path> | identities [--samples <path>] [--json] | executions [--json] | record-execution <file> [--json] | record-cost --run-id <id> --job-id <id> --attempt <n> --cost-usd <usd>',
    options: { samples: option, recommend: flag, input: option, ...measuredCostOptions },
    summary: 'Configure which coding tool handles each role.',
    group: 'automation',
  },
  'select-agent': {
    usage: '[--jobs <manifest>] [--role <role>] [--target <id>] [--economics [--samples <path>]]',
    options: { ...jobOptions, economics: flag, samples: option },
    summary: 'Preview which coding tool would handle a job.',
    group: 'automation',
  },
  'run-agent': {
    usage: '[<prompt> | --prompt <text>] [--role <role>] [--target <id>] [--dry-run]',
    options: dispatchOptions,
    summary: 'Run one prompt noninteractively with a coding tool.',
    group: 'automation',
  },
  'run-jobs': {
    usage: '[<manifest> | --jobs <manifest>] [--parallel | --concurrency <n>] [--dry-run]',
    options: dispatchOptions,
    summary: 'Run a manifest of prompt jobs noninteractively.',
    group: 'automation',
  },
  'suggest-tasks': {
    usage: scoutUsage,
    options: scoutOptions,
    summary: 'Suggest tasks from bugs, tickets, maintenance or impact.',
    group: 'automation',
  },
  schedule: {
    usage: '[generate] --target <github-actions|launchd|cron|systemd|docker> --mode <full-check|fix-suggestions|suggest-tickets|suggest-by-impact> [--hour <n>] [--minute <n>]',
    options: { target: option, mode: option, slug: option, hour: option, minute: option, 'svega-bin': option, 'cache-root': option },
    summary: 'Print scheduler configuration for recurring checks or jobs.',
    group: 'automation',
  },
  'fix-suggestions': {
    usage: '[--base <ref>]',
    options: { base: option },
    summary: 'Run noninteractive fixes for suggested tasks.',
    group: 'automation',
  },
  'worker-tools': {
    usage: 'list | setup-example <kind> [--svega-bin <path>]',
    options: { 'svega-bin': option },
    summary: 'List detected worktree and agent managers or print setup examples.',
    group: 'automation',
  },
  pr: {
    usage: 'record-review --pr <ref> --owner <id> --verifier <id> --decision <pass|pass-notes|fail> --summary <text> --evidence <text> [--evidence <text> ...] [--base <ref>] [--head <ref>] [--gate-summary <text>] [--run-id <id>] [--signature <hex>] [--model <m>] [--cost <usd>] [--attempts <n>] [--duration-ms <ms>]\n'
      + '       svega pr check-review --pr <ref> [--base <ref>] [--head <ref>]\n'
      + '       svega pr list-reviews\n'
      + '       svega pr approve-rule-change --pr <ref> --by <approverId> --reason <text> --proof <ref> [--signature <hex>]\n'
      + '       svega pr approve-rule-change --current --pr <ref> [--owner <id>] [--base <ref>] [--head <ref>] --by <approverId> --reason <text> --proof <ref> [--signature <hex>]\n'
      + '       svega pr check-merge --pr <ref> [--stacked] [--base <ref>] [--head <ref>] [--trunk <ref>] [--rebased <n>] [--auto-merge] [--merge-queue] [--risk-auto]\n'
      + '       svega pr merge --pr <n> [--base <ref>] [--head <ref>] [--trunk <ref>] [--rebased <n>] [--auto-merge] [--merge-queue] [--risk-auto] [--dry-run]\n'
      + '       svega pr watch-post-merge <pr> [--expected-check <name> ...] [--release-check <name> ...] [--recheck-features] [--record-holds] [--json]\n'
      + '       svega pr list-holds [--json]\n'
      + '       svega pr resolve-hold <full-id> --by <login> --reason <text> --recheck-ref <sha256:...|https://...> [--json] [--home <path>] [--cwd <path>]\n'
      + '       svega pr verify-features --pr <n> --by <reviewer> [--base <ref>] [--head <ref>] [--trunk <ref>] [--json]\n'
      + '       svega pr check-features --pr <n> --mode <shadow|enforce> [--base <ref>] [--head <ref>] [--trunk <ref>] [--json]\n'
      + '       svega pr verify-budget --pr <n> [--by <reviewer>] [--base <ref>] [--head <ref>] [--trunk <ref>] [--json]\n'
      + '       svega pr check-budget --pr <n> [--base <ref>] [--head <ref>] [--trunk <ref>] [--json]\n'
      + '       svega pr export-ruleset [--name <name>] [--branch <branch> ...] [--required-check <context> ...] [--required-approvals <0-10>]',
    options: {
      ...prOptions, ...measurementOptions, owner: option, verifier: option, decision: option, summary: option,
      'from-mission': option, 'job-id': option, 'fleet-id': option,
      evidence: repeated, 'gate-summary': option, 'run-id': option, signature: option, model: option,
      by: option, reason: option, proof: option, current: flag,
      trunk: option, rebased: option, mode: option, stacked: flag, 'auto-merge': flag, 'merge-queue': flag, 'risk-auto': flag, 'dry-run': flag,
      name: option, branch: repeated, 'required-check': repeated, 'required-approvals': option,
      'expected-check': repeated, 'release-check': repeated, 'recheck-features': flag, 'record-holds': flag,
    },
    summary: 'Record and check PR reviews, rule-change approvals and merges.',
    group: 'advanced',
  },
  'job-run': {
    usage: 'prepare | run-checks <run-id> <job-id> | finish <run-id> <job-id> --verdict <approve|reject|escalate> --summary <text> [--owner <id>] [--verifier <id>] | run\n'
      + 'Prepare/run options: --jobs <manifest> | --prompt <text>, --base <ref>, --mode <harness-native|orchestrator-native|headless>, --worktree <path>, --keep-branches <verified-only|all|none>, --test-mode <name>, [--allow-same-verifier], [--open-draft-pr]\n'
      + 'Run options: --parallel <n>, --max-diff-lines <n>. Manifest jobs may set ownedPaths, dependsOn, features and resources',
    options: {
      ...pstackOptions, ...jobOptions, base: option, mode: option, 'run-id': option, 'keep-branches': option,
      worktree: option, 'test-mode': option, summary: option, verdict: option, 'blocking-reason': repeated, 'open-draft-pr': flag,
      'max-fix-rounds': option, 'svega-bin': option, builder: option, owner: option, verifier: option,
      'allow-same-verifier': flag, 'require-distinct-verifier': flag, parallel: option, 'max-diff-lines': option,
    },
    summary: 'Run an automated implementation, check and review cycle.',
    group: 'advanced',
  },
  'parallel-tasks': {
    usage: 'list | metrics | refresh [--observations <file.json>] [--now <iso>] | summary [--observations <file.json>]\n'
      + '       svega parallel-tasks add --id <id> --title <text> --branch <branch> --owner <id> [--model <m>] [--pr <n>] [--stage <stage>] [--stuck-after-ms <ms>]\n'
      + '       svega parallel-tasks update --id <id> [--owner <id>] [--model <name>] [--stage <stage>] [--stop-reason <reason>] [--repro <text>] [--non-bug] [--pushed-sha <sha>] [--trail-at <iso>] [--pr <n>] [--attempts <n>] [--rebased <n>] [--cost <usd>] [--duration-ms <ms>] [--reverted]',
    options: {
      ...measurementOptions, id: option, title: option, branch: option, owner: option, model: option,
      pr: option, stage: option, 'stuck-after-ms': option, 'stop-reason': option, repro: option, 'non-bug': flag,
      'pushed-sha': option, 'trail-at': option, rebased: option, reverted: flag, observations: option, now: option,
    },
    summary: 'Existing parallel-task records.',
    group: 'advanced',
  },
  hook: {
    usage: '<claude|codex|cursor|build|gemini|devin> | session-start <claude|codex|gemini|devin>',
    options: {},
    summary: 'Coding-tool hook callback entry point.',
    group: 'advanced',
  },
} satisfies Record<string, CommandDefinition>;

export { commandGroupOrder, flag, globalOptions, option, pstackOptions, repeated, taskCommands, type CommandDefinition };
