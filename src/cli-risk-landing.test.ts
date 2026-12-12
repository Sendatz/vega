import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { automationHoldDir } from './cli-features.js';
import { recordAutomationHold } from './core/automation-hold.js';
import { resolveRepoStateDir } from './core/cache.js';
import { defaultWorkStorePath } from './core/work.js';

const execFileAsync = promisify(execFile);
const cli = fileURLToPath(new URL('./cli.js', import.meta.url));

const gitHome = mkdtempSync(join(tmpdir(), 'svega-risk-git-'));
writeFileSync(join(gitHome, 'gitconfig'), '');
const gitIsolation = (home: string): NodeJS.ProcessEnv => ({
  HOME: home, GIT_CONFIG_GLOBAL: join(gitHome, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
});
test.after(() => rmSync(gitHome, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...gitIsolation(gitHome) } }).trim();
}

const deployment = {
  SVEGA_VERIFIER_SIGNING_KEY: 'verifier-key-marker',
  SVEGA_AUTHORIZED_VERIFIERS: 'reviewer',
  SVEGA_UNATTENDED_FEATURES: 'app',
  SVEGA_AUDIT_PERCENT: '0',
};

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function fakeGhScript(logFile: string, headSha: string, trunkSha: string): string {
  return `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const log = ${JSON.stringify(logFile)};
fs.appendFileSync(log, args.slice(0, 2).join(' ') + '\\n');
const merged = fs.readFileSync(log, 'utf8').includes('pr merge');
if (args[0] === 'repo') {
  process.stdout.write(JSON.stringify({ defaultBranchRef: { name: 'main', target: { oid: ${JSON.stringify(trunkSha)} } } }));
} else if (args[1] === 'view') {
  process.stdout.write(JSON.stringify({
    number: 42,
    state: merged ? 'MERGED' : 'OPEN',
    baseRefName: 'main',
    baseRefOid: ${JSON.stringify(trunkSha)},
    headRefOid: ${JSON.stringify(headSha)},
    mergedAt: merged ? '2026-01-01T06:00:00.000Z' : null,
    mergeCommit: merged ? { oid: '${'9'.repeat(40)}' } : null,
    statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
  }));
}
`;
}


const driverScript = `
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const present = existsSync(join(process.env.SVEGA_REPO_ROOT, process.argv[2]));
writeFileSync(join(process.env.SVEGA_EVIDENCE_DIR, 'screen.txt'), 'present: ' + present);
writeFileSync(process.env.SVEGA_OBSERVED_JSON, JSON.stringify({ present }));
`;

function writeExercisePack(root: string, covered: readonly string[]): string {
  const dir = join(root, 'exercise-pack');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'fixture-exercise', name: 'fixture-exercise', scope: 'project',
    checks: [{ id: 'fixture-exercise-check', command: 'node "${packDir}/exercise.mjs"', parser: 'exit-code', evidence: 'exercise' }],
    verify: {
      drivers: [{
        id: 'cli', kind: 'cli', evidenceGlob: ['screen.txt'],
        exercise: `node "\${packDir}/drive.mjs" "${covered[0]}"`,
        envTemplate: { SVEGA_EXPECTED_JSON: '{"present":true}' },
      }],
      featureMap: [{ id: 'app', coveredFiles: covered, driverId: 'cli', scenario: 'module present', required: true }],
    },
  }));
  writeFileSync(join(dir, 'drive.mjs'), driverScript);
  writeFileSync(join(dir, 'exercise.mjs'), [
    "import assert from 'node:assert/strict';",
    "import { execFileSync } from 'node:child_process';",
    "import { join } from 'node:path';",
    "import { pathToFileURL } from 'node:url';",
    "const files = execFileSync('git', ['ls-files', '*.js'], { encoding: 'utf8' }).split('\\n').filter((file) => file !== '' && !/\\.test\\.js$|__tests__/.test(file));",
    "assert.ok(files.length > 0, 'fixture has no source modules to exercise');",
    "for (const file of files) {",
    "  const exported = await import(pathToFileURL(join(process.cwd(), file)).href);",
    "  assert.ok(Object.keys(exported).length > 0, `${file} exports nothing`);",
    "  if (file === 'search.js') assert.ok(exported.empty === null || (Array.isArray(exported.empty) && exported.empty.length === 0), 'search.js empty export');",
    "}",
    "",
  ].join('\n'));
  return dir;
}

