import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test, { after, before, type TestContext } from 'node:test';
import type { ChangedScope, GateFinding, RawCheckOutput } from '../types.js';
import { appendGateLog, readGateLog } from './audit-log.js';
import { ensureDir, readJsonIfExists, resolveCachePaths, resolveCacheRoot, writeJsonAtomic } from './cache.js';
import { computeChangedScope, execGit, gitWorktreeRoot, parseUnifiedDiff } from './git.js';
import { tryExecFixtureGitSync as tryExecGitSyncInProcess } from './git-operations.test.fixture.js';
import { acquireLock, listStaleLocks, releaseLock } from './lock.js';
import { appendOutcomeTrail, readOutcomeTrail, type TrailEntry } from './outcome-trail.js';
import { applyRatchet, buildBaselineSnapshot, buildGateReport, findingFingerprint, loadBaseline, saveBaseline } from './ratchet.js';
import { formatGateReportJson, formatGateReportText } from './report.js';
import { runSuppressionAudit } from './suppression-audit.js';

const lintFinding: GateFinding = {
  tool: 'eslint', severity: 'error', ruleId: 'example', file: 'src/sample.ts', line: 2, message: 'Fix the issue',
};

const exampleScope: ChangedScope = {
  baseRef: 'HEAD',
  baseSha: '123abc',
  changedFiles: [lintFinding.file, 'src/deleted.ts'],
  changedLines: new Map([[lintFinding.file, [{ start: 2, end: 3 }]]]),
};

const lintCheck: RawCheckOutput = {
  tool: 'eslint', mode: 'diff-lines', durationMs: 5, findings: [], command: 'eslint',
};

async function temporaryDirectory(context: TestContext): Promise<string> {
  const cacheRoot = resolveCacheRoot();
  await mkdir(cacheRoot, { recursive: true });
  const directory = await mkdtemp(join(cacheRoot, 'foundation-test-'));
  context.after(() => rm(directory, { force: true, recursive: true }));
  return directory;
}

