import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolveRepoStateDir } from './core/cache.js';
import { applyGate, applyVerdict, createWork, defaultWorkStorePath } from './core/work.js';
import { assessPatchRisk, automationHoldDir, decideReviewedCandidate, unattendedDeployment, unattendedDigest } from './cli-features.js';
import { recordAutomationHold } from './core/automation-hold.js';
import type { VerdictRecord, WorkItem } from './types.js';

const execFileAsync = promisify(execFile);
const cli = fileURLToPath(new URL('./cli.js', import.meta.url));

const driverScript = `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const state = readFileSync(join(process.env.SVEGA_REPO_ROOT, 'src', 'app.txt'), 'utf8').trim();
appendFileSync(process.argv[2], state + '\\n');
writeFileSync(join(process.env.SVEGA_EVIDENCE_DIR, 'screen.txt'), 'screen: ' + state);
writeFileSync(process.env.SVEGA_OBSERVED_JSON, JSON.stringify({ state }));
process.exit(state === 'broken' ? 1 : 0);
`;

const deployment = {
  SVEGA_VERIFIER_SIGNING_KEY: 'verifier-key-marker',
  SVEGA_AUTHORIZED_VERIFIERS: 'reviewer',
  SVEGA_UNATTENDED_FEATURES: 'app',
  SVEGA_AUDIT_PERCENT: '0',
};

const appFiles = { 'src/app.txt': 'fixed\n', 'src/app.test.js': "import test from 'node:test';\ntest('app', () => {});\n" };

type Environment = Readonly<Record<string, string | undefined>>;

// Fixture children and their Git descendants must not read the caller's Git or Vega configuration.
const isolatedEnv: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_') && !name.startsWith('SVEGA_'))),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  XDG_CONFIG_HOME: '/dev/null',
};

interface FixtureOptions {
  readonly files?: Readonly<Record<string, string>>;
  readonly envTemplate?: Readonly<Record<string, string>>;
  readonly review?: boolean;
}

interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: isolatedEnv, encoding: 'utf8' }).trim();
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function writeFeaturePack(dir: string, spawnLog: string, envTemplate: Readonly<Record<string, string>>): void {
  writeFiles(dir, {
    'svega-pack.json': JSON.stringify({
      version: 1, id: 'fixture-features', name: 'fixture-features', scope: 'project',
      verify: {
        drivers: [{
          id: 'cli', kind: 'cli', evidenceGlob: ['screen.txt'],
          exercise: `${JSON.stringify(process.execPath)} "\${packDir}/drive.mjs" ${JSON.stringify(spawnLog)}`,
          envTemplate: { SVEGA_EXPECTED_JSON: '{"state":"fixed"}', ...envTemplate },
        }],
        featureMap: [{ id: 'app', coveredFiles: ['src'], driverId: 'cli', scenario: 'app starts', required: true }],
      },
    }),
    'drive.mjs': driverScript,
  });
}