async function reviewedTask(
  t: test.TestContext,
  baseFiles: Readonly<Record<string, string>>,
  change: (worktree: string, succeed: (...args: string[]) => Promise<void>) => void | Promise<void>,
  covered: readonly string[] = ['search.js', 'search.test.js'],
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-risk-landing-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const ghLog = join(root, 'gh.log');
  for (const dir of [repo, home, bin]) mkdirSync(dir);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test User');
  git(repo, 'config', 'user.email', 'test@example.com');
  writeFiles(repo, baseFiles);
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');

  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('SVEGA_'))),
    ...gitIsolation(home),
    ...deployment,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: join(root, 'cache'),
    PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
  };
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

  const runWith = async (overrides: NodeJS.ProcessEnv, ...args: string[]) => {
    try {
      const { stdout, stderr } = await execFileAsync(
        process.execPath, [cli, '--cwd', repo, '--home', home, ...args], { cwd: repo, env: { ...env, ...overrides }, timeout: 60_000 },
      );
      return { code: 0, stdout, stderr };
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { code: failed.code ?? 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
    }
  };
  const run = (...args: string[]) => runWith({}, ...args);
  const succeed = async (...args: string[]) => {
    const result = await run(...args);
    assert.equal(result.code, 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  };

  await succeed('pack', 'register', writeExercisePack(root, covered), '--trust');
  await succeed('task', 'add', 'Change search', '--change', '--owner', 'implementer');
  const commonDir = realpathSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const store = JSON.parse(readFileSync(defaultWorkStorePath(resolveRepoStateDir(commonDir, env)), 'utf8'));
  const worktree = store.items[0].binding.worktreeRoot as string;
  await change(worktree, succeed);
  git(worktree, 'add', '-A');
  git(worktree, 'commit', '-m', 'change search');
  Object.assign(env, { SVEGA_PR_NUMBER: '42', SVEGA_PR_HEAD_SHA: git(worktree, 'rev-parse', 'HEAD') });
  await succeed('task', 'run-checks', 'task-1');
  await succeed('task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'verified');
  writeFileSync(join(bin, 'gh'), fakeGhScript(ghLog, git(worktree, 'rev-parse', 'HEAD'), git(repo, 'rev-parse', 'main')), { mode: 0o755 });

  const ghCalls = () => existsSync(ghLog) ? readFileSync(ghLog, 'utf8').trim().split('\n') : [];
  // Reconciles first so the task records its PR number, then issues signed evidence from the reviewed checkout.
  const verifyCandidate = async (overrides: NodeJS.ProcessEnv = {}) => {
    await succeed('task', 'check-merge', 'task-1');
    const issued = await runWith(overrides, '--cwd', worktree, 'pr', 'verify-features', '--pr', '42', '--by', 'reviewer');
    assert.equal(issued.code, 0, `${issued.stdout}\n${issued.stderr}`);
  };

  return { root, repo, worktree, run, runWith, succeed, verifyCandidate, ghCalls };
}

const source = 'export const empty = null;\n';
const changedSource = 'export const empty = [];\n';
const testSource = "import test from 'node:test';\ntest('search', () => {});\n";

test('small change with a test is low risk and merges with --risk-auto', async (t) => {
  const task = await reviewedTask(t, { 'search.js': source }, (worktree) => {
    writeFiles(worktree, { 'search.js': changedSource, 'search.test.js': testSource });
  });
  await task.verifyCandidate();

  const preview = await task.run('task', 'check-merge', 'task-1', '--risk-auto', '--json');
  assert.equal(preview.code, 0, `${preview.stdout}\n${preview.stderr}`);
  const report = JSON.parse(preview.stdout);
  assert.deepEqual(report.automation, { eligible: true, reasons: [] });
  assert.equal(report.risk.tier, 'low');
  assert.equal(report.risk.decision, 'auto-merge');
  assert.equal(report.next, 'svega task merge task-1');

  const merged = await task.run('task', 'merge', 'task-1', '--risk-auto', '--json');
  assert.equal(merged.code, 0, `${merged.stdout}\n${merged.stderr}`);
  assert.equal(JSON.parse(merged.stdout).risk.decision, 'auto-merge');
  assert.ok(task.ghCalls().includes('pr merge'));
});

test('change without a test needs human review and --risk-auto blocks before landing calls gh', async (t) => {
  const task = await reviewedTask(t, { 'search.js': source }, (worktree) => {
    writeFiles(worktree, { 'search.js': changedSource });
  });

  const preview = await task.run('task', 'check-merge', 'task-1');
  assert.equal(preview.code, 0, `${preview.stdout}\n${preview.stderr}`);
  assert.match(preview.stdout, /^Risk: medium \(human-review\) — non-doc change without test changes$/m);
  assert.match(preview.stdout, /^next: svega task merge task-1$/m);

  const gated = await task.run('task', 'check-merge', 'task-1', '--risk-auto', '--json');
  assert.equal(gated.code, 1, `${gated.stdout}\n${gated.stderr}`);
  assert.match(JSON.parse(gated.stdout).next, /human review/);

  const blocked = await task.run('task', 'merge', 'task-1', '--risk-auto', '--json');
  assert.equal(blocked.code, 1, `${blocked.stdout}\n${blocked.stderr}`);
  const report = JSON.parse(blocked.stdout);
  assert.equal(report.result.status, 'blocked');
  assert.match(report.result.reason, /Risk policy \(medium\/human-review\)/);
  assert.equal(report.risk.decision, 'human-review');
  assert.deepEqual(task.ghCalls().filter((call) => call !== 'pr view'), []);

  const merged = await task.run('task', 'merge', 'task-1');
  assert.equal(merged.code, 0, `${merged.stdout}\n${merged.stderr}`);
  assert.ok(task.ghCalls().includes('pr merge'));
});

test('deleting a test does not count as a test change', async (t) => {
  const task = await reviewedTask(t, { 'search.js': source, '__tests__/search.js': testSource }, (worktree) => {
    writeFiles(worktree, { 'search.js': changedSource });
    rmSync(join(worktree, '__tests__/search.js'));
  });

  const preview = await task.run('task', 'check-merge', 'task-1', '--risk-auto', '--json');
  assert.equal(preview.code, 1, `${preview.stdout}\n${preview.stderr}`);
  const { risk } = JSON.parse(preview.stdout);
  assert.deepEqual(risk, { tier: 'medium', decision: 'human-review', reasons: ['non-doc change without test changes'] });
});

test('renames keep the previous path for protected-path and lockfile risk, and binary files count no lines', async (t) => {
  const overlay = JSON.stringify({
    guard: { protectedPaths: [{ id: 'secrets', pattern: 'secrets/**', reason: 'Secrets need review.', enforce: 'default', suggestedCommand: 'ask a maintainer' }] },
  });
  const baseFiles = { '.svega.json': overlay, 'search.js': source, 'secrets/a b.txt': 'one\ntwo\nthree\n', 'package-lock.json': '{\n  "a": 1\n}\n' };
  const task = await reviewedTask(t, baseFiles, (worktree) => {
    git(worktree, 'mv', 'secrets/a b.txt', 'moved.txt');
    git(worktree, 'mv', 'package-lock.json', 'old-lock.txt');
    writeFiles(worktree, { 'image.bin': '\0\u0001\u0002', 'search.test.js': testSource });
  });

  const preview = await task.run('task', 'check-merge', 'task-1', '--json');
  assert.equal(preview.code, 0, `${preview.stdout}\n${preview.stderr}`);
  const { risk } = JSON.parse(preview.stdout);
  assert.equal(risk.tier, 'high');
  assert.deepEqual(risk.reasons, ['protected paths changed: secrets/a b.txt', 'lockfile changed']);
});

test('protected paths match like the write guard and block --risk-auto', async (t) => {
  const rule = { reason: 'Secrets need review.', enforce: 'default', suggestedCommand: 'ask a maintainer' };
  const overlay = JSON.stringify({
    guard: { protectedPaths: [{ ...rule, id: 'env', pattern: '.env' }, { ...rule, id: 'secrets', pattern: 'secrets/' }] },
  });
  const task = await reviewedTask(t, { '.svega.json': overlay, 'search.js': source }, (worktree) => {
    writeFiles(worktree, { 'config/.env': 'MODE=test\n', 'secrets/key.txt': 'placeholder\n', 'search.test.js': testSource });
  });
  const expected = { tier: 'high', decision: 'human-review', reasons: ['protected paths changed: config/.env, secrets/key.txt'] };

  const preview = await task.run('task', 'check-merge', 'task-1', '--risk-auto', '--json');
  assert.equal(preview.code, 1, `${preview.stdout}\n${preview.stderr}`);
  assert.deepEqual(JSON.parse(preview.stdout).risk, expected);

  const blocked = await task.run('task', 'merge', 'task-1', '--risk-auto', '--json');
  assert.equal(blocked.code, 1, `${blocked.stdout}\n${blocked.stderr}`);
  const report = JSON.parse(blocked.stdout);
  assert.equal(report.result.status, 'blocked');
  assert.deepEqual(report.risk, expected);
  assert.deepEqual(task.ghCalls().filter((call) => call !== 'pr view'), []);
});

test('an absolute exact protected path rates high and blocks --risk-auto', async (t) => {
  const packDir = mkdtempSync(join(tmpdir(), 'svega-risk-pack-'));
  t.after(() => rmSync(packDir, { recursive: true, force: true }));
  const task = await reviewedTask(t, { 'src/secret.ts': source, 'search.js': source }, async (worktreeRoot, succeed) => {
    const rule = { id: 'secret', pattern: join(worktreeRoot, 'src/secret.ts'), matchMode: 'exact', reason: 'Secrets need review.', enforce: 'default', suggestedCommand: 'ask a maintainer' };
    writeFiles(packDir, {
      'svega-pack.json': JSON.stringify({ version: 1, id: 'secret-pack', name: 'Secret pack', scope: 'personal', guard: { protectedPaths: [rule] } }),
    });
    await succeed('pack', 'add', packDir);
    writeFiles(worktreeRoot, { 'src/secret.ts': changedSource, 'search.test.js': testSource });
  });

  const preview = await task.run('task', 'check-merge', 'task-1', '--risk-auto', '--json');
  assert.equal(preview.code, 1, `${preview.stdout}\n${preview.stderr}`);
  const { risk } = JSON.parse(preview.stdout);
  assert.equal(risk.tier, 'high');
  assert.equal(risk.decision, 'human-review');
  assert.ok(risk.reasons.includes('protected paths changed: src/secret.ts'), preview.stdout);

  const blocked = await task.run('task', 'merge', 'task-1', '--risk-auto', '--json');
  assert.equal(blocked.code, 1, `${blocked.stdout}\n${blocked.stderr}`);
  const report = JSON.parse(blocked.stdout);
  assert.equal(report.result.status, 'blocked');
  assert.deepEqual(report.risk, risk);
  assert.deepEqual(task.ghCalls().filter((call) => call !== 'pr view'), []);
});

test('merge --risk-auto blocks without invoking gh', async (t) => {
  const task = await reviewedTask(t, { 'search.js': source }, (worktree) => {
    writeFiles(worktree, { 'search.js': changedSource });
  });

  const blocked = await task.run('task', 'merge', 'task-1', '--risk-auto', '--json');
  assert.equal(blocked.code, 1, `${blocked.stdout}\n${blocked.stderr}`);
  const { result } = JSON.parse(blocked.stdout);
  assert.equal(result.status, 'blocked');
  assert.match(result.reason, /Risk policy \(medium\/human-review\)/);
  assert.deepEqual(task.ghCalls(), []);
});

test('a large pure rename counts no changed lines when diff.renames is disabled', async (t) => {
  const large = Array.from({ length: 151 }, (_, index) => `export const value${index} = ${index};\n`).join('');
  const task = await reviewedTask(t, { 'large.js': large }, (worktree) => {
    git(worktree, 'config', 'diff.renames', 'false');
    git(worktree, 'mv', 'large.js', 'moved.js');
    writeFiles(worktree, { 'search.test.js': testSource });
  }, ['moved.js', 'large.js', 'search.test.js']);
  await task.verifyCandidate();

  const preview = await task.run('task', 'check-merge', 'task-1', '--risk-auto', '--json');
  assert.equal(preview.code, 0, `${preview.stdout}\n${preview.stderr}`);
  const { risk } = JSON.parse(preview.stdout);
  assert.equal(risk.tier, 'low');
  assert.equal(risk.decision, 'auto-merge');
});

test('check-merge accepts a tracked filename that is a single space', async (t) => {
  const task = await reviewedTask(t, { 'search.js': source }, (worktree) => {
    writeFiles(worktree, { ' ': 'space\n', 'search.test.js': testSource });
  });

  const preview = await task.run('task', 'check-merge', 'task-1', '--json');
  assert.equal(preview.code, 0, `${preview.stdout}\n${preview.stderr}`);
  assert.ok(JSON.parse(preview.stdout).risk);
});

const unattendedChecks: readonly (readonly string[])[] = [
  ['task', 'check-merge', 'task-1', '--risk-auto'],
  ['task', 'check-merge', 'task-1', '--auto-merge'],
  ['task', 'check-merge', 'task-1', '--merge-queue'],
  ['task', 'land', 'task-1', '--auto-merge'],
];

type ReviewedTask = Awaited<ReturnType<typeof reviewedTask>>;

async function refusedCheck(task: ReviewedTask, reason: RegExp, args = unattendedChecks[0] ?? [], env: NodeJS.ProcessEnv = {}) {
  const result = await task.runWith(env, ...args, '--json');
  assert.equal(result.code, 1, `${args.join(' ')} ${reason}\n${result.stdout}\n${result.stderr}`);
  const report = JSON.parse(result.stdout);
  assert.equal(report.automation.eligible, false, `${reason}`);
  assert.match(report.automation.reasons.join('\n'), reason);
  assert.ok(report.risk.tier, 'risk fields are preserved');
  assert.doesNotMatch(report.next, /svega task merge/, `${reason}`);
}

async function staleReview(task: ReviewedTask) {
  const result = await task.run('task', 'check-merge', 'task-1', '--risk-auto', '--json');
  assert.equal(result.code, 1, result.stdout);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Cannot check merge for task-1 in stage/);
}

async function smallTask(t: test.TestContext) {
  return reviewedTask(t, { 'search.js': source }, (worktree) => {
    writeFiles(worktree, { 'search.js': changedSource, 'search.test.js': testSource });
  });
}

test('unattended task checks refuse a candidate without current signed evidence', async (t) => {
  const task = await smallTask(t);
  await task.succeed('task', 'check-merge', 'task-1');
  for (const args of unattendedChecks) await refusedCheck(task, /Stored evidence is missing/, args);
  await refusedCheck(task, /SVEGA_VERIFIER_SIGNING_KEY|SVEGA_AUTHORIZED_VERIFIERS/, undefined, { SVEGA_AUTHORIZED_VERIFIERS: '' });
  const manual = await task.run('task', 'check-merge', 'task-1', '--json');
  assert.equal(manual.code, 0, manual.stdout);
  assert.equal(JSON.parse(manual.stdout).automation, undefined);

  await task.verifyCandidate();
  for (const args of unattendedChecks) {
    const eligible = await task.run(...args, '--json');
    assert.equal(eligible.code, 0, `${args.join(' ')}\n${eligible.stdout}\n${eligible.stderr}`);
    assert.deepEqual(JSON.parse(eligible.stdout).automation, { eligible: true, reasons: [] });
  }
  await refusedCheck(task, /evidence-unverified/, undefined, { SVEGA_AUDIT_PERCENT: '1' });
  await refusedCheck(task, /feature-not-allowed/, undefined, { SVEGA_UNATTENDED_FEATURES: 'other' });

  await task.verifyCandidate({ SVEGA_AUDIT_PERCENT: '100' });
  await refusedCheck(task, /sampled-for-review/, undefined, { SVEGA_AUDIT_PERCENT: '100' });
  await task.verifyCandidate();

  const commonDir = realpathSync(git(task.repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const holds = automationHoldDir(resolveRepoStateDir(commonDir, { SVEGA_CACHE_DIR: join(task.root, 'cache') }));
  await recordAutomationHold(holds, {
    featureId: 'app', revision: git(task.worktree, 'rev-parse', 'HEAD'), reason: 'ci', policyDigest: 'c'.repeat(64),
  });
  await refusedCheck(task, /feature-held/);
  rmSync(holds, { recursive: true });

  writeFiles(task.repo, { 'docs/note.md': 'trunk moved\n' });
  git(task.repo, 'add', 'docs/note.md');
  git(task.repo, 'commit', '-m', 'trunk moves');
  await refusedCheck(task, /evidence-unverified/);
});

test('unattended task checks refuse a changed policy, a new head and unmapped paths', async (t) => {
  const task = await smallTask(t);
  await task.verifyCandidate();
  const extra = join(task.root, 'extra');
  writeFiles(extra, { 'svega-pack.json': JSON.stringify({
    version: 1, id: 'extra', name: 'extra', scope: 'project',
    guard: { protectedPaths: [{ id: 'docs', pattern: 'docs/**', reason: 'review', suggestedCommand: 'ask' }] },
  }) });
  await task.succeed('pack', 'register', extra);
  await staleReview(task);

  const uncovered = await reviewedTask(t, { 'search.js': source, 'old.js': source }, (worktree) => {
    git(worktree, 'mv', 'old.js', 'renamed.js');
    writeFiles(worktree, { 'search.js': changedSource, 'search.test.js': testSource });
  }, ['search.js', 'search.test.js', 'renamed.js']);
  await uncovered.succeed('task', 'check-merge', 'task-1');
  await refusedCheck(uncovered, /No required feature covers: old\.js/);

  const unmatched = await reviewedTask(t, { 'search.js': source }, (worktree) => {
    writeFiles(worktree, { 'search.js': changedSource, 'search.test.js': testSource });
  }, ['elsewhere.js']);
  await unmatched.succeed('task', 'check-merge', 'task-1');
  await refusedCheck(unmatched, /no-required-features|No required feature covers/);

  writeFiles(task.worktree, { 'search.js': 'export const empty = [ ];\n' });
  git(task.worktree, 'commit', '-am', 'new head');
  await staleReview(task);
});

const unattendedMerges: readonly (readonly string[])[] = [
  ['task', 'merge', 'task-1', '--risk-auto'],
  ['task', 'merge', 'task-1', '--auto-merge'],
  ['task', 'land', 'task-1', '--merge', '--auto-merge'],
  ['task', 'land', 'task-1', '--merge', '--merge-queue'],
];

test('unattended task merges never reach gh pr merge until the candidate is verified', async (t) => {
  const task = await smallTask(t);
  await task.succeed('task', 'check-merge', 'task-1');
  const refused = async (args: readonly string[], reason: RegExp, env: NodeJS.ProcessEnv = {}) => {
    const result = await task.runWith(env, ...args, '--json');
    assert.equal(result.code, 1, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
    const report = JSON.parse(result.stdout);
    assert.equal(report.result.status, 'blocked');
    assert.match(report.result.reason, reason);
    assert.match(report.automation.reasons.join('\n'), reason);
    assert.equal(report.risk.decision, 'auto-merge');
    assert.ok(!task.ghCalls().includes('pr merge'), args.join(' '));
  };
  for (const args of unattendedMerges) await refused(args, /Stored evidence is missing/);
  await task.verifyCandidate();
  await refused(unattendedMerges[1] ?? [], /evidence-unverified/, { SVEGA_AUDIT_PERCENT: '1' });

  const merged = await task.run(...(unattendedMerges[2] ?? []), '--json');
  assert.equal(merged.code, 0, `${merged.stdout}\n${merged.stderr}`);
  assert.equal(JSON.parse(merged.stdout).result.status, 'merged');
  assert.ok(task.ghCalls().includes('pr merge'));
});

test('a trusted PR head mismatch blocks a verified low-risk unattended merge', async (t) => {
  const task = await smallTask(t);
  await task.verifyCandidate();
  await task.succeed('task', 'check-merge', 'task-1', '--risk-auto');

  const mismatch = { SVEGA_PR_HEAD_SHA: git(task.repo, 'rev-parse', 'main') };
  const blocked = await task.runWith(mismatch, 'task', 'merge', 'task-1', '--risk-auto', '--json');
  assert.equal(blocked.code, 1, `${blocked.stdout}\n${blocked.stderr}`);
  const report = JSON.parse(blocked.stdout);
  assert.equal(report.result.status, 'blocked');
  assert.match(report.result.reason, /SVEGA_PR_HEAD_SHA does not match the checked out commit/);
  assert.equal(report.risk.tier, 'low');
  assert.ok(!task.ghCalls().includes('pr merge'));
});

test('a high-risk change refuses every unattended task merge before any gh call', async (t) => {
  const rule = { id: 'secrets', pattern: 'secrets/', reason: 'Secrets need review.', enforce: 'default', suggestedCommand: 'ask a maintainer' };
  const overlay = JSON.stringify({ guard: { protectedPaths: [rule] } });
  const task = await reviewedTask(t, { '.svega.json': overlay, 'search.js': source }, (worktree) => {
    writeFiles(worktree, { 'secrets/key.txt': 'placeholder\n', 'search.test.js': testSource });
  });
  for (const args of unattendedMerges) {
    const result = await task.run(...args, '--json');
    assert.equal(result.code, 1, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
    assert.match(JSON.parse(result.stdout).result.reason, /Risk policy \(high\/human-review\)/);
    assert.deepEqual(task.ghCalls(), [], args.join(' '));
  }
});

const prChecks: readonly (readonly string[])[] = [
  ['pr', 'check-merge', '--pr', '42', '--risk-auto'],
  ['pr', 'check-merge', '--pr', '42', '--auto-merge'],
  ['land', 'check', '--pr', '42', '--merge-queue'],
  ['land', 'check-merge', '--pr', '42', '--risk-auto'],
];

async function prReviewedTask(t: test.TestContext) {
  const task = await smallTask(t);
  await task.succeed('--cwd', task.worktree, 'pr', 'record-review', '--pr', '42', '--owner', 'implementer',
    '--verifier', 'reviewer', '--decision', 'pass', '--summary', 'reviewed', '--evidence', 'observed');
  return task;
}

test('PR and CI checks return the same unattended verdict as the task check', async (t) => {
  const task = await prReviewedTask(t);
  await task.succeed('task', 'check-merge', 'task-1');
  const agree = async (eligible: boolean, reason: RegExp) => {
    const expected = JSON.parse((await task.run('task', 'check-merge', 'task-1', '--risk-auto', '--json')).stdout).automation;
    assert.equal(expected.eligible, eligible);
    assert.match(expected.reasons.join('\n'), reason);
    for (const args of prChecks) {
      const result = await task.run('--cwd', task.worktree, ...args, '--json');
      assert.equal(result.code, eligible ? 0 : 1, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
      assert.deepEqual(JSON.parse(result.stdout).automation, expected, args.join(' '));
    }
  };

  await agree(false, /Stored evidence is missing/);
  const manual = await task.run('--cwd', task.worktree, 'pr', 'check-merge', '--pr', '42', '--json');
  assert.equal(manual.code, 0, `${manual.stdout}\n${manual.stderr}`);
  assert.equal(JSON.parse(manual.stdout).automation, undefined);
  await task.verifyCandidate();
  await agree(true, /^$/);
  writeFiles(task.repo, { 'docs/note.md': 'trunk moved\n' });
  git(task.repo, 'add', 'docs/note.md');
  git(task.repo, 'commit', '-m', 'trunk moves');
  await agree(false, /evidence-unverified/);
});

const prMerges: readonly (readonly string[])[] = [
  ['pr', 'merge', '--pr', '42', '--auto-merge'],
  ['pr', 'merge', '--pr', '42', '--risk-auto'],
  ['pr', 'merge', '--pr', '42', '--auto-merge', '--dry-run'],
  ['land', 'merge', '--pr', '42', '--mode', 'full', '--merge-queue'],
  ['land', 'merge', '--pr', '42', '--auto-merge'],
];

test('PR and CI merges, including dry runs, require the same unattended verdict', async (t) => {
  const task = await prReviewedTask(t);
  await task.succeed('task', 'check-merge', 'task-1');
  const land = async (args: readonly string[]) => {
    const result = await task.run('--cwd', task.worktree, ...args, '--json');
    assert.notEqual(result.stdout, '', `${args.join(' ')}\n${result.stderr}`);
    return { code: result.code, ...JSON.parse(result.stdout) };
  };

  for (const args of prMerges) {
    const refused = await land(args);
    assert.deepEqual([refused.code, refused.result.status], [1, 'blocked'], args.join(' '));
    assert.match(refused.result.reason, /Stored evidence is missing/, args.join(' '));
    assert.equal(refused.automation.eligible, false);
  }
  assert.ok(!task.ghCalls().includes('pr merge'));

  await task.verifyCandidate();
  const preview = await land(prMerges[2] ?? []);
  assert.deepEqual([preview.result.status, preview.automation], ['dry-run', { eligible: true, reasons: [] }]);
  assert.ok(!task.ghCalls().includes('pr merge'));
  const merged = await land(prMerges[0] ?? []);
  assert.deepEqual([merged.code, merged.result.status], [0, 'merged'], merged.result.reason);
  assert.ok(task.ghCalls().includes('pr merge'));
});

const taskVerdictSurfaces: readonly (readonly string[])[] = [
  ...prChecks,
  ['pr', 'merge', '--pr', '42', '--auto-merge', '--dry-run'],
  ['land', 'merge', '--pr', '42', '--mode', 'full', '--merge-queue', '--dry-run'],
];

test('a task review recorded before the PR number satisfies every unattended PR surface', async (t) => {
  const task = await smallTask(t);
  await task.verifyCandidate();
  await task.succeed('task', 'check-merge', 'task-1', '--auto-merge');
  const inWorktree = (args: readonly string[], env: NodeJS.ProcessEnv = {}) =>
    task.runWith(env, '--cwd', task.worktree, ...args, '--json');

  for (const args of taskVerdictSurfaces) {
    const result = await inWorktree(args);
    const report = JSON.parse(result.stdout);
    const expected = args.includes('--dry-run') ? [1, 'dry-run'] : [0, undefined];
    assert.deepEqual([result.code, report.result?.status], expected, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
    assert.deepEqual(report.automation, { eligible: true, reasons: [] }, args.join(' '));
  }
  const manual = await inWorktree(['pr', 'check-merge', '--pr', '42']);
  assert.equal(JSON.parse(manual.stdout).action, 'blocked-no-verdict', manual.stdout);
  const unrelated = await inWorktree(['pr', 'check-merge', '--pr', '43', '--auto-merge']);
  assert.equal(JSON.parse(unrelated.stdout).action, 'blocked-no-verdict', unrelated.stdout);

  const refused = async (label: string) => {
    for (const args of taskVerdictSurfaces) {
      const result = await inWorktree(args);
      assert.equal(result.code, 1, `${label} ${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
      const report = JSON.parse(result.stdout);
      assert.equal(report.action ?? report.impact.action, 'blocked-no-verdict', `${label} ${args.join(' ')}`);
      assert.equal(report.automation.eligible, false, `${label} ${args.join(' ')}`);
    }
  };
  const directReview = (decision: string) => task.succeed(
    '--cwd', task.worktree, 'pr', 'record-review', '--pr', '42', '--owner', 'implementer',
    '--verifier', 'reviewer', '--decision', decision, '--summary', 'direct', '--evidence', 'observed',
  );
  await directReview('fail');
  await refused('denying direct review');
  await task.succeed('pr', 'record-review', '--pr', '42', '--owner', 'implementer',
    '--verifier', 'reviewer', '--decision', 'pass', '--summary', 'reviewed trunk', '--evidence', 'observed');
  await refused('stale direct review');
  assert.ok(!task.ghCalls().includes('pr merge'));
});

test('a refused unattended task check never advises an executable merge', async (t) => {
  const task = await smallTask(t);
  await task.verifyCandidate();
  const refusals: readonly (readonly string[])[] = [
    ['task', 'check-merge', 'task-1', '--auto-merge', '--trunk', 'HEAD'],
    ['task', 'check-merge', 'task-1', '--risk-auto', '--trunk', 'HEAD'],
    ['task', 'land', 'task-1', '--merge-queue', '--trunk', 'HEAD'],
  ];
  const cwd = task.worktree;
  for (const args of refusals) {
    const json = await task.run('--cwd', cwd, ...args, '--json');
    assert.equal(json.code, 1, `${args.join(' ')}\n${json.stdout}\n${json.stderr}`);
    const report = JSON.parse(json.stdout);
    assert.equal(report.automation.eligible, false, args.join(' '));
    assert.doesNotMatch(report.next, /svega (task|pr|land) (merge|land)\b|gh pr merge/, args.join(' '));
    const text = await task.run('--cwd', cwd, ...args);
    assert.equal(text.code, 1, text.stdout);
    assert.doesNotMatch(text.stdout, /svega (task|pr|land) (merge|land)\b|gh pr merge/, args.join(' '));
  }
});

test('unattended PR surfaces read #42 as PR 42 and still reject other spellings', async (t) => {
  const task = await smallTask(t);
  await task.verifyCandidate();
  const inWorktree = (args: readonly string[]) => task.run('--cwd', task.worktree, ...args, '--json');
  const hashed = (args: readonly string[]) => args.map((arg) => arg === '42' ? '#42' : arg);

  for (const args of taskVerdictSurfaces.map(hashed)) {
    const result = await inWorktree(args);
    const report = JSON.parse(result.stdout);
    assert.deepEqual(report.automation, { eligible: true, reasons: [] }, `${args.join(' ')}\n${result.stdout}`);
    assert.equal(report.action ?? report.impact.action, 'merge', args.join(' '));
  }
  for (const ref of ['##42', '#42x', '# 42', '#0', '#-42', '42#', '#']) {
    const result = await inWorktree(['pr', 'merge', '--pr', ref, '--auto-merge']);
    assert.notEqual(result.code, 0, `${ref}\n${result.stdout}`);
  }
  assert.ok(!task.ghCalls().includes('pr merge'));

  const merged = await inWorktree(['pr', 'merge', '--pr', '#42', '--auto-merge']);
  assert.equal(merged.code, 0, `${merged.stdout}\n${merged.stderr}`);
  assert.equal(JSON.parse(merged.stdout).result.status, 'merged');
});

for (const ref of ['42', '#42']) {
  test(`unattended task landing is covered by the direct review of PR ${ref}, never by a task review it replaced`, async (t) => {
    const task = await reviewedTask(t, { 'search.js': source }, (worktree) => {
      writeFiles(worktree, { 'notes.md': 'preparation\n' });
      git(worktree, 'add', 'notes.md');
      git(worktree, 'commit', '-m', 'preparation');
      git(worktree, 'branch', 'next-main');
      writeFiles(worktree, { 'search.js': changedSource, 'search.test.js': testSource });
    });
    await task.succeed('task', 'check-merge', 'task-1');
    const oldTrunk = git(task.repo, 'rev-parse', 'main');
    const newTrunk = git(task.worktree, 'rev-parse', 'next-main');
    const moveTrunk = (sha: string) => {
      git(task.repo, 'update-ref', 'refs/remotes/origin/main', sha);
      writeFileSync(join(task.root, 'bin', 'gh'),
        fakeGhScript(join(task.root, 'gh.log'), git(task.worktree, 'rev-parse', 'HEAD'), sha), { mode: 0o755 });
    };
    const inWorktree = (...args: string[]) => task.succeed('--cwd', task.worktree, ...args);
    const directReview = (decision: string) => inWorktree('pr', 'record-review', '--pr', ref, '--owner', 'implementer',
      '--verifier', 'reviewer', '--decision', decision, '--summary', 'direct', '--evidence', 'observed');
    const surfaces: readonly (readonly string[])[] = [
      ['task', 'check-merge', 'task-1', '--auto-merge'],
      ['task', 'merge', 'task-1', '--auto-merge'],
      ['task', 'land', 'task-1', '--merge', '--merge-queue'],
      ['--cwd', task.worktree, 'pr', 'check-merge', '--pr', ref, '--auto-merge'],
    ];
    const refused = async (label: string) => {
      for (const args of surfaces) {
        const result = await task.run(...args, '--json');
        assert.equal(result.code, 1, `${label} ${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
        const report = JSON.parse(result.stdout);
        assert.equal(report.action ?? report.impact.action, 'blocked-no-verdict', `${label} ${args.join(' ')}`);
      }
      assert.ok(!task.ghCalls().includes('pr merge'), label);
    };

    await directReview('fail');
    await refused('denying direct review over a current task review');
    moveTrunk(newTrunk);
    await refused('denying direct review after the trunk moved');
    await directReview('pass');
    moveTrunk(oldTrunk);
    await refused('stale direct review over a current task review');

    moveTrunk(newTrunk);
    await inWorktree('pr', 'verify-features', '--pr', '42', '--by', 'reviewer');
    for (const args of [surfaces[0] ?? [], surfaces[3] ?? []]) {
      const result = await task.run(...args, '--json');
      assert.equal(result.code, 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
      assert.deepEqual(JSON.parse(result.stdout).automation, { eligible: true, reasons: [] }, args.join(' '));
    }
    const manual = await task.run('task', 'check-merge', 'task-1', '--json');
    assert.equal(JSON.parse(manual.stdout).impact.action, 'blocked-no-verdict', manual.stdout);
    const merged = await task.run('task', 'merge', 'task-1', '--auto-merge', '--json');
    assert.equal(merged.code, 0, `${merged.stdout}\n${merged.stderr}`);
    assert.equal(JSON.parse(merged.stdout).result.status, 'merged');
  });
}

test('an unattended task check refused for its review advises a refresh instead of a merge', async (t) => {
  const task = await smallTask(t);
  await task.succeed('task', 'check-merge', 'task-1');
  const advice = async (args: readonly string[]) => {
    const json = await task.run(...args, '--json');
    const text = await task.run(...args);
    assert.deepEqual([json.code, text.code], [1, 1], `${args.join(' ')}\n${json.stdout}\n${json.stderr}`);
    const report = JSON.parse(json.stdout);
    assert.ok(text.stdout.endsWith(`next: ${report.next}\n`), text.stdout);
    assert.doesNotMatch(text.stdout, /svega (task|pr|land) (merge|land)\b|gh pr merge/, args.join(' '));
    return { action: report.impact.action, next: report.next as string };
  };

  for (const args of unattendedChecks) {
    assert.deepEqual(await advice(args), { action: 'merge', next: 'request human review of PR #42 before merging task-1' });
  }
  await task.succeed('--cwd', task.worktree, 'pr', 'record-review', '--pr', '42', '--owner', 'implementer',
    '--verifier', 'reviewer', '--decision', 'fail', '--summary', 'direct', '--evidence', 'observed');
  for (const args of unattendedChecks) {
    const { action, next } = await advice(args);
    assert.equal(action, 'blocked-no-verdict');
    assert.match(next, /svega pr record-review --pr 42\b.*svega pr verify-features --pr 42\b.*task-1/, args.join(' '));
  }
});

for (const ref of ['42', '#42']) {
  test(`a review of an earlier head under PR ${ref} does not mask the current task review, and a current refusal prevails`, async (t) => {
    const directReview = (decision: string, succeed: (...args: string[]) => Promise<void>, cwd: string) => succeed(
      '--cwd', cwd, 'pr', 'record-review', '--pr', ref, '--owner', 'implementer',
      '--verifier', 'reviewer', '--decision', decision, '--summary', 'direct', '--evidence', 'observed',
    );
    const task = await reviewedTask(t, { 'search.js': source }, async (worktree, succeed) => {
      writeFiles(worktree, { 'search.js': changedSource });
      git(worktree, 'commit', '-am', 'earlier head');
      await directReview('pass', succeed, worktree);
      writeFiles(worktree, { 'search.test.js': testSource });
    });
    await task.verifyCandidate();
    const surfaces: readonly (readonly string[])[] = [
      ['task', 'check-merge', 'task-1', '--auto-merge'],
      ['--cwd', task.worktree, 'pr', 'check-merge', '--pr', '42', '--auto-merge'],
      ['--cwd', task.worktree, 'land', 'check', '--pr', '#42', '--merge-queue'],
    ];
    for (const args of surfaces) {
      const result = await task.run(...args, '--json');
      assert.equal(result.code, 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
      assert.deepEqual(JSON.parse(result.stdout).automation, { eligible: true, reasons: [] }, args.join(' '));
    }

    await directReview('fail', task.succeed, task.worktree);
    for (const args of [...surfaces, ['task', 'merge', 'task-1', '--auto-merge']]) {
      const result = await task.run(...args, '--json');
      assert.equal(result.code, 1, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
      const report = JSON.parse(result.stdout);
      assert.equal(report.action ?? report.impact.action, 'blocked-no-verdict', args.join(' '));
    }
    assert.ok(!task.ghCalls().includes('pr merge'));
  });
}