const savedGitEnv: Record<string, string | undefined> = {};
before(() => {
  for (const key of ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_ATTR_NOSYSTEM']) {
    savedGitEnv[key] = process.env[key];
  }
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_ATTR_NOSYSTEM = '1';
});
after(() => {
  for (const [key, value] of Object.entries(savedGitEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function fixtureGit(cwd: string, ...args: string[]): string {
  const full = [
    '-c', 'user.name=Test',
    '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=/dev/null',
    ...args,
  ];
  const fast = tryExecGitSyncInProcess(cwd, full);
  if (fast === undefined) {
    throw new Error(`Unexpected external git call in pure foundation test: git ${args.join(' ')}`);
  }
  return fast.trimEnd();
}

function findDeadPid(): number {
  for (let candidate = 999_999; candidate > 10_000; candidate -= 73) {
    try {
      process.kill(candidate, 0);
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'ESRCH') {
        return candidate;
      }
    }
  }
  throw new Error('Could not find an unused PID');
}

test('round-trips outcome trail run IDs and files and rejects invalid metadata', async (t) => {
  const directory = await temporaryDirectory(t);
  const base = { timestamp: '2026-06-01T00:00:00.000Z', jobId: 'check-config', status: 'failed' } satisfies TrailEntry;
  const entry: TrailEntry = { ...base, runId: 'mission-123', files: ['app.config.ts', 'db/migrations/001.sql'] };
  await appendOutcomeTrail(directory, entry);
  await appendOutcomeTrail(directory, base);
  assert.deepEqual(await readOutcomeTrail(directory), [entry, base]);
  for (const invalid of [{ ...entry, runId: '' }, { ...entry, files: [''] }]) {
    await assert.rejects(appendOutcomeTrail(directory, invalid), /invalid outcome trail entry/i);
  }
  for (const files of [[42], 'app.config.ts']) {
    await writeFile(join(directory, 'trail.jsonl'), JSON.stringify({ ...entry, files }));
    await assert.rejects(readOutcomeTrail(directory), /invalid outcome trail entry on line 1/i);
  }
});

async function fixtureRepo(context: TestContext): Promise<string> {
  const directory = await temporaryDirectory(context);
  fixtureGit(directory, 'init', '--quiet');
  return directory;
}

test('preserves b-prefixed paths in no-prefix diffs', () => {
  const diff = [
    'diff --git b/sample.ts b/sample.ts',
    '--- b/sample.ts',
    '+++ b/sample.ts',
    '@@ -1 +1 @@',
    '-before',
    '+after',
  ].join('\n');

  assert.deepEqual(parseUnifiedDiff(diff), new Map([['b/sample.ts', [{ start: 1, end: 1 }]]]));
});

test('counts additions without including hunk context or deletions', () => {
  const diff = [
    'diff --git a/sample.ts b/sample.ts',
    '--- a/sample.ts',
    '+++ b/sample.ts',
    '@@ -1,4 +1,5 @@',
    ' context',
    '-removed',
    '+first',
    ' context',
    '+second',
    '+++ content that resembles a path header',
    '-also removed',
    'diff --git a/deleted.ts b/deleted.ts',
    '--- a/deleted.ts',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-old line',
  ].join('\n');

  assert.deepEqual(parseUnifiedDiff(diff), new Map([['sample.ts', [
    { start: 2, end: 2 },
    { start: 4, end: 5 },
  ]]]));
});

test('decodes a quoted destination path in a rename patch', () => {
  const diff = [
    'diff --git a/old.ts "b/r\\303\\251sum\\303\\251\\tfile.ts"',
    'similarity index 75%',
    'rename from old.ts',
    'rename to "r\\303\\251sum\\303\\251\\tfile.ts"',
    '--- a/old.ts',
    '+++ "b/r\\303\\251sum\\303\\251\\tfile.ts"',
    '@@ -2 +2 @@',
    '-before',
    '+after',
  ].join('\n');

  assert.deepEqual(parseUnifiedDiff(diff), new Map([['résumé\tfile.ts', [{ start: 2, end: 2 }]]]));
});

test('derives scope from the selected commit even when Git disables prefixes', async (context) => {
  const repo = await fixtureRepo(context);
  const subdirectory = join(repo, 'b');
  await mkdir(subdirectory);
  await writeFile(join(subdirectory, 'sample file.ts'), 'one\ntwo\nthree\n');
  fixtureGit(repo, 'add', '.');
  fixtureGit(repo, 'commit', '--quiet', '-m', 'Initial');
  fixtureGit(repo, 'branch', 'base');
  const baseSha = await execGit(repo, ['rev-parse', 'HEAD']);
  await writeFile(join(subdirectory, 'sample file.ts'), 'changed\ntwo\nthree\n');
  fixtureGit(repo, 'commit', '--quiet', '-am', 'First change');
  await writeFile(join(subdirectory, 'sample file.ts'), 'changed\ntwo\nfinal\n');
  fixtureGit(repo, 'config', 'diff.noprefix', 'true');
  fixtureGit(repo, 'config', 'diff.context', '10');

  assert.equal(await gitWorktreeRoot(subdirectory), await realpath(repo));
  assert.deepEqual(await computeChangedScope(repo, 'base'), {
    baseRef: 'base',
    baseSha: baseSha.trimEnd(),
    changedFiles: ['b/sample file.ts'],
    changedLines: new Map([['b/sample file.ts', [{ start: 1, end: 1 }, { start: 3, end: 3 }]]]),
  });
});

test('includes every line when a staged deletion is recreated untracked', async (context) => {
  const repo = await fixtureRepo(context);
  await writeFile(join(repo, 'recreated.ts'), 'old first line\nold second line\n');
  await writeFile(join(repo, 'deleted.ts'), 'removed entirely\n');
  fixtureGit(repo, 'add', '.');
  fixtureGit(repo, 'commit', '--quiet', '-m', 'Initial');
  fixtureGit(repo, 'rm', '--quiet', 'recreated.ts', 'deleted.ts');
  await writeFile(join(repo, 'recreated.ts'), 'new first line\nnew second line\n');
  await writeFile(join(repo, 'new.ts'), 'unterminated');
  await writeFile(join(repo, 'empty.ts'), '');
  await writeFile(join(repo, 'binary.dat'), Buffer.from([0, 10, 42]));
  await mkdir(join(repo, '.git', 'info'), { recursive: true });
  await writeFile(join(repo, '.git', 'info', 'exclude'), 'ignored.ts\n');
  await writeFile(join(repo, 'ignored.ts'), 'ignored\n');

  const scope = await computeChangedScope(repo);
  assert.equal(scope.baseRef, 'HEAD');
  assert.deepEqual(scope.changedFiles, ['binary.dat', 'deleted.ts', 'empty.ts', 'new.ts', 'recreated.ts']);
  assert.deepEqual(scope.changedLines, new Map([
    ['new.ts', [{ start: 1, end: 1 }]],
    ['recreated.ts', [{ start: 1, end: 2 }]],
  ]));
});

test('leaves the Git index unchanged when file metadata becomes stale', async (context) => {
  const repo = await fixtureRepo(context);
  const source = join(repo, 'sample.ts');
  const index = join(repo, '.git', 'index');
  await writeFile(source, 'one\n');
  fixtureGit(repo, 'config', 'diff.autoRefreshIndex', 'true');
  fixtureGit(repo, 'add', '.');
  fixtureGit(repo, 'commit', '--quiet', '-m', 'Initial');
  const before = await readFile(index);
  await utimes(source, 1, 1);

  assert.deepEqual((await computeChangedScope(repo)).changedFiles, []);
  assert.deepEqual(await readFile(index), before);
});

test('resolves cache overrides and isolates each worktree', async (context) => {
  const directory = await temporaryDirectory(context);
  const custom = join(directory, 'custom');
  const env = { SVEGA_CACHE_DIR: custom, XDG_CACHE_HOME: directory };

  assert.equal(resolveCacheRoot(env), custom);
  assert.equal(resolveCacheRoot({ SVEGA_CACHE_DIR: '', XDG_CACHE_HOME: directory }), join(directory, 'svega'));
  assert.equal(resolveCacheRoot({}), join(homedir(), '.cache', 'svega'));
  const paths = resolveCachePaths('node-ts', 'worktree', env);
  const worktreeDir = join(custom, 'worktrees', 'node-ts', 'worktree');
  assert.deepEqual(paths, {
    rootDir: custom,
    worktreeDir,
    baselineDir: join(worktreeDir, 'baselines'),
    lockDir: join(worktreeDir, 'locks'),
    evidenceDir: join(worktreeDir, 'evidence'),
    packsDir: join(custom, 'packs'),
  });
  assert.notEqual(resolveCachePaths('flutter', 'worktree', env).worktreeDir, worktreeDir);
  assert.notEqual(resolveCachePaths('node-ts', 'other', env).worktreeDir, worktreeDir);
  assert.throws(() => resolveCachePaths('node-ts', '../outside', env), /worktree ID/i);
});

test('writes JSON atomically and preserves the last valid value on failure', async (context) => {
  const directory = join(await temporaryDirectory(context), 'nested', 'cache');
  const file = join(directory, 'value.json');

  assert.equal(await readJsonIfExists(file), undefined);
  await ensureDir(directory);
  await ensureDir(directory);
  await writeJsonAtomic(file, { value: 1 });
  await Promise.all([writeJsonAtomic(file, { value: 2 }), writeJsonAtomic(file, { value: 3 })]);
  const expected = await readJsonIfExists(file);
  assert.ok([{ value: 2 }, { value: 3 }].some((value) => JSON.stringify(value) === JSON.stringify(expected)));

  const cycle: { self?: unknown } = {};
  cycle.self = cycle;
  await assert.rejects(writeJsonAtomic(file, cycle), TypeError);
  assert.deepEqual(await readJsonIfExists(file), expected);
  assert.deepEqual(await readdir(directory), ['value.json']);

  await writeFile(file, '{invalid');
  await assert.rejects(readJsonIfExists(file), SyntaxError);
});

test('permits only one live lock owner and releases its own lock', async (context) => {
  const lockDir = join(await temporaryDirectory(context), 'locks');
  const first = await acquireLock(lockDir, 'gate');
  await assert.rejects(acquireLock(lockDir, 'gate'), /held/i);
  await releaseLock(first);
  const second = await acquireLock(lockDir, 'gate');
  await releaseLock(first);
  await assert.rejects(acquireLock(lockDir, 'gate'), /held/i);
  await releaseLock(second);
  assert.deepEqual(await readdir(lockDir), []);
});

test('reclaims a dead process lock when contenders race', async (context) => {
  const lockDir = join(await temporaryDirectory(context), 'locks');
  assert.deepEqual(await listStaleLocks(lockDir), []);
  const staleGateLock = join(lockDir, 'gate.lock');
  mkdirSync(staleGateLock, { recursive: true, mode: 0o700 });
  writeFileSync(join(staleGateLock, `${findDeadPid()}-${randomUUID()}.pid`), '');
  const live = await acquireLock(lockDir, 'other');
  assert.deepEqual(await listStaleLocks(lockDir), [join(lockDir, 'gate.lock')]);

  const outcomes = await Promise.allSettled([acquireLock(lockDir, 'gate'), acquireLock(lockDir, 'gate')]);
  const winners = outcomes.flatMap((outcome) => outcome.status === 'fulfilled' ? [outcome.value] : []);
  assert.equal(winners.length, 1);
  await assert.rejects(acquireLock(lockDir, 'gate'), /held/i);
  assert.deepEqual(await listStaleLocks(lockDir), []);
  for (const winner of winners) await releaseLock(winner);
  await releaseLock(live);
  assert.deepEqual(await readdir(lockDir), []);
});

test('fingerprints diagnostics independently of their position', () => {
  const fingerprint = findingFingerprint(lintFinding);
  assert.match(fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(findingFingerprint({ ...lintFinding, line: 40, column: 6 }), fingerprint);
  assert.notEqual(findingFingerprint({ ...lintFinding, file: 'src/other.ts' }), fingerprint);
  assert.notEqual(findingFingerprint({ ...lintFinding, tool: 'tsc' }), fingerprint);
  assert.notEqual(findingFingerprint({ ...lintFinding, ruleId: 'different' }), fingerprint);
  assert.notEqual(findingFingerprint({ ...lintFinding, message: 'Another issue' }), fingerprint);
  assert.notEqual(findingFingerprint({ ...lintFinding, severity: 'warn' }), fingerprint);
});

test('round-trips a versioned baseline without losing duplicate findings', async (context) => {
  const path = join(await temporaryDirectory(context), 'baselines', 'eslint.json');
  const other = { ...lintFinding, ruleId: 'other' };
  const snapshot = buildBaselineSnapshot([lintFinding, other, { ...lintFinding, line: 12 }]);
  const fingerprint = findingFingerprint(lintFinding);
  assert.deepEqual(snapshot, {
    version: 1,
    fingerprints: [fingerprint, fingerprint, findingFingerprint(other)].sort(),
  });
  assert.equal(await loadBaseline(path), undefined);
  await saveBaseline(path, snapshot);
  assert.deepEqual(await loadBaseline(path), snapshot);
  await writeFile(path, JSON.stringify({ version: 1, fingerprints: ['invalid fingerprint'] }));
  await assert.rejects(loadBaseline(path), /invalid baseline/i);
  await writeFile(path, JSON.stringify({ version: 2, fingerprints: [] }));
  await assert.rejects(loadBaseline(path), /invalid baseline/i);
});

test('blocks findings on the inclusive bounds of added line ranges', () => {
  const end = { ...lintFinding, line: 3 };
  const output = {
    ...lintCheck,
    findings: [{ ...lintFinding, line: 1 }, lintFinding, end, { ...lintFinding, line: 4 },
      { ...lintFinding, file: 'src/deleted.ts' }],
  };

  assert.deepEqual(applyRatchet(output, exampleScope), {
    tool: 'eslint',
    mode: 'diff-lines',
    durationMs: 5,
    command: 'eslint',
    status: 'fail',
    blocking: [lintFinding, end],
    suppressedBaselineCount: 3,
  });
});

test('blocks findings anywhere in changed files in diff-files mode', () => {
  const outside = { ...lintFinding, file: 'src/untouched.ts' };
  const inside = { ...lintFinding, line: 10 };
  const output: RawCheckOutput = { ...lintCheck, mode: 'diff-files', findings: [outside, inside] };

  const result = applyRatchet(output, exampleScope);
  assert.equal(result.status, 'fail');
  assert.deepEqual(result.blocking, [inside]);
  assert.equal(result.suppressedBaselineCount, 1);
  assert.equal(applyRatchet({ ...output, findings: [outside] }, exampleScope).status, 'pass');
});

test('blocks diagnostics beyond the baseline occurrence count', () => {
  const existing = { ...lintFinding, line: 20 };
  const duplicate = { ...lintFinding, line: 21 };
  const different = { ...lintFinding, ruleId: 'different', file: 'src/untouched.ts' };
  const baseline = buildBaselineSnapshot([lintFinding]);
  const output: RawCheckOutput = {
    ...lintCheck,
    mode: 'baseline-fingerprint',
    findings: [existing, duplicate, different],
  };

  const result = applyRatchet(output, exampleScope, baseline);
  assert.equal(result.status, 'fail');
  assert.deepEqual(result.blocking, [duplicate, different]);
  assert.equal(result.suppressedBaselineCount, 1);
  assert.deepEqual(applyRatchet(output, exampleScope).blocking, output.findings);
  assert.equal(applyRatchet({ ...output, findings: [existing] }, exampleScope, baseline).status, 'pass');
});

test('aggregates check durations with errors taking precedence', () => {
  const profile = { stack: 'node-ts', worktreeRoot: '/repo', baseSha: exampleScope.baseSha } as const;
  const pass = applyRatchet(lintCheck, exampleScope);
  const fail = applyRatchet({ ...lintCheck, findings: [lintFinding] }, exampleScope);
  const error = applyRatchet({ ...lintCheck, durationMs: 10, error: 'Unavailable' }, exampleScope);
  assert.equal(error.error, 'Unavailable');
  assert.equal(error.status, 'error');
  assert.equal(buildGateReport(profile, []).status, 'pass');
  assert.equal(buildGateReport(profile, [pass, fail]).status, 'fail');
  assert.deepEqual(buildGateReport(profile, [pass, fail, error]), {
    ...profile,
    status: 'error',
    checks: [pass, fail, error],
    totalDurationMs: 20,
  });
});

test('appends and reads gate evidence as escaped TSV rows', async (context) => {
  const evidenceDir = join(await temporaryDirectory(context), 'evidence');
  const first = {
    timestamp: '2026-12-04T00:00:00.000Z',
    stack: 'node-ts',
    worktreeRoot: '/repo with\ttabs\nlines\rand\\slashes',
    baseSha: exampleScope.baseSha,
    status: 'pass',
    totalDurationMs: 5,
  } as const;
  const second = { ...first, timestamp: '2026-12-04T00:00:01.000Z', status: 'fail', totalDurationMs: 5.25 } as const;
  assert.deepEqual(await readGateLog(evidenceDir), []);
  await appendGateLog(evidenceDir, first);
  await appendGateLog(evidenceDir, second);

  const logPath = join(evidenceDir, 'gate-log.tsv');
  const raw = await readFile(logPath, 'utf8');
  assert.deepEqual(raw.trimEnd().split('\n').map((row) => row.split('\t').length), [6, 6]);
  assert.deepEqual(await readGateLog(evidenceDir), [first, second]);
  await writeFile(logPath, 'bad\tdata\n');
  await assert.rejects(readGateLog(evidenceDir), /invalid gate log row 1/i);
});

test('audits only suppression comments on added lines', async (context) => {
  const worktreeRoot = await fixtureRepo(context);
  const file = join(worktreeRoot, 'sample.ts');
  await writeFile(file, ['// @ts-ignore', 'oldCall()', ''].join('\n'));
  fixtureGit(worktreeRoot, 'add', '.');
  fixtureGit(worktreeRoot, 'commit', '--quiet', '-m', 'Initial');
  await writeFile(file, [
    '// @ts-ignore',
    'oldCall()',
    'allowed() // eslint-disable-line rule',
    '// eslint-disable-next-line rule',
    '/* eslint-disable */',
    '// @ts-ignore: reason',
    '// @ts-expect-error -- reason',
    '/*',
    ' * @ts-nocheck',
    ' */',
    'const sample = "// eslint-disable";',
    '// eslint-enable',
    '',
  ].join('\n'));

  const result = await runSuppressionAudit({ worktreeRoot, scope: await computeChangedScope(worktreeRoot) });
  assert.equal(result.tool, 'suppression');
  assert.equal(result.mode, 'diff-lines');
  assert.equal(result.error, undefined);
  assert.deepEqual(result.findings.map(({ file: path, line, ruleId, severity }) => [path, line, ruleId, severity]), [
    ['sample.ts', 3, 'eslint-disable-line', 'error'],
    ['sample.ts', 4, 'eslint-disable-next-line', 'error'],
    ['sample.ts', 5, 'eslint-disable', 'error'],
    ['sample.ts', 6, '@ts-ignore', 'error'],
    ['sample.ts', 7, '@ts-expect-error', 'error'],
    ['sample.ts', 9, '@ts-nocheck', 'error'],
  ]);
});

test('formats a branded text report with diagnostic locations and tool errors', () => {
  const profile = { stack: 'node-ts', worktreeRoot: '/repo', baseSha: exampleScope.baseSha } as const;
  const fail = applyRatchet({
    ...lintCheck,
    findings: [{ ...lintFinding, column: 7, fixHint: 'Use the safe API' }, { ...lintFinding, line: 10 }],
  }, exampleScope);
  const error = applyRatchet({ ...lintCheck, tool: 'tsc', command: 'tsc', error: 'Unavailable' }, exampleScope);
  const report = formatGateReportText(buildGateReport(profile, [fail, error]));

  assert.match(report, /^\[svega\] node-ts ERROR \(10 ms\)/);
  assert.match(report, /eslint FAIL.*1 suppressed/);
  assert.match(report, /src\/sample\.ts:2:7.*Fix the issue/);
  assert.match(report, /Use the safe API/);
  assert.match(report, /tsc ERROR/);
  assert.match(report, /Unavailable/);
});

test('formats a branded JSON report with the full report fields', () => {
  const profile = { stack: 'node-ts', worktreeRoot: '/repo', baseSha: exampleScope.baseSha } as const;
  const check = applyRatchet({ ...lintCheck, findings: [lintFinding] }, exampleScope);
  const report = buildGateReport(profile, [check]);

  assert.deepEqual(JSON.parse(formatGateReportJson(report)), { tool: 'svega', ...report });
});