async function fixture(t: test.TestContext, options: FixtureOptions = {}) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'svega-verify-features-')));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const repo = join(parent, 'repo');
  const home = join(parent, 'home');
  const bin = join(parent, 'bin');
  const pack = join(parent, 'pack');
  const cache = join(parent, 'cache');
  const spawnLog = join(parent, 'spawns.log');
  const ghLog = join(parent, 'gh.log');
  for (const dir of [repo, home, bin]) mkdirSync(dir);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test User');
  git(repo, 'config', 'user.email', 'test@example.com');
  writeFiles(repo, { 'src/app.txt': 'broken\n', 'README.md': 'readme\n' });
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'checkout', '-q', '-b', 'feature');
  writeFiles(repo, options.files ?? appFiles);
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'change');
  const prEvent = { SVEGA_PR_NUMBER: '7', SVEGA_PR_HEAD_SHA: git(repo, 'rev-parse', 'HEAD') };
  writeFeaturePack(pack, spawnLog, options.envTemplate ?? {});
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho "$@" >> '${ghLog}'\nexit 1\n`, { mode: 0o755 });

  const base: NodeJS.ProcessEnv = {
    ...isolatedEnv,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: cache,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
    ...prEvent,
  };
  const run = async (args: readonly string[], env: Environment = deployment): Promise<Run> => {
    try {
      const { stdout, stderr } = await execFileAsync(
        process.execPath, [cli, '--cwd', repo, '--home', home, ...args], { cwd: repo, env: { ...base, ...env }, timeout: 120_000 },
      );
      return { code: 0, stdout, stderr };
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      return { code: failed.code ?? 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
    }
  };
  const succeed = async (args: readonly string[]): Promise<Run> => {
    const result = await run(args);
    assert.equal(result.code, 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
    return result;
  };
  const report = async (args: readonly string[], env?: Environment) => {
    const result = await run([...args, '--json'], env);
    assert.notEqual(result.stdout, '', result.stderr);
    return { code: result.code, ...(JSON.parse(result.stdout) as Report) };
  };

  await succeed(['pack', 'register', pack, '--trust']);
  const review = () => succeed(['pr', 'record-review', '--pr', '7', '--owner', 'builder', '--verifier', 'reviewer',
    '--decision', 'pass', '--summary', 'reviewed', '--evidence', 'observed']);
  if (options.review !== false) await review();

  const spawns = () => existsSync(spawnLog) ? readFileSync(spawnLog, 'utf8').trim().split('\n') : [];
  const ghCalls = () => existsSync(ghLog) ? readFileSync(ghLog, 'utf8').trim().split('\n') : [];
  return { parent, repo, home, cache, prEvent, run, succeed, report, review, spawns, ghCalls };
}

interface Report {
  readonly valid?: boolean;
  readonly reasons: readonly string[];
  readonly ownerId?: string;
  readonly verifierId?: string;
  readonly bug?: boolean;
  readonly headSha?: string;
  readonly trunkSha?: string;
  readonly requiredFeatures?: readonly string[];
  readonly coveredFeatures?: readonly string[];
  readonly uncoveredPaths?: readonly string[];
  readonly receiptPath?: string;
  readonly policyDigest?: string;
  readonly eligible?: boolean;
  readonly mode?: string;
  readonly prRef?: string;
  readonly risk?: { readonly reasons: readonly string[] };
}

const verify = ['pr', 'verify-features', '--pr', '7', '--by', 'reviewer'] as const;
const enforce = ['pr', 'check-features', '--pr', '7', '--mode', 'enforce'] as const;

type Task = Awaited<ReturnType<typeof fixture>>;

function fileContents(dir: string): readonly string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => `${join(entry.parentPath, entry.name)}:${readFileSync(join(entry.parentPath, entry.name), 'utf8')}`)
    .sort();
}

function holdDirectory(task: Task): string {
  const commonDir = realpathSync(git(task.repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  return automationHoldDir(resolveRepoStateDir(commonDir, { SVEGA_CACHE_DIR: task.cache }));
}

async function denied(task: Task, name: string, reason: RegExp, env?: Readonly<Record<string, string>>): Promise<void> {
  const spawned = task.spawns().length;
  const result = await task.report(enforce, env);
  assert.equal(result.code, 1, name);
  assert.equal(result.eligible, false, name);
  assert.match(result.reasons.join('\n'), reason, name);
  assert.equal(task.spawns().length, spawned, name);
  assert.deepEqual(task.ghCalls(), [], name);
}

test('G5a1 verify-features resolves the reviewed identity and declines anyone else before a driver runs', async (t) => {
  const task = await fixture(t, { review: false });
  const declined = async (name: string, args: readonly string[], reason: RegExp, env?: Readonly<Record<string, string>>) => {
    const result = await task.report(args, env);
    assert.equal(result.code, 1, name);
    assert.equal(result.valid, false, name);
    assert.match(result.reasons.join('\n'), reason, name);
    assert.deepEqual(task.spawns(), [], name);
  };

  await declined('no verdict', verify, /No independent verdict/);
  await task.review();
  await declined('no signing key', verify, /SVEGA_VERIFIER_SIGNING_KEY/, { SVEGA_AUTHORIZED_VERIFIERS: 'reviewer' });
  await declined('no verifier roster', verify, /SVEGA_AUTHORIZED_VERIFIERS/, { SVEGA_VERIFIER_SIGNING_KEY: 'verifier-key-marker' });
  await declined('duplicate roster', verify, /duplicate/i, { ...deployment, SVEGA_AUTHORIZED_VERIFIERS: 'reviewer,reviewer' });
  await declined('unlisted caller', ['pr', 'verify-features', '--pr', '7', '--by', 'someone'], /not an authorized verifier/);
  await declined('listed but not the reviewer', ['pr', 'verify-features', '--pr', '7', '--by', 'other'], /recorded verifier/,
    { ...deployment, SVEGA_AUTHORIZED_VERIFIERS: 'reviewer,other' });
  await declined('owner', ['pr', 'verify-features', '--pr', '7', '--by', 'builder'], /independent/,
    { ...deployment, SVEGA_AUTHORIZED_VERIFIERS: 'reviewer,builder' });
  writeFiles(task.repo, { 'src/app.txt': 'dirty\n' });
  await declined('dirty checkout', verify, /Uncommitted/);
  git(task.repo, 'checkout', '-q', '--', 'src/app.txt');
  await declined('another head', [...verify, '--head', 'main'], /Check(ed)?.?out/i);

  const resolved = await task.report(verify);
  assert.deepEqual(
    [resolved.ownerId, resolved.verifierId, resolved.bug, resolved.headSha, resolved.trunkSha],
    ['builder', 'reviewer', false, git(task.repo, 'rev-parse', 'HEAD'), git(task.repo, 'rev-parse', 'main')],
  );

  for (const extra of [['--evidence', 'x'], ['--mode', 'shadow'], ['stray']]) {
    const rejected = await task.run([...verify, ...extra]);
    assert.notEqual(rejected.code, 0, extra.join(' '));
    assert.equal(rejected.stdout, '', extra.join(' '));
  }
});

test('G5a2 verify-features issues a receipt from the reviewed checkout', async (t) => {
  const task = await fixture(t);
  const result = await task.report(verify);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.code, 0);
  assert.equal(result.valid, true);
  assert.deepEqual([result.requiredFeatures, result.coveredFeatures, result.uncoveredPaths], [['app'], ['app'], []]);
  assert.deepEqual(task.spawns(), ['fixed']);
  assert.ok(result.receiptPath?.startsWith(join(task.cache, 'repos')), result.receiptPath);
  assert.ok(existsSync(result.receiptPath ?? ''));
  assert.equal(git(task.repo, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.deepEqual(task.ghCalls(), []);
});

test('G5a2 verify-features declines uncovered paths and a failing observation', async (t) => {
  const uncovered = await fixture(t, { files: { ...appFiles, 'README.md': 'changed\n' } });
  const missing = await uncovered.report(verify);
  assert.equal(missing.code, 1);
  assert.deepEqual(missing.reasons, ['No required feature covers: README.md']);
  assert.deepEqual(uncovered.spawns(), []);

  const wrong = await fixture(t, { files: { ...appFiles, 'src/app.txt': 'wrong\n' } });
  const failed = await wrong.report(verify);
  assert.equal(failed.code, 1);
  assert.match(failed.reasons.join('\n'), /Observed JSON does not match/);
  assert.equal(failed.receiptPath, undefined);
});

test('G5a2 verify-features spawns no driver from a pack that was never trusted', async (t) => {
  const task = await fixture(t, { review: false });
  const override = join(task.parent, 'override');
  writeFiles(override, { 'svega-pack.json': JSON.stringify({
    version: 1, id: 'override', name: 'override', scope: 'project',
    verify: { drivers: [{ id: 'cli', kind: 'cli', exercise: 'false', envTemplate: { SVEGA_EXPECTED_JSON: '{}' } }] },
  }) });
  await task.succeed(['pack', 'register', override]);
  await task.review();
  const result = await task.report(verify);
  assert.equal(result.code, 1);
  assert.match(result.reasons.join('\n'), /Driver cli is not trusted/);
  assert.deepEqual(task.spawns(), []);
});

test('G5a2 verify-features requires the before observation for a task-backed bug or an approved baseline', async (t) => {
  const approved = await fixture(t, { envTemplate: { SVEGA_BEFORE_JSON: '{"state":"broken"}' } });
  const reproduced = await approved.report(verify);
  assert.deepEqual(reproduced.reasons, []);
  assert.deepEqual(approved.spawns(), ['fixed', 'broken']);

  const task = await fixture(t);
  const commonDir = realpathSync(git(task.repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const storePath = defaultWorkStorePath(resolveRepoStateDir(commonDir, { SVEGA_CACHE_DIR: task.cache }));
  const at = new Date().toISOString();
  const item = createWork({
    title: 'Fix app', kind: 'bug', ownerId: 'builder',
    binding: { ownership: 'external', worktreeRoot: task.repo, branch: 'feature', baseRef: 'main', baseSha: git(task.repo, 'rev-parse', 'main') },
  }, 'task-1', at);
  writeFiles(dirname(storePath), {
    [basename(storePath)]: JSON.stringify({ version: 1, updatedAt: at, nextSeq: 2, items: [{ ...item, pr: 7 }] }),
  });
  const bug = await task.report(verify);
  assert.equal(bug.code, 1);
  assert.equal(bug.bug, true);
  assert.match(bug.reasons.join('\n'), /no approved before observation/);
  assert.deepEqual(task.spawns(), []);
});

test('G5b1 verify-features needs an explicit unattended deployment and binds it into the digest', async (t) => {
  const task = await fixture(t);
  const cases: readonly [Readonly<Record<string, string>>, RegExp][] = [
    [{ SVEGA_UNATTENDED_FEATURES: '' }, /SVEGA_UNATTENDED_FEATURES must not contain a blank/],
    [{ SVEGA_UNATTENDED_FEATURES: 'app,,other' }, /blank/],
    [{ SVEGA_UNATTENDED_FEATURES: 'app, app' }, /SVEGA_UNATTENDED_FEATURES must not contain a duplicate/],
    [{ SVEGA_AUDIT_PERCENT: '' }, /SVEGA_AUDIT_PERCENT/],
    [{ SVEGA_AUDIT_PERCENT: '101' }, /SVEGA_AUDIT_PERCENT/],
    [{ SVEGA_AUDIT_PERCENT: '1.5' }, /SVEGA_AUDIT_PERCENT/],
    [{ SVEGA_AUDIT_PERCENT: '-1' }, /SVEGA_AUDIT_PERCENT/],
  ];
  for (const [change, reason] of cases) {
    const result = await task.report(verify, { ...deployment, ...change });
    assert.equal(result.code, 1, JSON.stringify(change));
    assert.match(result.reasons.join('\n'), reason, JSON.stringify(change));
  }
  const { SVEGA_UNATTENDED_FEATURES: _features, ...noFeatures } = deployment;
  assert.match((await task.report(verify, noFeatures)).reasons.join(), /SVEGA_UNATTENDED_FEATURES is required/);
  assert.deepEqual(task.spawns(), []);

  const first = await task.report(verify, { ...deployment, SVEGA_UNATTENDED_FEATURES: 'app,other' });
  const reordered = await task.report(verify, { ...deployment, SVEGA_UNATTENDED_FEATURES: 'other, app' });
  const resampled = await task.report(verify, { ...deployment, SVEGA_UNATTENDED_FEATURES: 'app,other', SVEGA_AUDIT_PERCENT: '5' });
  assert.match(first.policyDigest ?? '', /^[0-9a-f]{64}$/);
  assert.equal(reordered.policyDigest, first.policyDigest);
  assert.notEqual(resampled.policyDigest, first.policyDigest);
  assert.equal(JSON.stringify(first).includes('verifier-key-marker'), false);
});

test('G5b1 the unattended digest covers the roster and the effective policy but no key', () => {
  const env = { SVEGA_UNATTENDED_FEATURES: 'app', SVEGA_AUDIT_PERCENT: '10' };
  const digest = (roster: readonly string[], policyHash: string) => unattendedDigest(unattendedDeployment(env, roster), policyHash);
  assert.equal(digest(['a', 'b'], 'p'), digest(['b', 'a'], 'p'));
  assert.notEqual(digest(['a'], 'p'), digest(['a', 'b'], 'p'));
  assert.notEqual(digest(['a'], 'p'), digest(['a'], 'q'));
});

test('G5b1 the decision needs every selected feature opted in and unheld, and fails on a corrupt hold store', async (t) => {
  const holdDir = automationHoldDir(mkdtempSync(join(tmpdir(), 'svega-verify-features-holds-')));
  t.after(() => rmSync(dirname(holdDir), { recursive: true, force: true }));
  const decide = (features: string, auditPercent = '0') => decideReviewedCandidate({
    deployment: unattendedDeployment({ SVEGA_UNATTENDED_FEATURES: features, SVEGA_AUDIT_PERCENT: auditPercent }, ['reviewer']),
    holdDir,
    risk: { tier: 'low', decision: 'auto-merge', reasons: [] },
    verification: {
      valid: true, reasons: [], candidateTreeSha: 'a'.repeat(40),
      requiredFeatures: ['app', 'search'], coveredFeatures: ['app', 'search'], uncoveredPaths: [],
    },
  });

  assert.deepEqual(await decide('app,search'), { eligible: true, reasons: [] });
  assert.deepEqual(await decide('app'), { eligible: false, reasons: ['feature-not-allowed'] });
  assert.deepEqual(await decide('app,search', '100'), { eligible: false, reasons: ['sampled-for-review'] });
  for (const reason of ['ci', 'feature'] as const) {
    await recordAutomationHold(holdDir, { featureId: 'search', revision: 'b'.repeat(40), reason, policyDigest: 'c'.repeat(64) });
  }
  assert.deepEqual(await decide('app,search'), { eligible: false, reasons: ['feature-held'] });
  writeFiles(holdDir, { 'holds/junk.json': '{}' });
  await assert.rejects(decide('app,search'), /Corrupt automation hold store/);
});

test('G5b2 patch risk keeps both sides of a rename and matches the task landing verdict', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-verify-features-risk-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'Test User');
  git(root, 'config', 'user.email', 'test@example.com');
  writeFiles(root, { 'secrets/key.txt': 'one\ntwo\nthree\n' });
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'init');
  const baseSha = git(root, 'rev-parse', 'HEAD');
  mkdirSync(join(root, 'src'));
  git(root, 'mv', 'secrets/key.txt', 'src/key.txt');
  writeFiles(root, { 'src/key.test.js': "test('key', () => {});\n" });
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'move');
  const risk = (protectedPaths: Parameters<typeof assessPatchRisk>[0]['protectedPaths']) => assessPatchRisk({
    worktreeRoot: root, baseSha, headSha: git(root, 'rev-parse', 'HEAD'), gateLoosening: [], protectedPaths,
  });

  assert.equal((await risk([])).decision, 'auto-merge');
  assert.deepEqual(await risk([{
    id: 'secrets', pattern: 'secrets/**', reason: 'Secrets need review.', suggestedCommand: 'ask', enforce: 'default',
    origin: { packId: 'fixture', scope: 'project' },
  }]), { tier: 'high', decision: 'human-review', reasons: ['protected paths changed: secrets/key.txt'] });
});

test('G8a check-features accepts a verified candidate without running a driver or writing anywhere', async (t) => {
  const task = await fixture(t);
  const remote = join(task.parent, 'remote.git');
  git(task.parent, 'init', '-q', '--bare', remote);
  git(task.repo, 'remote', 'add', 'origin', remote);
  git(task.repo, 'push', '-q', 'origin', 'main', 'feature');
  await task.succeed(verify);
  const refs = () => [git(task.repo, 'for-each-ref'), git(remote, 'for-each-ref')];
  const before = [refs(), fileContents(join(task.home, '.config'))];

  const result = await task.report(enforce);
  assert.deepEqual(result.reasons, []);
  assert.deepEqual([result.code, result.eligible, result.mode], [0, true, 'enforce']);
  assert.deepEqual([result.requiredFeatures, result.coveredFeatures], [['app'], ['app']]);
  assert.deepEqual(task.spawns(), ['fixed']);
  assert.deepEqual(task.ghCalls(), []);
  assert.deepEqual([refs(), fileContents(join(task.home, '.config'))], before);
  assert.equal(git(task.repo, 'status', '--porcelain', '--untracked-files=all'), '');
});

test('G8a check-features denies a missing receipt, verifier, coverage or a held feature', async (t) => {
  const task = await fixture(t);
  await denied(task, 'never verified', /Stored evidence is missing/);
  await task.succeed(verify);
  const { SVEGA_AUTHORIZED_VERIFIERS: _roster, ...noRoster } = deployment;
  await denied(task, 'no roster', /SVEGA_AUTHORIZED_VERIFIERS is required/, noRoster);
  await denied(task, 'verifier removed', /reviewer is not an authorized verifier/, { ...deployment, SVEGA_AUTHORIZED_VERIFIERS: 'other' });
  await denied(task, 'sampling changed', /evidence-unverified/, { ...deployment, SVEGA_AUDIT_PERCENT: '1' });
  await denied(task, 'not opted in', /feature-not-allowed/, { ...deployment, SVEGA_UNATTENDED_FEATURES: 'other' });
  await recordAutomationHold(holdDirectory(task), {
    featureId: 'app', revision: git(task.repo, 'rev-parse', 'HEAD'), reason: 'ci', policyDigest: 'c'.repeat(64),
  });
  await denied(task, 'held', /^feature-held$/);
  await recordAutomationHold(holdDirectory(task), {
    featureId: '@release', revision: git(task.repo, 'rev-parse', 'HEAD'), reason: 'release', policyDigest: 'c'.repeat(64),
  });
  await denied(task, 'release held', /release-held/);

  const uncovered = await fixture(t, { files: { ...appFiles, 'README.md': 'changed\n' } });
  await uncovered.report(verify);
  await denied(uncovered, 'uncovered', /No required feature covers: README\.md[\s\S]*path-uncovered/);
});

test('G8a check-features denies after the trunk moves or the policy changes', async (t) => {
  const moved = await fixture(t);
  await moved.succeed(verify);
  git(moved.repo, 'checkout', '-q', 'main');
  writeFiles(moved.repo, { 'docs/note.md': 'trunk moved\n' });
  git(moved.repo, 'add', '.');
  git(moved.repo, 'commit', '-q', '-m', 'trunk moves');
  git(moved.repo, 'checkout', '-q', 'feature');
  await denied(moved, 'moved trunk', /evidence-unverified/);

  const altered = await fixture(t);
  await altered.succeed(verify);
  const extra = join(altered.parent, 'extra');
  writeFiles(extra, { 'svega-pack.json': JSON.stringify({
    version: 1, id: 'extra', name: 'extra', scope: 'project',
    guard: { protectedPaths: [{ id: 'docs', pattern: 'docs/**', reason: 'review', suggestedCommand: 'ask' }] },
  }) });
  await altered.succeed(['pack', 'register', extra]);
  await denied(altered, 'altered policy', /Policy changed since verification/);
});

test('G8a check-features rejects invalid arguments without a report', async (t) => {
  const task = await fixture(t);
  const invalid = [
    ['pr', 'check-features', '--pr', '7'],
    ['pr', 'check-features', '--pr', '7', '--mode', 'full'],
    ['pr', 'check-features', '--mode', 'enforce'],
    ['pr', 'check-features', '--pr', 'seven', '--mode', 'enforce'],
    ['pr', 'check-features', '--pr', '7', '--mode', 'enforce', '--trunk', ''],
    [...enforce, '--by', 'reviewer'],
    [...enforce, 'stray'],
  ];
  for (const args of invalid) {
    const result = await task.run([...args, '--json']);
    assert.notEqual(result.code, 0, args.join(' '));
    assert.equal(result.stdout, '', args.join(' '));
  }
});

test('G8b check-features shadow reports the same decision and exits zero', async (t) => {
  const task = await fixture(t);
  const shadow = ['pr', 'check-features', '--pr', '7', '--mode', 'shadow'] as const;
  const observe = async (name: string, eligible: boolean, reason: RegExp, env?: Readonly<Record<string, string>>) => {
    const result = await task.report(shadow, env);
    assert.deepEqual([result.code, result.mode, result.eligible], [0, 'shadow', eligible], name);
    assert.match(result.reasons.join('\n'), reason, name);
  };

  await observe('never verified', false, /Stored evidence is missing: receipt\.json/);
  await observe('no deployment', false, /SVEGA_VERIFIER_SIGNING_KEY is required/, {});
  await task.succeed(verify);
  await observe('eligible', true, /^$/);
  await observe('sampled', false, /evidence-unverified/, { ...deployment, SVEGA_AUDIT_PERCENT: '100' });
  writeFiles(holdDirectory(task), { 'holds/junk.json': '{}' });
  await observe('corrupt holds', false, /Corrupt automation hold store/);
  assert.equal((await task.run(enforce)).code, 1);

  const text = await task.run(shadow);
  assert.equal(text.code, 0);
  assert.match(text.stdout, /^PR 7 is not eligible:\nCorrupt automation hold store/);
  assert.deepEqual(task.spawns(), ['fixed']);
  assert.deepEqual(task.ghCalls(), []);
});

test('G8b check-features names the risk that blocks an otherwise verified candidate', async (t) => {
  const task = await fixture(t, { files: { 'src/app.txt': 'fixed\n' } });
  await task.succeed(verify);
  const result = await task.report(['pr', 'check-features', '--pr', '7', '--mode', 'shadow']);
  assert.deepEqual([result.code, result.eligible, result.reasons], [0, false, ['risk-not-low', 'risk-not-auto-merge']]);
  assert.deepEqual(result.risk?.reasons, ['non-doc change without test changes']);
});

test('G8b verify-features follows a task verdict recorded before the task had a PR number', async (t) => {
  const task = await fixture(t, { review: false });
  await task.succeed(['pr', 'record-review', '--pr', 'work:task-1', '--owner', 'builder', '--verifier', 'reviewer',
    '--decision', 'pass', '--summary', 'reviewed', '--evidence', 'observed']);
  assert.match((await task.report(verify)).reasons.join(), /No independent verdict was recorded for PR 7/);

  const at = new Date().toISOString();
  const headSha = git(task.repo, 'rev-parse', 'HEAD');
  const baseSha = git(task.repo, 'rev-parse', 'main');
  const created = createWork({
    title: 'Change app', kind: 'change', ownerId: 'builder',
    binding: { ownership: 'external', worktreeRoot: task.repo, branch: 'feature', baseRef: 'main', baseSha },
  }, 'task-1', at);
  const gated = applyGate({ ...created, stage: 'in-progress' } as WorkItem, {
    passed: true,
    proof: { headSha, baseSha, treeSha: git(task.repo, 'rev-parse', 'HEAD^{tree}'), policyHash: 'd'.repeat(64), summary: 'ok', ranAt: at, checks: [{ tool: 'fixture', status: 'pass' }] },
  }, at);
  const reviewed = applyVerdict(gated, {
    decision: 'pass', prRef: 'work:task-1', verifierId: 'reviewer', headSha, patchId: 'e'.repeat(40), recordedAt: at,
  }, at);
  const commonDir = realpathSync(git(task.repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const storePath = defaultWorkStorePath(resolveRepoStateDir(commonDir, { SVEGA_CACHE_DIR: task.cache }));
  writeFiles(dirname(storePath), {
    [basename(storePath)]: JSON.stringify({ version: 1, updatedAt: at, nextSeq: 2, items: [{ ...reviewed, pr: 7 }] }),
  });

  const result = await task.report(verify);
  assert.deepEqual(result.reasons, []);
  assert.deepEqual([result.valid, result.prRef, result.bug], [true, 'work:task-1', false]);
});

async function trackTaskReviews(task: Task, ids: readonly string[]) {
  writeFiles(task.repo, { 'src/additional.test.js': "import test from 'node:test';\ntest('also starts', () => {});\n" });
  git(task.repo, 'add', '.');
  git(task.repo, 'commit', '-q', '-m', 'add another test');
  const headSha = git(task.repo, 'rev-parse', 'HEAD');
  const baseSha = git(task.repo, 'rev-parse', 'main');
  const env = { ...deployment, SVEGA_PR_HEAD_SHA: headSha };
  const record = async (prRef: string, decision: 'pass' | 'fail') => {
    const result = await task.run(['pr', 'record-review', '--pr', prRef, '--owner', 'builder', '--verifier', 'reviewer',
      '--decision', decision, '--summary', 'reviewed', '--evidence', 'observed', '--json'], env);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout) as VerdictRecord;
  };
  const items: WorkItem[] = [];
  for (const id of ids) {
    const { patchId, policyHash = '', recordedAt: at } = await record(`work:${id}`, 'pass');
    const created = createWork({
      title: 'Change app', kind: 'change', ownerId: 'builder',
      binding: { ownership: 'external', worktreeRoot: task.repo, branch: 'feature', baseRef: 'main', baseSha },
    }, id, at);
    const gated = applyGate({ ...created, stage: 'in-progress' } as WorkItem, {
      passed: true,
      proof: { headSha, baseSha, treeSha: git(task.repo, 'rev-parse', 'HEAD^{tree}'), policyHash, summary: 'ok', ranAt: at, checks: [{ tool: 'fixture', status: 'pass' }] },
    }, at);
    items.push({ ...applyVerdict(gated, {
      decision: 'pass', prRef: `work:${id}`, verifierId: 'reviewer', headSha, patchId, recordedAt: at,
    }, at), pr: 7 });
  }
  const commonDir = realpathSync(git(task.repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const storePath = defaultWorkStorePath(resolveRepoStateDir(commonDir, { SVEGA_CACHE_DIR: task.cache }));
  writeFiles(dirname(storePath), {
    [basename(storePath)]: JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), nextSeq: ids.length + 1, items }),
  });
  return { env, record, storePath };
}

test('G8b a review of an earlier head does not mask the current task review, and a current refusal prevails', async (t) => {
  for (const alias of ['7', '#7']) {
    const task = await fixture(t);
    const { env, record } = await trackTaskReviews(task, ['task-1']);

    const issued = await task.report(verify, env);
    assert.deepEqual([issued.code, issued.valid, issued.prRef, issued.reasons], [0, true, 'work:task-1', []]);
    const checked = await task.report(enforce, env);
    assert.deepEqual([checked.code, checked.eligible, checked.prRef], [0, true, 'work:task-1']);

    await record(alias, 'fail');
    const spawned = task.spawns().length;
    for (const args of [verify, enforce]) {
      const refused = await task.report(args, env);
      assert.equal(refused.code, 1, alias);
      assert.match(refused.reasons.join(), /The review is not current/, alias);
    }
    assert.equal(task.spawns().length, spawned, alias);
    assert.deepEqual(task.ghCalls(), []);
  }
});

test('G8b two approvals of the current head under 7 and #7 refuse as ambiguous, and a refusal among them prevails', async (t) => {
  for (const [first, second, decision, reason] of [
    ['7', '#7', 'pass', /No independent verdict was recorded for PR 7/],
    ['#7', '7', 'pass', /No independent verdict was recorded for PR 7/],
    ['7', '#7', 'fail', /The review is not current/],
    ['#7', '7', 'fail', /The review is not current/],
  ] as const) {
    const label = `${first} pass, ${second} ${decision}`;
    const task = await fixture(t, { review: false });
    const { env, record, storePath } = await trackTaskReviews(task, ['task-1']);
    await record(first, 'pass');

    const issued = await task.report(verify, env);
    assert.deepEqual([issued.code, issued.valid, issued.prRef], [0, true, first], label);
    const checked = await task.report(enforce, env);
    assert.deepEqual([checked.code, checked.eligible, checked.prRef], [0, true, first], label);

    const ledger = join(dirname(storePath), 'verdicts.json');
    const load = () => JSON.parse(readFileSync(ledger, 'utf8')) as VerdictRecord[];
    const earlier = load();
    writeFileSync(ledger, JSON.stringify(earlier.filter(({ prRef }) => prRef !== first)));
    const added = await record(second, decision);
    writeFileSync(ledger, JSON.stringify([...earlier, added]));
    assert.deepEqual(
      load().filter(({ prRef, headSha }) => prRef !== 'work:task-1' && headSha === env.SVEGA_PR_HEAD_SHA)
        .map(({ prRef, signature }) => [prRef, typeof signature]).sort(),
      [['#7', 'string'], ['7', 'string']],
      label,
    );
    const spawned = task.spawns().length;
    for (const args of [verify, enforce]) {
      const refused = await task.report(args, env);
      assert.equal(refused.code, 1, label);
      assert.match(refused.reasons.join(), reason, label);
    }
    assert.equal(task.spawns().length, spawned, label);
    assert.deepEqual(task.ghCalls(), [], label);
  }
});

test('G8b verify-features chooses none of two task reviews of the current head', async (t) => {
  const task = await fixture(t);
  const { env } = await trackTaskReviews(task, ['task-1', 'task-2']);

  const result = await task.report(verify, env);
  assert.equal(result.code, 1);
  assert.match(result.reasons.join(), /No independent verdict was recorded for PR 7/);
  assert.deepEqual(task.spawns(), []);
});

test('G8b a task review that does not match its ledger head never issues a receipt', async (t) => {
  const task = await fixture(t, { review: false });
  const { env } = await trackTaskReviews(task, ['task-1']);
  const commonDir = realpathSync(git(task.repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const storePath = defaultWorkStorePath(resolveRepoStateDir(commonDir, { SVEGA_CACHE_DIR: task.cache }));
  const store = readFileSync(storePath, 'utf8');
  const { headSha } = (JSON.parse(store) as { items: [{ verdict: { headSha: string } }] }).items[0].verdict;
  writeFileSync(storePath, store.replace(`"headSha":"${headSha}","patchId"`, `"headSha":"${git(task.repo, 'rev-parse', 'HEAD~1')}","patchId"`));
  assert.notEqual(readFileSync(storePath, 'utf8'), store);

  const result = await task.report(verify, env);
  assert.equal(result.code, 1);
  assert.match(result.reasons.join(), /No independent verdict was recorded for PR 7/);
  assert.deepEqual(task.spawns(), []);
});

test('G8b a task review counts only when its ledger and task heads both match the checked head', async (t) => {
  const task = await fixture(t);
  const { env, record, storePath } = await trackTaskReviews(task, ['task-1', 'task-2']);
  const store = JSON.parse(readFileSync(storePath, 'utf8')) as { items: { verdict: { headSha: string } }[] };
  const second = store.items[1];
  assert.ok(second);
  second.verdict.headSha = git(task.repo, 'rev-parse', 'HEAD~1');
  writeFileSync(storePath, JSON.stringify(store));
  await record('work:task-2', 'fail');

  const issued = await task.report(verify, env);
  assert.deepEqual([issued.code, issued.prRef, issued.reasons], [0, 'work:task-1', []]);
  const checked = await task.report(enforce, env);
  assert.deepEqual([checked.code, checked.eligible, checked.prRef], [0, true, 'work:task-1']);

  await record('work:task-1', 'fail');
  for (const args of [verify, enforce]) {
    const refused = await task.report(args, env);
    assert.equal(refused.code, 1);
    assert.match(refused.reasons.join(), /Independent verification failed/);
  }
});

test('G8b the stale diagnostic never comes from a task review that does not match its ledger head', async (t) => {
  const task = await fixture(t, { review: false });
  const { env, storePath } = await trackTaskReviews(task, ['task-1']);
  const ledger = join(dirname(storePath), 'verdicts.json');
  const parent = git(task.repo, 'rev-parse', 'HEAD~1');
  const records = JSON.parse(readFileSync(ledger, 'utf8')) as VerdictRecord[];
  writeFileSync(ledger, JSON.stringify(records.map((record) => ({ ...record, headSha: parent }))));

  const result = await task.report(verify, env);
  assert.equal(result.code, 1);
  assert.match(result.reasons.join(), /No independent verdict was recorded for PR 7/);
  assert.deepEqual(task.spawns(), []);
});

test('G8b a numeric review of trunk with an empty delta still refuses whenever it was recorded', async (t) => {
  const task = await fixture(t, { review: false });
  git(task.repo, 'checkout', '-q', 'main');
  await task.review();
  git(task.repo, 'checkout', '-q', 'feature');
  const { env } = await trackTaskReviews(task, ['task-1']);
  const commonDir = realpathSync(git(task.repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  const ledger = join(resolveRepoStateDir(commonDir, { SVEGA_CACHE_DIR: task.cache }), 'verdicts.json');
  const records = JSON.parse(readFileSync(ledger, 'utf8')) as VerdictRecord[];
  assert.equal(records.find(({ prRef }) => prRef === '7')?.patchId, 'empty');
  const taskTime = records.find(({ prRef }) => prRef === 'work:task-1')?.recordedAt ?? '';
  const refused = async (label: string) => {
    for (const args of [verify, enforce]) {
      const result = await task.report(args, env);
      assert.equal(result.code, 1, label);
      assert.match(result.reasons.join(), /does not match the reviewed head/, label);
    }
    assert.deepEqual(task.spawns(), [], label);
  };

  await refused('earlier time');
  for (const [label, recordedAt] of [['equal time', taskTime], ['unreadable time', 'unknown']] as const) {
    writeFileSync(ledger, JSON.stringify(records.map((record) => record.prRef === '7' ? { ...record, recordedAt } : record)));
    await refused(label);
  }
  writeFileSync(ledger, JSON.stringify(records));

  git(task.repo, 'checkout', '-q', 'main');
  await task.review();
  git(task.repo, 'checkout', '-q', 'feature');
  await refused('newer review of trunk');
});

test('G8b a numeric review of another nonempty revision recorded after the task review does not mask it', async (t) => {
  const task = await fixture(t);
  const { env } = await trackTaskReviews(task, ['task-1']);
  git(task.repo, 'checkout', '-q', 'HEAD~1');
  await task.review();
  git(task.repo, 'checkout', '-q', 'feature');

  const issued = await task.report(verify, env);
  assert.deepEqual([issued.code, issued.prRef, issued.reasons], [0, 'work:task-1', []]);
  const checked = await task.report(enforce, env);
  assert.deepEqual([checked.code, checked.eligible, checked.prRef], [0, true, 'work:task-1']);
});

test('G8b a numeric review from before a rebase does not mask the task review of the rebased head', async (t) => {
  const task = await fixture(t);
  git(task.repo, 'checkout', '-q', 'main');
  writeFiles(task.repo, { 'README.md': 'trunk advanced\n' });
  git(task.repo, 'commit', '-q', '-am', 'advance trunk');
  git(task.repo, 'checkout', '-q', 'feature');
  git(task.repo, 'rebase', '-q', 'main');
  const { env } = await trackTaskReviews(task, ['task-1']);

  const issued = await task.report(verify, env);
  assert.deepEqual([issued.code, issued.prRef, issued.reasons], [0, 'work:task-1', []]);
  const checked = await task.report(enforce, env);
  assert.deepEqual([checked.code, checked.eligible, checked.prRef], [0, true, 'work:task-1']);
});

test('G8c check-features exits nonzero for a bad explicit revision even in shadow mode', async (t) => {
  const task = await fixture(t);
  const shadow = ['pr', 'check-features', '--pr', '7', '--mode', 'shadow'] as const;
  const rejected = async (extra: readonly string[], reason: RegExp) => {
    const result = await task.run([...shadow, ...extra, '--json']);
    assert.notEqual(result.code, 0, extra.join(' '));
    assert.equal(result.stdout, '', extra.join(' '));
    assert.match(result.stderr, reason, extra.join(' '));
  };

  await rejected(['--base', 'missing-base-ref'], /missing-base-ref/);
  await rejected(['--head', 'missing-head-ref'], /missing-head-ref/);
  await rejected(['--trunk', 'missing-trunk-ref'], /missing-trunk-ref/);
  await rejected(['--base', 'HEAD'], /--base must match the merge base/);

  const accepted = await task.report([...shadow, '--base', 'main', '--head', 'HEAD', '--trunk', 'main']);
  assert.deepEqual([accepted.code, accepted.eligible], [0, false]);
  assert.match(accepted.reasons.join('\n'), /Stored evidence is missing/);
  assert.deepEqual(task.spawns(), []);
  assert.deepEqual(task.ghCalls(), []);
});

test('G5c the trusted PR event must name this PR and the reviewed head before evidence is issued or accepted', async (t) => {
  const task = await fixture(t);
  const shadow = ['pr', 'check-features', '--pr', '7', '--mode', 'shadow'] as const;
  const { SVEGA_PR_HEAD_SHA: head } = task.prEvent;
  const refused: readonly [string, Environment, RegExp][] = [
    ['missing number', { SVEGA_PR_NUMBER: undefined }, /SVEGA_PR_NUMBER/],
    ['wrong PR', { SVEGA_PR_NUMBER: '8' }, /SVEGA_PR_NUMBER/],
    ['padded number', { SVEGA_PR_NUMBER: '07' }, /SVEGA_PR_NUMBER/],
    ['missing head', { SVEGA_PR_HEAD_SHA: undefined }, /SVEGA_PR_HEAD_SHA is required/],
    ['short head', { SVEGA_PR_HEAD_SHA: head.slice(0, 12) }, /SVEGA_PR_HEAD_SHA must be a full/],
    ['symbolic head', { SVEGA_PR_HEAD_SHA: 'HEAD' }, /SVEGA_PR_HEAD_SHA must be a full/],
    ['zero head', { SVEGA_PR_HEAD_SHA: '0'.repeat(40) }, /SVEGA_PR_HEAD_SHA must be a full/],
    ['stale head', { SVEGA_PR_HEAD_SHA: git(task.repo, 'rev-parse', 'main') }, /SVEGA_PR_HEAD_SHA does not match the checked out commit/],
  ];
  const refuseAll = async () => {
    for (const [name, change, reason] of refused) {
      const env = { ...deployment, ...change };
      for (const [args, field, code] of [[verify, 'valid', 1], [enforce, 'eligible', 1], [shadow, 'eligible', 0]] as const) {
        const spawned = task.spawns().length;
        const result = await task.report(args, env);
        assert.deepEqual([result.code, result[field]], [code, false], `${name}: ${args.join(' ')}`);
        assert.match(result.reasons.join('\n'), reason, `${name}: ${args.join(' ')}`);
        assert.equal(task.spawns().length, spawned, name);
      }
    }
  };

  await refuseAll();
  await task.succeed(verify);
  await refuseAll();
  assert.equal((await task.report(enforce)).eligible, true);
  assert.deepEqual(task.ghCalls(), []);
});

test('G5c a verdict carried to an unreviewed commit is not accepted for unattended handling', async (t) => {
  const task = await fixture(t);
  git(task.repo, 'commit', '-q', '--amend', '-m', 'reworded');
  const env = { ...deployment, SVEGA_PR_HEAD_SHA: git(task.repo, 'rev-parse', 'HEAD') };
  const result = await task.report(verify, env);
  assert.equal(result.code, 1);
  assert.match(result.reasons.join('\n'), /SVEGA_PR_HEAD_SHA does not match the reviewed head/);
  assert.deepEqual(task.spawns(), []);
});

test('G5d each feature command resolves the repository policy exactly once', async (t) => {
  const task = await fixture(t);
  const resolutions = async (args: readonly string[]) => {
    const trace = join(task.parent, `${args[1]}.trace`);
    const result = await task.run(args, { ...deployment, GIT_TRACE: trace });
    assert.equal(result.code, 0, result.stdout + result.stderr);
    return readFileSync(trace, 'utf8').split('\n').filter((line) => line.includes('config --get remote.origin.url')).length;
  };

  assert.equal(await resolutions(verify), 1);
  assert.equal(await resolutions(enforce), 1);
});
