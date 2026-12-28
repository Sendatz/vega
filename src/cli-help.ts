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

const commands = {
  init: {
    usage: '[--pstack | --no-pstack] [--preset <strict|standard|off>] [--svega-bin <path>] [--dry-run] [--yes]',
    options: { ...pstackOptions, preset: option, 'svega-bin': option, 'dry-run': flag, yes: flag },
    summary: 'Set up Vega and install its integration in detected coding tools.',
    group: 'setup',
    primary: true,
  },
  doctor: {
    usage: '[--pstack | --no-pstack] [--svega-bin <path>] [--base <ref>]',
    options: { ...pstackOptions, 'svega-bin': option, base: option },
    summary: 'Find problems with the installation or this repository’s settings.',
    group: 'setup',
    primary: true,
  },
  integrations: {
    usage: '[install | remove] [--tool <name|all>] [--svega-bin <path>] [--dry-run]',
    options: { tool: repeated, harness: repeated, uninstall: flag, 'svega-bin': option, 'dry-run': flag },
    summary: 'Install or remove integrations for chosen coding tools.',
    group: 'setup',
  },
  config: {
    usage: 'show | set pstack <auto|on|off> | set policy-preset <strict|standard|off> | add-resolver <scheme> --command <cmd...> | remove-resolver <scheme>',
    options: {},
    summary: 'Show or change user settings.',
    group: 'setup',
  },
  upgrade: {
    usage: '[--apply] [--all-packs] [--skip-generated-rules] [--skip-integrations] [--svega-bin <path>] [--check-remote [--channel <github-main|npm-latest>]]',
    options: {
      apply: flag, 'all-packs': flag, 'skip-generated-rules': flag, 'no-bootstrap': flag,
      'skip-integrations': flag, 'no-harnesses': flag, 'svega-bin': option,
      'check-remote': flag, channel: option,
    },
    summary: 'Preview or apply updates to installed integrations and rule files.',
    group: 'setup',
  },
  help: {
    usage: '[<command>] [--all]',
    options: { all: flag },
    summary: 'Show commands and options.',
    group: 'setup',
  },
  status: {
    usage: '',
    options: {},
    summary: 'Show check settings, open tasks and the next step.',
    group: 'repository',
    primary: true,
  },
  context: {
    usage: '[--pstack | --no-pstack] [--worker-launch <auto|direct|orca>]',
    options: { ...pstackOptions, 'worker-launch': repeated },
    summary: 'Print machine-readable repository settings and execution route.',
    group: 'repository',
  },
  repositories: {
    usage: 'show | init | add-org <org> | add-dir <dir> | exclude-dir <dir>',
    options: {},
    summary: 'Choose which organizations and folders Vega applies to.',
    group: 'repository',
  },
  extensions: {
    usage: 'list | suggest [--apply | --print-repo-config] | init | add-skill <id> <path> | add-workflow <id> --command <cmd> | add-convention <id> <path> | remove <id>',
    options: {
      apply: flag, 'print-repo-config': flag, 'emit-overlay': flag, command: option, path: option,
      stage: option, description: option, 'repo-match': option, required: flag,
    },
    summary: 'Register repository instructions, procedures and conventions.',
    group: 'repository',
  },
  check: {
    usage: '[--base <ref>] [--files <file...>] [--full] [--preset <strict|standard|off>] [--agent-feedback]',
    options: { base: option, files: repeated, full: flag, preset: option, 'agent-feedback': flag },
    summary: 'Run static checks on the current changes.',
    group: 'checks',
    primary: true,
  },
  'audit-architecture': {
    usage: '--policy <json-file> --base <rev> [--head <rev>]',
    options: { policy: option, base: option, head: option },
    summary: 'Audit architecture rules between two committed revisions.',
    group: 'checks',
  },
  pack: {
    usage: 'list | generate [--apply] [--include <id,...>] [--exclude <id,...>] [--id <rule-set-id>] [--no-baseline] [--skip-history] [--model-hints]\n'
      + '       svega pack create <id> --scope <scope> [--match-repo <pattern>] [--extends <id>] [--out <dir>]\n'
      + '       svega pack register <source> [--id <id>] [--scope <scope>] [--sha256 <hash>] [--header <K=env:VAR>] [--trust]\n'
      + '       svega pack unregister <id> | validate <path> | show-active | bundle <dir> --out <file.tgz>\n'
      + '       svega pack sync [<pack-id>] [--update-checksum] [--update-all-checksums] [--ttl-seconds <n>]\n'
      + '       svega pack update <id-or-dir> --from <file|-> [--dry-run] [--force]\n'
      + '       svega pack migrate [<id-or-dir>] [--apply] [--match-repo <org/name>] [--all]\n'
      + '       svega pack add-pattern-check <id> --id <rule-id> --pattern <text> [--regex] [--files <glob>] --reason <text> [--fix <hint>] [--severity <error|warn>] [--finding-scope <mode>] [--locked]\n'
      + '       svega pack synth-rule --id <rule-id> --pattern <text> --reason <text> [--regex] [--files <glob>] [--suggested-fix <hint>] [--severity <error|warn>] [--ratchet-mode <diff-lines|diff-files|baseline-fingerprint>] [--samples <path> [--promote <pack-dir>] [--cause <cause-id>] [--at <UTC>] [--no-record]]\n'
      + '       svega pack backtests [--rule <rule-id>] [--cause <cause-id>]\n'
      + '       svega pack record-fix --cause <cause-id> --layer <design|types|static-rules|runtime-checks|formal-models|review> --by <operator> --summary <text> [--rule <rule-id>] [--pr <n>] [--commit <sha>] [--at <UTC>]\n'
      + '       svega pack fixes [--cause <cause-id>] [--layer <layer>]\n'
      + '       svega pack test-restriction <path> (--command <cmd> | --write <file>)\n'
      + '       svega pack export-shared <id> --to <team|org> [--out <dir-or-tgz>] [--id <new-id>] [--match-org <org>] [--match-repo <org/name>] [--include-checks-tests-and-verify]\n'
      + '       svega pack find-recurring-issues [--lookback <n>] [--min-occurrences <n>] [--format <text|markdown>]\n'
      + '       svega pack add-suggestions --rules-file <dir-or-file> [--ids <id1,id2>] [--lookback <n>] [--min-occurrences <n>] [--dry-run]\n'
      + '       svega pack find-covered-instructions',
    options: {
      scope: option, extends: repeated, out: option, id: option, sha256: option, header: repeated,
      'match-repo': repeated, 'match-org': repeated, trust: flag,
      'update-all-checksums': flag, 'update-checksum': flag, from: option, force: flag, 'ttl-seconds': option, command: option, write: option,
      apply: flag, all: flag, include: repeated, exclude: repeated, 'no-baseline': flag, 'skip-history': flag, 'no-mine': flag,
      'model-hints': flag,
      to: option, 'include-checks-tests-and-verify': flag, 'keep-executables': flag,
      pattern: option, regex: flag, files: repeated, reason: option, message: option, fix: option,
      'finding-scope': option, ratchet: option, severity: option, locked: flag,
      lookback: option, 'min-occurrences': option, format: option, 'rules-file': option, pack: option, ids: option, 'dry-run': flag,
      samples: option, promote: option, 'suggested-fix': option, 'ratchet-mode': option,
      'no-record': flag, cause: option, rule: option, layer: option, by: option, at: option, summary: option, pr: option, commit: option,
    },
    summary: 'Create and manage rule packs for checks, tests and restricted operations.',
    group: 'checks',
    primary: true,
  },
  trust: {
    usage: 'status | approve | revoke | add-source <pattern> | remove-source <pattern>',
    options: {},
    summary: 'Manage approvals to run commands from this repository or a rule source.',
    group: 'checks',
    primary: true,
  },
  test: {
    usage: '--mode <name> [--isolated] [--file <file> | --affected [--base <ref>]] [--dry-run]',
    options: { mode: option, isolated: flag, file: option, affected: flag, base: option, 'dry-run': flag },
    summary: 'Run a configured test suite.',
    group: 'checks',
  },
  'test-ui': {
    usage: '[--config <path>] [--spec <filter>] [--dry-run]',
    options: { config: option, spec: option, 'dry-run': flag },
    summary: 'Run configured UI or custom verification.',
    group: 'checks',
  },
  'check-api': {
    usage: '[--spec <path>] [--api-cwd <dir>] [--route-extractor <cmd>] [--client-root <dir>] [--base <ref>] [--changed]',
    options: { spec: option, 'api-cwd': option, 'route-extractor': option, 'client-root': option, base: option, changed: flag },
    summary: 'Check API clients against OpenAPI and server routes.',
    group: 'checks',
  },
  'check-model': {
    usage: '[--dir <path>] [--spec <id> | --all] [--verify-mutants]',
    options: { dir: repeated, spec: option, all: flag, 'verify-mutants': flag },
    summary: 'Verify Quint models.',
    group: 'checks',
  },
  baseline: {
    usage: '[show | record] [--dry-run] [--base <ref>]',
    options: { update: flag, 'dry-run': flag, base: option },
    summary: 'Show or record saved existing findings.',
    group: 'checks',
  },
  task: {
    usage: 'add "<title>" [--bug | --change] [--expected-result <text>] [--owner <id>] [--harness <id>] [--model <full-id>] [--branch <name>] [--worktree <path>] [--base <ref>]\n'
      + '       svega task reproduce <id> [--accept-passing-base] [--timeout-ms <n>] -- <command...>\n'
      + '       svega task reproduce <id> --accept-passing-base --existing-test <absolute.cjs> --requirement-test <absolute.cjs> [--timeout-ms <n>]\n'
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
      base: option, 'accept-passing-base': flag, 'allow-pass': flag, 'existing-test': repeated, 'requirement-test': repeated, 'timeout-ms': option, 'test-mode': option, 'max-diff-lines': option, 'hard-max-diff-lines': option,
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

function helpJson() {
  const entries = Object.entries<CommandDefinition>(commands);
  return {
    primary: entries.filter(([, def]) => def.primary === true).map(([name]) => name),
    commands: entries.map(([name, { group, summary, usage }]) => ({ name, group, summary, usage })),
  };
}

function formatHelpText(all: boolean): string {
  const entries = Object.entries<CommandDefinition>(commands)
    .filter(([, def]) => all || def.primary === true);
  const width = Math.max(10, ...entries.map(([name]) => name.length + 2));
  const lines = [
    'Vega checks code changes and tracks tasks through review and merge.',
    '',
    'Usage: svega <command> [options]',
  ];
  for (const { id, heading } of commandGroupOrder) {
    const groupEntries = entries.filter(([, def]) => def.group === id);
    if (groupEntries.length === 0) continue;
    lines.push('', heading);
    for (const [name, { summary }] of groupEntries) {
      lines.push(`  ${name.padEnd(width)}${summary}`);
    }
  }
  if (!all) {
    lines.push('', 'In a coding tool, type /svega and say what you want built or fixed.');
  } else {
    lines.push('');
  }
  lines.push('Run "svega help --all" for every command, "svega <command> --help" for options.');
  return lines.join('\n');
}

function renderHelp(args: readonly string[]): string {
  return args.includes('--json') ? JSON.stringify(helpJson(), null, 2) : formatHelpText(args.includes('--all'));
}

export { commands, formatHelpText, globalOptions, helpJson, option, renderHelp };
