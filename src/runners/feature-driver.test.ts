import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { FeatureMapEntry, VerifyDriverSpec } from '../types.js';
import { changedPathsWithPreviousNames, runFeatureBaseline, runFeatureDrivers } from './feature-driver.js';
import type { FeatureDriverOptions } from './feature-driver.js';

const fixture = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'verification', 'feature-driver-fixture.mjs');
const node = JSON.stringify(process.execPath);
const mode = (name: string): string => `${node} ${JSON.stringify(fixture)} ${name}`;

interface Repo {
  readonly root: string;
  readonly cache: string;
  readonly baseSha: string;
  readonly headSha: string;
}

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

async function makeRepo(change: (root: string) => Promise<void>): Promise<Repo> {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'svega-feature-driver-'));
  const root = join(parent, 'repo');
  await mkdir(join(root, 'src', 'old'), { recursive: true });
  git(parent, 'init', '-q', root);
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test');
  await writeFile(join(root, 'src', 'old', 'pay.ts'), 'export const pay = "capture the payment line";\nexport const retry = 3;\n');
  await writeFile(join(root, 'README.md'), 'readme\n');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'base');
  const baseSha = git(root, 'rev-parse', 'HEAD');
  await change(root);
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'head');
  return { root, cache: join(parent, 'cache'), baseSha, headSha: git(root, 'rev-parse', 'HEAD') };
}

const renameChange = async (root: string): Promise<void> => {
  await mkdir(join(root, 'src', 'new'), { recursive: true });
  await rename(join(root, 'src', 'old', 'pay.ts'), join(root, 'src', 'new', 'pay.ts'));
  await writeFile(join(root, 'README.md'), 'readme changed\n');
};

const digest = (value: string): string => createHash('sha256').update(value).digest('hex');

const web: VerifyDriverSpec = {
  id: 'web', kind: 'web', start: mode('serve'), diagnose: mode('probe'), exercise: mode('web'),
  teardown: mode('teardown'), evidenceGlob: ['page.html'], timeoutMs: 10_000,
};
const api: VerifyDriverSpec = { ...web, id: 'api', kind: 'api', exercise: mode('api'), evidenceGlob: ['api.json'] };
const cli: VerifyDriverSpec = { id: 'cli', kind: 'cli', exercise: mode('cli'), evidenceGlob: ['env.json'], timeoutMs: 10_000 };

const features: readonly FeatureMapEntry[] = [
  { id: 'pay-web', coveredFiles: ['src/old'], driverId: 'web', scenario: 'checkout page shows paid', required: true },
  { id: 'pay-api', coveredFiles: ['src/new/pay.ts'], driverId: 'api', scenario: 'total is 42' },
  { id: 'pay-cli', coveredFiles: ['src/old/pay.ts'], driverId: 'cli', scenario: 'cli computes answer' },
  { id: 'unrelated', coveredFiles: ['docs'], driverId: 'cli' },
];

const expectedByFeature = {
  'pay-web': '{"status":"paid","title":"Fixture Checkout"}',
  'pay-api': '{"currency":"USD","total":42}',
  'pay-cli': '{"answer":"42"}',
  unrelated: '{"answer":"42"}',
};

function options(repo: Repo, overrides: Partial<FeatureDriverOptions> = {}): FeatureDriverOptions {
  return {
    repoRoot: repo.root, baseSha: repo.baseSha, headSha: repo.headSha, cacheRoot: repo.cache,
    featureMap: features, drivers: [web, api, cli],
    authorization: { trust: 'trusted', approvedDriverIds: ['web', 'api', 'cli'] },
    expected: expectedByFeature,
    ...overrides,
  };
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const repos: Repo[] = [];

async function cleanup(repo: Repo): Promise<void> {
  await rm(dirname(repo.root), { recursive: true, force: true });
}

test.after(async () => {
  await Promise.all(repos.map(cleanup));
});

test('changed paths include previous names of renamed files', async () => {
  const repo = await makeRepo(renameChange);
  try {
    assert.deepEqual(await changedPathsWithPreviousNames(repo.root, repo.baseSha, repo.headSha), [
      'README.md', 'src/new/pay.ts', 'src/old/pay.ts',
    ]);
  } finally {
    await cleanup(repo);
  }
});

test('runs real CLI, API, and web-style drivers and records digests, artifacts, and uncovered paths', async () => {
  const repo = await makeRepo(renameChange);
  try {
    const report = await runFeatureDrivers(options(repo));
    assert.equal(report.status, 'pass', JSON.stringify(report.features.map((f) => f.reasons)));
    assert.deepEqual(report.changedPaths, ['README.md', 'src/new/pay.ts', 'src/old/pay.ts']);
    assert.deepEqual(report.uncoveredPaths, ['README.md']);
    assert.deepEqual(report.requiredFeatureIds, ['pay-web']);
    assert.deepEqual(report.features.map((f) => f.featureId), ['pay-web', 'pay-api', 'pay-cli']);

    const [webEvidence, apiEvidence, cliEvidence] = report.features;
    assert.equal(webEvidence?.scenario, 'checkout page shows paid');
    assert.equal(webEvidence?.driverId, 'web');
    assert.deepEqual(webEvidence?.expected, webEvidence?.observed);
    assert.deepEqual(webEvidence?.observed, { status: 'paid', title: 'Fixture Checkout' });
    assert.equal(webEvidence?.steps.exercise?.command, mode('web'));
    assert.equal(webEvidence?.steps.exercise?.exitCode, 0);
    assert.equal(webEvidence?.steps.exercise?.stdoutSha256, digest(''));
    assert.equal(webEvidence?.steps.teardown?.exitCode, 0);
    assert.deepEqual(webEvidence?.artifacts, [{
      path: 'page.html',
      sha256: digest('<!doctype html><title>Fixture Checkout</title><h1 id="status">paid</h1>'),
    }]);
    assert.deepEqual(apiEvidence?.observed, { currency: 'USD', total: 42 });
    assert.deepEqual(cliEvidence?.observed, { answer: '42' });
    assert.notEqual(webEvidence?.port, apiEvidence?.port);
    assert.ok(webEvidence?.workdir?.startsWith(report.runDir ?? 'missing'));
    assert.notEqual(webEvidence?.workdir, apiEvidence?.workdir);
    assert.equal(git(repo.root, 'status', '--porcelain'), '');
    assert.ok(report.runDir?.startsWith(repo.cache));

    const pid = Number(await readFile(join(webEvidence?.workdir ?? '', 'tmp', 'service.pid'), 'utf8'));
    assert.equal(alive(pid), false);
    const env = JSON.parse(await readFile(join(cliEvidence?.workdir ?? '', 'evidence', 'env.json'), 'utf8')) as { db: string };
    assert.ok(env.db.startsWith(cliEvidence?.workdir ?? 'missing'));
  } finally {
    await cleanup(repo);
  }
});

test('neighboring unrelated features are not run and do not mask a failing feature', async () => {
  const repo = await makeRepo(renameChange);
  try {
    const report = await runFeatureDrivers(options(repo, {
      expected: { ...expectedByFeature, 'pay-web': '{"status":"refunded","title":"Fixture Checkout"}' },
    }));
    assert.equal(report.status, 'fail');
    assert.deepEqual(report.features.map((f) => [f.featureId, f.status]), [
      ['pay-web', 'fail'], ['pay-api', 'pass'], ['pay-cli', 'pass'],
    ]);
    assert.match(report.features[0]?.reasons.join('\n') ?? '', /does not match the expected value/);
    assert.equal(report.features[0]?.steps.teardown?.exitCode, 0);
  } finally {
    await cleanup(repo);
  }
});

test('returns none when no mapped feature is touched', async () => {
  const repo = await makeRepo(async (root) => writeFile(join(root, 'README.md'), 'again\n'));
  try {
    const report = await runFeatureDrivers(options(repo, { featureMap: [features[3] ?? { id: 'x', coveredFiles: [], driverId: 'cli' }] }));
    assert.equal(report.status, 'none');
    assert.deepEqual(report.uncoveredPaths, ['README.md']);
    assert.equal(report.runDir, undefined);
  } finally {
    await cleanup(repo);
  }
});

const singleFeature: readonly FeatureMapEntry[] = [{ id: 'f', coveredFiles: ['src/new'], driverId: 'd', required: true }];

async function runOne(driver: VerifyDriverSpec, overrides: Partial<FeatureDriverOptions> = {}) {
  const repo = await makeRepo(renameChange);
  repos.push(repo);
  const report = await runFeatureDrivers(options(repo, {
    featureMap: singleFeature, drivers: [driver],
    authorization: { trust: 'trusted', approvedDriverIds: ['d'] },
    expected: { f: '{"answer":"42"}' },
    ...overrides,
  }));
  return { report, evidence: report.features[0], repo };
}

test('never runs unapproved, untrusted, or undefined drivers', async () => {
  const marker = join(tmpdir(), `svega-feature-marker-${process.pid}`);
  const driver: VerifyDriverSpec = { id: 'd', kind: 'custom', exercise: `touch ${JSON.stringify(marker)}` };
  const cases: readonly Partial<FeatureDriverOptions>[] = [
    { authorization: { trust: 'trusted', approvedDriverIds: [] } },
    { authorization: { trust: 'untrusted', approvedDriverIds: ['d'] } },
    { authorization: { trust: 'changed', approvedDriverIds: ['d'] } },
    { authorization: { trust: 'not-needed', approvedDriverIds: ['d'] } },
    { drivers: [] },
  ];
  for (const overrides of cases) {
    const { report, evidence } = await runOne(driver, overrides);
    assert.equal(evidence?.status, 'blocked');
    assert.equal(report.status, 'fail');
    assert.deepEqual(evidence?.steps, {});
    assert.equal(existsSync(marker), false);
  }
});

test('blocks when expected policy value is missing or malformed', async () => {
  const driver: VerifyDriverSpec = { id: 'd', kind: 'cli', exercise: mode('cli') };
  assert.equal((await runOne(driver, { expected: {} })).evidence?.status, 'blocked');
  assert.equal((await runOne(driver, { expected: { f: '{nope' } })).evidence?.status, 'blocked');
  const fromTemplate = await runOne({ ...driver, envTemplate: { SVEGA_EXPECTED_JSON: '{"answer":"42"}' } }, { expected: {} });
  assert.equal(fromTemplate.evidence?.status, 'pass');
});

const observe = (raw: string): VerifyDriverSpec => ({
  id: 'd', kind: 'custom', exercise: `printf '%s' '${raw}' > "$SVEGA_OBSERVED_JSON"`,
});
const inexact = /cannot be compared exactly; use a string/;

test('numbers that cannot be compared exactly never match', async () => {
  const pairs: readonly (readonly [string, string])[] = [
    ['{"rate":0.1}', '{"rate":0.1000000000000000000001}'],
    ['{"id":null}', '{"id":1e400}'],
    ['[0]', '[1e-400]'],
  ];
  for (const [expected, observed] of pairs) {
    const { evidence } = await runOne(observe(observed), { expected: { f: expected } });
    assert.equal(evidence?.status, 'fail', observed);
    assert.match(evidence?.reasons.join('\n') ?? '', inexact, observed);
    assert.equal(evidence?.observed, undefined, observed);
  }
  for (const expected of ['{"id":9007199254740992}', '[1e400]']) {
    const { evidence } = await runOne(observe('null'), { expected: { f: expected } });
    assert.equal(evidence?.status, 'blocked', expected);
    assert.match(evidence?.reasons.join('\n') ?? '', inexact, expected);
    assert.deepEqual(evidence?.steps, {}, expected);
  }
  const collapsed = await runOne(observe('{"id":9007199254740993}'), { expected: { f: '{"id":9007199254740992}' } });
  assert.equal(collapsed.evidence?.status, 'blocked');
  const same = await runOne(observe('{"rate":0.100,"id":"9007199254740993","none":null}'), {
    expected: { f: '{"rate":1e-1,"id":"9007199254740993","none":null}' },
  });
  assert.equal(same.evidence?.status, 'pass', JSON.stringify(same.evidence?.reasons));
});

const emitBytes = (hex: string): string =>
  `${node} -e "require('fs').writeFileSync(process.env.SVEGA_OBSERVED_JSON, Buffer.from('${hex}', 'hex'))"`;

test('observed bytes that are not UTF-8 never match a genuine replacement character', async () => {
  const expected = { f: '"\\ufffd"' };
  const genuine = await runOne({ id: 'd', kind: 'custom', exercise: emitBytes('22efbfbd22') }, { expected });
  assert.equal(genuine.evidence?.status, 'pass', JSON.stringify(genuine.evidence?.reasons));
  for (const hex of ['22ff22', 'efbbbf22efbfbd22']) {
    const { evidence } = await runOne({ id: 'd', kind: 'custom', exercise: emitBytes(hex) }, { expected });
    assert.equal(evidence?.status, 'fail', hex);
    assert.match(evidence?.reasons.join('\n') ?? '', /Observed JSON is malformed/, hex);
    assert.equal(evidence?.observed, undefined, hex);
  }
  const before = { SVEGA_BEFORE_JSON: '"\\ufffd"' };
  const failing = (hex: string): Partial<VerifyDriverSpec> => ({ exercise: `${emitBytes(hex)}; exit 1`, envTemplate: before });
  assert.equal((await baselineOf(failing('22efbfbd22'))).evidence?.reproduced, true);
  const invalid = await baselineOf(failing('22ff22'));
  assert.equal(invalid.evidence?.reproduced, undefined);
  assert.match(invalid.evidence?.reasons.join('\n') ?? '', /Observed JSON is malformed/);
});

test('exercise cannot read the expected value from its environment', async () => {
  const driver: VerifyDriverSpec = {
    id: 'd', kind: 'custom', envTemplate: { SVEGA_EXPECTED_JSON: '{"leak":true}' },
    exercise: `${node} -e "require('fs').writeFileSync(process.env.SVEGA_OBSERVED_JSON, JSON.stringify(process.env.SVEGA_EXPECTED_JSON ?? null))"`,
  };
  const { evidence } = await runOne(driver, { expected: {} });
  assert.equal(evidence?.status, 'fail');
  assert.equal(evidence?.observed, null);
});

test('missing, malformed, and failing exercise evidence block the feature', async () => {
  const write = (body: string): string => `${node} -e ${JSON.stringify(`require('fs').writeFileSync(process.env.SVEGA_OBSERVED_JSON, ${JSON.stringify(body)})`)}`;
  const missing = await runOne({ id: 'd', kind: 'custom', exercise: 'true' });
  assert.match(missing.evidence?.reasons.join('\n') ?? '', /did not write observed JSON/);
  const malformed = await runOne({ id: 'd', kind: 'custom', exercise: write('{oops') });
  assert.match(malformed.evidence?.reasons.join('\n') ?? '', /malformed/);
  const failing = await runOne({ id: 'd', kind: 'custom', exercise: 'echo boom >&2; exit 3' });
  assert.equal(failing.evidence?.steps.exercise?.exitCode, 3);
  assert.equal(failing.evidence?.steps.exercise?.stderrSha256, digest('boom\n'));
  for (const result of [missing, malformed, failing]) {
    assert.equal(result.evidence?.status, 'fail');
    assert.equal(result.report.status, 'fail');
  }
});

test('an absent required artifact fails an otherwise matching run', async () => {
  const { evidence } = await runOne({ ...cli, id: 'd', evidenceGlob: ['env.json', 'screens/*.png'] });
  assert.equal(evidence?.status, 'fail');
  assert.deepEqual(evidence?.reasons, ['Required artifact is absent: screens/*.png']);
  assert.deepEqual(evidence?.observed, { answer: '42' });
});

test('artifact globs support ranges, negation, and anchored directories without following links', async () => {
  const exercise = [
    'cd "$SVEGA_EVIDENCE_DIR"', 'mkdir -p shots/deep', 'echo 1 > page-1.html', 'echo a > page-a.html',
    'echo x > shots/deep/s1.png', "echo r > 'report[1].json'", 'echo o > "$SVEGA_TMP_DIR/outside.txt"',
    'ln -s "$SVEGA_TMP_DIR/outside.txt" link-1.txt', 'ln -s "$SVEGA_TMP_DIR" linked',
    `printf 'true' > "$SVEGA_OBSERVED_JSON"`,
  ].join(' && ');
  const run = async (evidenceGlob: readonly string[]) =>
    (await runOne({ id: 'd', kind: 'custom', exercise, evidenceGlob }, { expected: { f: 'true' } })).evidence;
  const matched: readonly (readonly [string, readonly string[]])[] = [
    ['page-[0-9].html', ['page-1.html']],
    ['page-[!0-9].html', ['page-a.html']],
    ['page-?.html', ['page-1.html', 'page-a.html']],
    ['**/s[0-9].png', ['shots/deep/s1.png']],
    ['report[1].json', ['report[1].json']],
  ];
  for (const [glob, paths] of matched) {
    const evidence = await run([glob]);
    assert.equal(evidence?.status, 'pass', `${glob} ${JSON.stringify(evidence?.reasons)}`);
    assert.deepEqual(evidence?.artifacts.map(({ path }) => path).sort(), paths, glob);
  }
  const unmatched = [
    'page-[2-9].html', 's1.png', '*.png', 'deep/s1.png', '../tmp/outside.txt', 'link-[0-9].txt', 'linked/*.txt',
  ];
  const evidence = await run(unmatched);
  assert.deepEqual(evidence?.reasons, unmatched.map((glob) => `Required artifact is absent: ${glob}`));
  assert.deepEqual(evidence?.artifacts, []);
});

test('a literal backslash in a POSIX filename never stands in for a directory', { skip: process.platform === 'win32' }, async () => {
  const exercise = [
    'cd "$SVEGA_EVIDENCE_DIR"', `echo f > 'shots\\page-1.html'`, `mkdir 'a\\b'`, `echo n > 'a\\b/page-2.html'`,
    `printf 'true' > "$SVEGA_OBSERVED_JSON"`,
  ].join(' && ');
  const run = async (evidenceGlob: readonly string[], script = exercise) =>
    (await runOne({ id: 'd', kind: 'custom', exercise: script, evidenceGlob }, { expected: { f: 'true' } })).evidence;
  const unmatched = [
    'shots/page-1.html', 'shots/page-[0-9].html', 'a/b/page-2.html', 'a/b/page-?.html', '**/page-2.html/x', 'b/page-2.html',
  ];
  const flat = await run(unmatched);
  assert.deepEqual(flat?.reasons, unmatched.map((glob) => `Required artifact is absent: ${glob}`));
  assert.deepEqual(flat?.artifacts, []);
  const literal = await run(['shots\\page-1.html', 'a\\b/page-2.html']);
  assert.equal(literal?.status, 'pass', JSON.stringify(literal?.reasons));
  assert.deepEqual(literal?.artifacts.map(({ path }) => path).sort(), ['a\\b/page-2.html', 'shots\\page-1.html']);
  const inPlace = await run(['*.html', '**/page-2.html']);
  assert.equal(inPlace?.status, 'pass', JSON.stringify(inPlace?.reasons));
  assert.deepEqual(inPlace?.artifacts.map(({ path }) => path).sort(), ['a\\b/page-2.html', 'shots\\page-1.html']);
  const nested = await run(['shots/page-1.html', 'shots/page-[0-9].html'], `mkdir "$SVEGA_EVIDENCE_DIR/shots" && echo t > "$SVEGA_EVIDENCE_DIR/shots/page-1.html" && ${exercise}`);
  assert.equal(nested?.status, 'pass', JSON.stringify(nested?.reasons));
  assert.deepEqual(nested?.artifacts.map(({ path }) => path), ['shots/page-1.html']);
});

test('artifact globs treat evidence paths as root-relative with literal backslashes', { skip: process.platform === 'win32' }, async () => {
  const flat = `echo f > "$SVEGA_EVIDENCE_DIR"/'shots\\page-1.html'`;
  const nested = 'mkdir "$SVEGA_EVIDENCE_DIR/shots" && echo n > "$SVEGA_EVIDENCE_DIR/shots/page-1.html"';
  const driveLike = 'mkdir -p "$SVEGA_EVIDENCE_DIR/C:/shots" && echo d > "$SVEGA_EVIDENCE_DIR/C:/shots/page-1.html"';
  const run = async (writes: readonly string[], glob: string) => {
    const exercise = [...writes, `printf 'true' > "$SVEGA_OBSERVED_JSON"`].join(' && ');
    const driver: VerifyDriverSpec = { id: 'd', kind: 'custom', exercise, evidenceGlob: [glob] };
    return (await runOne(driver, { expected: { f: 'true' } })).evidence;
  };
  const matched: readonly (readonly [readonly string[], string, string])[] = [
    [[flat, nested], 'shots\\page-1.html', 'shots\\page-1.html'],
    [[flat, nested], 'shots/page-[0-9].html', 'shots/page-1.html'],
    [[flat], 'shots\\page-[0-9].html', 'shots\\page-1.html'],
    [[flat], 'shots\\page-?.html', 'shots\\page-1.html'],
    [[flat], 'shots[\\]page-1.html', 'shots\\page-1.html'],
    [[flat], './shots*.html', 'shots\\page-1.html'],
    [[driveLike], '**/page-[0-9].html', 'C:/shots/page-1.html'],
    [[driveLike], 'C:/shots/page-[0-9].html', 'C:/shots/page-1.html'],
  ];
  for (const [writes, glob, path] of matched) {
    const evidence = await run(writes, glob);
    assert.equal(evidence?.status, 'pass', `${glob} ${JSON.stringify(evidence?.reasons)}`);
    assert.deepEqual(evidence?.artifacts.map((artifact) => artifact.path), [path], glob);
  }
  const unmatched: readonly (readonly [readonly string[], string])[] = [
    [[nested], 'shots\\page-1.html'],
    [[nested], 'shots\\page-[0-9].html'],
    [[flat], 'shots/page-[0-9].html'],
    [[driveLike], 'page-[0-9].html'],
    [[driveLike], 'shots/page-[0-9].html'],
    [[flat], 'shots\\page-[\\-z].html'],
  ];
  for (const [writes, glob] of unmatched) {
    const evidence = await run(writes, glob);
    assert.deepEqual(evidence?.reasons, [`Required artifact is absent: ${glob}`], glob);
    assert.deepEqual(evidence?.artifacts, [], glob);
  }
});

test('failed teardown fails the feature and still reaps the service', async () => {
  const { evidence } = await runOne({
    ...web, id: 'd', exercise: mode('cli'), evidenceGlob: [], teardown: 'exit 7',
  });
  assert.equal(evidence?.status, 'fail');
  assert.equal(evidence?.steps.teardown?.exitCode, 7);
  assert.equal(evidence?.steps.exercise?.exitCode, 0);
  assert.equal(evidence?.steps.start?.exitCode, null);
  const pid = Number(await readFile(join(evidence?.workdir ?? '', 'tmp', 'service.pid'), 'utf8'));
  assert.equal(alive(pid), false);
});

test('a hung exercise is bounded and its process group is killed', async () => {
  const pidFile = join(tmpdir(), `svega-feature-hung-${process.pid}`);
  const startedAt = Date.now();
  const { evidence } = await runOne({
    id: 'd', kind: 'custom', timeoutMs: 500,
    exercise: `sleep 60 & echo $! > ${JSON.stringify(pidFile)}; wait`,
  });
  assert.ok(Date.now() - startedAt < 20_000);
  assert.equal(evidence?.status, 'fail');
  assert.equal(evidence?.steps.exercise?.timedOut, true);
  const pid = Number(await readFile(pidFile, 'utf8'));
  await rm(pidFile, { force: true });
  assert.equal(alive(pid), false);
});

test('a service that never becomes ready fails diagnosis and is torn down', async () => {
  const { evidence } = await runOne({
    ...web, id: 'd', timeoutMs: 600, start: `${mode('serve')} & wait`, diagnose: 'exit 1', evidenceGlob: [],
  });
  assert.equal(evidence?.status, 'fail');
  assert.equal(evidence?.steps.exercise, undefined);
  assert.match(evidence?.reasons.join('\n') ?? '', /Diagnose failed/);
  assert.equal(evidence?.steps.teardown?.exitCode, 0);
  const pid = Number(await readFile(join(evidence?.workdir ?? '', 'tmp', 'service.pid'), 'utf8').catch(() => '0'));
  assert.equal(pid === 0 || !alive(pid), true);
});

test('drivers that write to the target worktree are failed', async () => {
  const { evidence } = await runOne({
    id: 'd', kind: 'custom', exercise: `${mode('cli')} && touch "$SVEGA_REPO_ROOT/stray.txt"`,
  });
  assert.equal(evidence?.status, 'fail');
  assert.match(evidence?.reasons.join('\n') ?? '', /modified the target worktree/);
});

test('rejects a cache root inside the target worktree and a stale checkout', async () => {
  const repo = await makeRepo(renameChange);
  try {
    await assert.rejects(runFeatureDrivers(options(repo, { cacheRoot: join(repo.root, '.cache') })), /outside the target worktree/);
    assert.equal(existsSync(join(repo.root, '.cache')), false);
    const stale = await runFeatureDrivers(options(repo, { headSha: repo.baseSha, baseSha: repo.baseSha }));
    assert.equal(stale.status, 'none');
    git(repo.root, 'checkout', '-q', '--detach', repo.baseSha);
    const wrongHead = await runFeatureDrivers(options(repo, { featureMap: singleFeature, drivers: [cli] }));
    assert.equal(wrongHead.features[0]?.status, 'blocked');
  } finally {
    await cleanup(repo);
  }
});

test('a service that exits non-zero fails the feature even when the exercise matches', async () => {
  const { evidence } = await runOne({ id: 'd', kind: 'api', start: 'exit 23', exercise: mode('cli'), teardown: 'true' });
  assert.equal(evidence?.status, 'fail');
  assert.equal(evidence?.steps.start?.exitCode, 23);
  assert.equal(evidence?.steps.teardown?.exitCode, 0);
  assert.deepEqual(evidence?.reasons, ['Service exited with 23.']);
});

test('service exit codes are judged when teardown ends the service, unlike cleanup signals', async () => {
  const pid = '"$SVEGA_TMP_DIR/service.pid"';
  const gone = `! kill -0 "$(cat ${pid})" 2>/dev/null`;
  const waits = (code: number): VerifyDriverSpec => ({
    id: 'd', kind: 'api', exercise: mode('cli'),
    start: `echo $$ > ${pid}; while [ ! -e "$SVEGA_TMP_DIR/closing" ]; do sleep 0.05; done; exit ${code}`,
    diagnose: `test -s ${pid}`,
    teardown: `touch "$SVEGA_TMP_DIR/closing"; until ${gone}; do sleep 0.05; done`,
  });
  const run = async (driver: VerifyDriverSpec) => (await runOne(driver)).evidence;

  const clean = await run(waits(0));
  assert.equal(clean?.steps.start?.exitCode, 0);
  assert.deepEqual(clean?.reasons, []);
  const failed = await run(waits(23));
  assert.equal(failed?.status, 'fail');
  assert.equal(failed?.steps.start?.exitCode, 23);
  assert.equal(failed?.steps.teardown?.exitCode, 0);
  assert.deepEqual(failed?.reasons, ['Service exited with 23.']);
  const stopped = await run({ ...waits(0), teardown: 'true' });
  assert.equal(stopped?.steps.start?.exitCode, null);
  assert.deepEqual(stopped?.reasons, []);
  const crashed = await run({ ...waits(0), start: `echo $$ > ${pid}; kill -TERM $$`, diagnose: `until [ -s ${pid} ] && ${gone}; do sleep 0.05; done`, teardown: 'true' });
  assert.deepEqual(crashed?.reasons, ['Service exited with a signal.']);
});

test('a step that fails to launch is reported once and leaves no service or tree behind', async () => {
  const pid = '"$SVEGA_TMP_DIR/service.pid"';
  const { evidence, repo } = await runOne({
    id: 'd', kind: 'api', exercise: 'true', teardown: 'true',
    start: `echo $$ > ${pid}; exec sleep 30`,
    diagnose: `test -s ${pid} && rm -rf "$SVEGA_REPO_ROOT"`,
  });
  assert.equal(evidence?.status, 'fail');
  assert.equal(evidence?.steps.exercise?.exitCode, null);
  assert.equal(evidence?.steps.exercise?.stderrSha256, digest(''));
  assert.equal(evidence?.steps.teardown?.exitCode, null);
  assert.deepEqual(evidence?.reasons, [
    'Exercise exited with null: spawn /bin/sh ENOENT',
    'Teardown exited with null: spawn /bin/sh ENOENT',
    'Driver modified the target worktree checkout under test.',
  ]);
  const service = Number(await readFile(join(evidence?.workdir ?? '', 'tmp', 'service.pid'), 'utf8'));
  assert.equal(alive(service), false);
  assert.equal(git(repo.root, 'worktree', 'list').split('\n').length, 1);
});

test('only the exercise step can produce the observation', async () => {
  const stale = await runOne({ id: 'd', kind: 'cli', diagnose: mode('cli'), exercise: 'true' });
  assert.equal(stale.evidence?.status, 'fail');
  assert.deepEqual(stale.evidence?.reasons, ['Exercise did not write observed JSON.']);
  assert.equal(stale.evidence?.observed, undefined);
  const hidden = await runOne({
    id: 'd', kind: 'cli', exercise: mode('cli'), envTemplate: { SVEGA_OBSERVED_JSON: '/nonexistent' },
    diagnose: 'test -z "$SVEGA_OBSERVED_JSON"', teardown: 'test -z "$SVEGA_OBSERVED_JSON"',
  });
  assert.equal(hidden.evidence?.status, 'pass', JSON.stringify(hidden.evidence?.reasons));
});

test('required artifacts must survive teardown unchanged', async () => {
  const run = async (teardown: string, expected = '{"answer":"42"}') =>
    (await runOne({ ...cli, id: 'd', teardown }, { expected: { f: expected } })).evidence;
  const moved = await run('mv "$SVEGA_EVIDENCE_DIR/env.json" "$SVEGA_TMP_DIR/archived.json"');
  assert.equal(moved?.status, 'fail');
  assert.deepEqual(moved?.reasons, [
    'Required artifact is absent: env.json', 'Required artifact was removed after the exercise: env.json',
  ]);
  assert.deepEqual(moved?.artifacts, []);
  const damaged = await run('echo tampered >> "$SVEGA_EVIDENCE_DIR/env.json"');
  assert.deepEqual(damaged?.reasons, ['Required artifact changed after the exercise: env.json']);
  const removed = await run('rm -rf "$SVEGA_EVIDENCE_DIR"', '{"answer":"0"}');
  assert.deepEqual(removed?.reasons, [
    'Observed JSON does not match the expected value.', 'Required artifact is absent: env.json',
    'Required artifact was removed after the exercise: env.json',
  ]);
});

test('drivers see only the evaluated commit, in a disposable tree outside the caller worktree', async () => {
  const repo = await makeRepo(renameChange);
  repos.push(repo);
  const source = join(repo.root, 'src', 'new', 'pay.ts');
  const dirty = 'export const retry = 9;\n';
  await writeFile(source, dirty);
  const run = async (exercise: string) => {
    const report = await runFeatureDrivers(options(repo, {
      featureMap: singleFeature, drivers: [{ id: 'd', kind: 'custom', exercise }],
      authorization: { trust: 'trusted', approvedDriverIds: ['d'] }, expected: { f: '[3,3]' },
    }));
    const evidence = report.features[0];
    assert.equal(existsSync(join(evidence?.workdir ?? '', 'tree')), false, exercise);
    assert.equal(git(repo.root, 'worktree', 'list').split('\n').length, 1, exercise);
    assert.equal(git(repo.root, 'status', '--porcelain'), 'M src/new/pay.ts', exercise);
    assert.equal(git(repo.root, 'rev-parse', 'HEAD'), repo.headSha, exercise);
    assert.equal(await readFile(source, 'utf8'), dirty, exercise);
    return evidence;
  };
  const read = `printf '[%s,%s]' "$(tr -cd 0-9 < "$SVEGA_REPO_ROOT/src/new/pay.ts")" "$(tr -cd 0-9 < src/new/pay.ts)" > "$SVEGA_OBSERVED_JSON"`;
  const clean = await run(read);
  assert.equal(clean?.status, 'pass', JSON.stringify(clean?.reasons));
  const writes = [
    'touch built.js',
    'echo changed > "$SVEGA_REPO_ROOT/README.md"',
    'git -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m moved',
    'rm .git',
    'git worktree lock . && touch built.js',
  ];
  for (const write of writes) {
    const written = await run(`${read} && ${write}`);
    assert.deepEqual(written?.reasons, ['Driver modified the target worktree checkout under test.'], write);
  }
  assert.equal((await run('rm -rf "$SVEGA_REPO_ROOT"; exit 3'))?.status, 'fail');
});

const retryChange = async (root: string): Promise<void> => {
  await writeFile(join(root, 'src', 'old', 'pay.ts'), 'export const retry = 5;\n');
};

const retryFeature: FeatureMapEntry = { id: 'f', coveredFiles: ['src/old'], driverId: 'd', scenario: 'retries five times', required: true };

const readRetry = `printf '{"retry":%s}' "$(tr -cd 0-9 < "$SVEGA_REPO_ROOT/src/old/pay.ts")" > "$SVEGA_OBSERVED_JSON"`;

async function retryOptions(
  driver: Partial<VerifyDriverSpec> = {}, overrides: Partial<FeatureDriverOptions> = {},
): Promise<FeatureDriverOptions> {
  const repo = await makeRepo(retryChange);
  repos.push(repo);
  return options(repo, {
    featureMap: [retryFeature],
    drivers: [{ id: 'd', kind: 'custom', exercise: readRetry, ...driver }],
    authorization: { trust: 'trusted', approvedDriverIds: ['d'] },
    expected: { f: '{"retry":5}' },
    ...overrides,
  });
}

test('the baseline runs the same selection on the base commit and the change runs on head', async () => {
  const run = await retryOptions({ envTemplate: { SVEGA_BEFORE_JSON: '{"retry":3}' } });
  const after = await runFeatureDrivers(run);
  const before = await runFeatureBaseline(run);
  assert.deepEqual(after.features[0]?.observed, { retry: 5 });
  assert.deepEqual(before.features[0]?.observed, { retry: 3 });
  assert.equal(after.status, 'pass');
  assert.equal(before.status, 'fail');
  assert.deepEqual([before.baseSha, before.headSha, before.changedPaths, before.requiredFeatureIds],
    [after.baseSha, after.headSha, after.changedPaths, after.requiredFeatureIds]);
  assert.equal('reproduced' in (before.features[0] ?? {}), false);
  assert.equal(git(run.repoRoot, 'rev-parse', 'HEAD'), run.headSha);
  assert.equal(git(run.repoRoot, 'worktree', 'list').split('\n').length, 1);
});

test('a baseline needs exactly comparable expected, before, and observed numbers', async () => {
  const unsafe = '{"retry":9007199254740993}';
  const cases: readonly (readonly [Partial<VerifyDriverSpec>, Partial<FeatureDriverOptions>])[] = [
    [{}, { expected: { f: unsafe } }],
    [{ envTemplate: { SVEGA_BEFORE_JSON: unsafe } }, {}],
  ];
  for (const [driver, overrides] of cases) {
    const { evidence } = await baselineOf(driver, overrides);
    assert.equal(evidence?.status, 'blocked');
    assert.match(evidence?.reasons.join('\n') ?? '', inexact);
    assert.deepEqual(evidence?.steps, {});
  }
  const rounded = await baselineOf({
    exercise: `printf '{"retry":3.0000000000000000001}' > "$SVEGA_OBSERVED_JSON"; exit 1`,
  });
  assert.match(rounded.evidence?.reasons.join('\n') ?? '', inexact);
  assert.equal(rounded.evidence?.reproduced, undefined);
});

test('the baseline is blocked unless the checkout is at the head commit', async () => {
  const run = await retryOptions();
  git(run.repoRoot, 'checkout', '-q', '--detach', run.baseSha);
  const report = await runFeatureBaseline(run);
  assert.equal(report.features[0]?.status, 'blocked');
  assert.deepEqual(report.features[0]?.reasons, ['Target worktree HEAD is not the evaluated head commit.']);
  assert.deepEqual(report.features[0]?.steps, {});
});

const failRetry = `${readRetry}; grep -q 'retry = 5' "$SVEGA_REPO_ROOT/src/old/pay.ts" || exit 1`;
const oracle = { SVEGA_BEFORE_JSON: '{ "retry": 3 }' };
const reproducing: Partial<VerifyDriverSpec> = { exercise: failRetry, envTemplate: oracle };

test('a baseline refuses a dirty caller before any driver step can overwrite its draft', async () => {
  const cases = [
    { kind: 'tracked edit', file: 'README.md', staged: false },
    { kind: 'staged only', file: 'README.md', staged: true },
    { kind: 'untracked', file: 'draft.txt', staged: false },
    { kind: 'staged deletion', file: 'README.md', staged: true, deleted: true },
  ];
  for (const { kind, file, staged, deleted } of cases) {
    const run = await retryOptions(reproducing);
    const draft = join(run.repoRoot, file);
    if (deleted) await rm(draft);
    else await writeFile(draft, 'user draft\n');
    if (staged) git(run.repoRoot, 'add', file);
    const before = git(run.repoRoot, 'status', '--porcelain');
    const teardown = `echo finished > ${JSON.stringify(draft)}`;
    const report = await runFeatureBaseline({ ...run, drivers: [{ id: 'd', kind: 'custom', ...reproducing, exercise: failRetry, teardown }] });
    const [evidence] = report.features;
    assert.equal(evidence?.status, 'blocked', kind);
    assert.deepEqual(evidence?.reasons, ['A baseline run needs a clean target worktree; commit or move uncommitted changes first.'], kind);
    assert.deepEqual(evidence?.steps, {}, kind);
    assert.equal('reproduced' in (evidence ?? {}), false, kind);
    if (deleted) assert.equal(existsSync(draft), false, kind);
    else assert.equal(await readFile(draft, 'utf8'), 'user draft\n', kind);
    assert.equal(git(run.repoRoot, 'status', '--porcelain'), before, kind);
    assert.equal(git(run.repoRoot, 'worktree', 'list').split('\n').length, 1, kind);
  }
});

async function baselineOf(driver: Partial<VerifyDriverSpec> = {}, overrides: Partial<FeatureDriverOptions> = {}) {
  const run = await retryOptions({ ...reproducing, ...driver }, overrides);
  const report = await runFeatureBaseline(run);
  return { run, report, evidence: report.features[0] };
}

test('the approved failure on base is a reproduction and the same scenario passes on head', async () => {
  const { run, report, evidence } = await baselineOf();
  assert.equal(report.status, 'fail');
  assert.equal(evidence?.status, 'fail');
  assert.equal(evidence?.reproduced, true, JSON.stringify(evidence?.reasons));
  assert.deepEqual(evidence?.observed, { retry: 3 });
  assert.deepEqual(evidence?.expected, { retry: 5 });
  assert.equal(evidence?.scenario, 'retries five times');
  const after = await runFeatureDrivers(run);
  assert.equal(after.status, 'pass', JSON.stringify(after.features[0]?.reasons));
  assert.equal('reproduced' in (after.features[0] ?? {}), false);
});

test('a healthy service with diagnostics, artifacts, and teardown still reproduces', async () => {
  const { evidence } = await baselineOf({
    start: mode('serve'), diagnose: mode('probe'), teardown: mode('teardown'), evidenceGlob: ['observed.json'],
  });
  assert.equal(evidence?.reproduced, true, JSON.stringify(evidence?.reasons));
});

test('a passing, mismatched, or unobserved baseline is not a reproduction', async () => {
  const write = (body: string): string => `printf '%s' '${body}' > "$SVEGA_OBSERVED_JSON"; exit 1`;
  const cases: readonly string[] = [
    readRetry,
    `printf '{"retry":3}' > "$SVEGA_OBSERVED_JSON"`,
    `${readRetry}; exit 2`,
    write('{"retry":4}'),
    write('{"retry":5}'),
    write('{oops'),
    'exit 1',
  ];
  for (const exercise of cases) {
    const { evidence } = await baselineOf({ exercise });
    assert.equal('reproduced' in (evidence ?? {}), false, exercise);
    assert.notEqual(evidence?.steps.exercise, undefined, exercise);
  }
});

test('an auxiliary failure voids an otherwise matching reproduction', async () => {
  const cases: readonly Partial<VerifyDriverSpec>[] = [
    { exercise: `${readRetry}; sleep 5; exit 1`, timeoutMs: 500 },
    { start: 'exit 23', teardown: 'true' },
    { diagnose: 'exit 1' },
    { teardown: 'exit 7' },
    { evidenceGlob: ['missing.png'] },
    { exercise: `touch "$SVEGA_REPO_ROOT/stray.txt"; ${failRetry}` },
    { exercise: `chmod 500 "$SVEGA_WORKDIR/.."; ${failRetry}` },
  ];
  for (const driver of cases) {
    const { evidence } = await baselineOf(driver);
    if (evidence?.workdir !== undefined) await chmod(evidence.workdir, 0o700);
    assert.equal(evidence?.status, 'fail', JSON.stringify(driver));
    assert.ok(evidence?.reasons.some((reason) => !reason.startsWith('Exercise exited with 1')), JSON.stringify(evidence?.reasons));
    assert.equal('reproduced' in (evidence ?? {}), false, JSON.stringify(driver));
  }
});

test('a service failure during a successful teardown voids the reproduction', async () => {
  const pid = '"$SVEGA_TMP_DIR/service.pid"';
  const { evidence } = await baselineOf({
    start: `echo $$ > ${pid}; while [ ! -e "$SVEGA_TMP_DIR/closing" ]; do sleep 0.05; done; exit 23`,
    diagnose: `test -s ${pid}`,
    teardown: `touch "$SVEGA_TMP_DIR/closing"; while kill -0 "$(cat ${pid})" 2>/dev/null; do sleep 0.05; done`,
  });
  assert.deepEqual(evidence?.observed, { retry: 3 });
  assert.equal(evidence?.steps.exercise?.exitCode, 1);
  assert.equal(evidence?.steps.start?.exitCode, 23);
  assert.equal(evidence?.steps.teardown?.exitCode, 0);
  assert.equal(evidence?.reasons.at(-1), 'Service exited with 23.');
  assert.equal('reproduced' in (evidence ?? {}), false);
});

const endsOnClose = (end: string): Partial<VerifyDriverSpec> => ({
  start: `ulimit -c 0; echo $$ > "$SVEGA_TMP_DIR/service.pid"; while [ ! -e "$SVEGA_TMP_DIR/closing" ]; do sleep 0.05; done; ${end}`,
  diagnose: 'test -s "$SVEGA_TMP_DIR/service.pid"',
  teardown: 'touch "$SVEGA_TMP_DIR/closing"; while kill -0 "$(cat "$SVEGA_TMP_DIR/service.pid")" 2>/dev/null; do sleep 0.05; done',
});

test('a crash signal during a successful teardown fails both operations', async () => {
  for (const signal of ['ABRT', 'SEGV', 'USR1']) {
    const crash = endsOnClose(`kill -${signal} $$`);
    const { evidence: before } = await baselineOf(crash);
    assert.equal(before?.steps.teardown?.exitCode, 0);
    assert.equal(before?.steps.start?.exitCode, null);
    assert.equal(before?.reasons.at(-1), 'Service exited with a signal.', signal);
    assert.equal('reproduced' in (before ?? {}), false, signal);
    const after = (await runFeatureDrivers(await retryOptions(crash))).features[0];
    assert.equal(after?.status, 'fail', signal);
    assert.deepEqual(after?.reasons, ['Service exited with a signal.'], signal);
  }
});

test('a termination signal requested by teardown keeps the result', async () => {
  for (const signal of ['TERM', 'INT', 'KILL']) {
    const stop = endsOnClose(`kill -${signal} $$`);
    const { evidence: before } = await baselineOf(stop);
    assert.equal(before?.reproduced, true, `${signal} ${JSON.stringify(before?.reasons)}`);
    const after = (await runFeatureDrivers(await retryOptions(stop))).features[0];
    assert.deepEqual(after?.reasons, [], signal);
  }
});

test('an exit of 143 is a requested shutdown only for a change run whose teardown succeeded', async () => {
  const stop = endsOnClose('exit 143');
  const after = (await runFeatureDrivers(await retryOptions(stop))).features[0];
  assert.equal(after?.steps.start?.exitCode, 143);
  assert.deepEqual(after?.reasons, []);
  const { evidence: before } = await baselineOf(stop);
  assert.equal(before?.reasons.at(-1), 'Service exited with 143.');
  assert.equal('reproduced' in (before ?? {}), false);

  const pid = '"$SVEGA_TMP_DIR/service.pid"';
  const early: Partial<VerifyDriverSpec> = {
    start: `echo $$ > ${pid}; exit 143`,
    diagnose: `until [ -s ${pid} ] && ! kill -0 "$(cat ${pid})" 2>/dev/null; do sleep 0.05; done`,
    teardown: 'true',
  };
  const rejected: readonly Partial<VerifyDriverSpec>[] = [
    early,
    { ...stop, teardown: `${stop.teardown}; exit 7` },
    endsOnClose('exit 137'),
  ];
  for (const driver of rejected) {
    const evidence = (await runFeatureDrivers(await retryOptions(driver))).features[0];
    assert.equal(evidence?.status, 'fail', JSON.stringify(driver));
    assert.match(evidence?.reasons.at(-1) ?? '', /^Service exited with 1(43|37)\.$/, JSON.stringify(driver));
  }
});

test('a service that kills itself before teardown is not a requested termination', async () => {
  const pid = '"$SVEGA_TMP_DIR/service.pid"';
  const { evidence } = await baselineOf({
    start: `echo $$ > ${pid}; kill -KILL $$`,
    diagnose: `until [ -s ${pid} ] && ! kill -0 "$(cat ${pid})" 2>/dev/null; do sleep 0.05; done`,
    teardown: 'true',
  });
  assert.deepEqual(evidence?.reasons.slice(1), ['Service exited with a signal.']);
  assert.equal('reproduced' in (evidence ?? {}), false);
});

test('the baseline does not run without a scenario, a distinct before oracle, or trust', async () => {
  const cases: readonly [Partial<VerifyDriverSpec>, Partial<FeatureDriverOptions>][] = [
    [{ envTemplate: {} }, {}],
    [{ envTemplate: { SVEGA_BEFORE_JSON: '{nope' } }, {}],
    [{ envTemplate: { SVEGA_BEFORE_JSON: '{ "retry": 5 }' } }, {}],
    [{}, { featureMap: [{ ...retryFeature, scenario: '  ' }] }],
    [{}, { featureMap: [{ id: 'f', coveredFiles: ['src/old'], driverId: 'd' }] }],
    [{}, { authorization: { trust: 'untrusted', approvedDriverIds: ['d'] } }],
  ];
  for (const [driver, overrides] of cases) {
    const { evidence } = await baselineOf(driver, overrides);
    assert.equal(evidence?.status, 'blocked', JSON.stringify([driver, overrides]));
    assert.deepEqual(evidence?.steps, {});
    assert.equal('reproduced' in (evidence ?? {}), false);
  }
});

test('no subprocess sees either oracle in either operation', async () => {
  const hidden = 'test -z "$SVEGA_BEFORE_JSON$SVEGA_EXPECTED_JSON"';
  const envTemplate = { ...oracle, SVEGA_EXPECTED_JSON: '{"retry":5}' };
  const run = await retryOptions({
    envTemplate, start: `${hidden} || exit 9; touch "$SVEGA_TMP_DIR/start.checked"; exec sleep 30`,
    diagnose: `${hidden} && test -e "$SVEGA_TMP_DIR/start.checked"`, teardown: hidden,
    exercise: `${hidden} || exit 9; ${failRetry}`,
  }, { expected: {} });
  const before = await runFeatureBaseline(run);
  const after = await runFeatureDrivers(run);
  assert.equal(before.features[0]?.reproduced, true, JSON.stringify(before.features[0]?.reasons));
  assert.equal(after.status, 'pass', JSON.stringify(after.features[0]?.reasons));
});

test('a start command that asks to daemonize is refused before any step launches', async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'svega-feature-daemon-'));
  const marker = join(dir, 'launched');
  const touch = `touch ${JSON.stringify(marker)}`;
  const requests = [
    'true --detach', 'true --daemonize', 'true --daemonize yes', 'true --detach=true', 'true "--detach"',
    'setsid true', 'nohup true &', 'FOO=1 exec /usr/bin/nohup true', 'env A=b setsid -f true',
    'true --daemonize \\\n  yes', 'true --daemonize \\\n  ""', 'true --daemonize \\\n', 'true \\\n  --detach',
    'true --daemonize\nno', 'true --daemonize; no', 'true --daemonize \\\\\n  no', 'true # \\\nsetsid true', 'se\\\ntsid true',
    '2>"$SVEGA_TMP_DIR/start log" nohup true', '>>log <in setsid true', '12> \\\n log nohup true', '2>&1 >|log <>rw nohup true',
    'true --daemonize >log', 'true --daemonize 0>log', 'true --daemonize <&0 yes', 'true --daemonize=yes>log',
    'true --daemonize 2\\\n>log', 'true --daemonize 2\\\n\\\n>log',
  ];
  try {
    for (const request of requests) {
      for (const teardown of [touch, `${touch}; exit 7`]) {
        const { report, evidence } = await runOne({
          id: 'd', kind: 'api', start: `${touch}; ${request}`, diagnose: touch, exercise: touch, teardown,
        });
        assert.equal(report.status, 'fail', request);
        assert.equal(evidence?.status, 'blocked', request);
        assert.match(evidence?.reasons.join('\n') ?? '', /run the service in the foreground/, request);
        assert.deepEqual(evidence?.steps, {}, request);
        assert.equal(evidence?.workdir, undefined, request);
        assert.equal(existsSync(marker), false, request);
      }
    }
    const before = await baselineOf({ start: `${touch}; true --detach` });
    assert.equal(before.evidence?.status, 'blocked');
    assert.equal('reproduced' in (before.evidence ?? {}), false);
    assert.equal(existsSync(marker), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('foreground start commands that only mention or disable daemonization still run', async () => {
  const starts = [
    `${mode('serve')} --daemonize no`,
    `${mode('serve')} --detach=false`,
    `echo "pass --detach to setsid or nohup"; ${mode('serve')}`,
    `echo nohup setsid; ${mode('serve')} # never --daemonize`,
    `${mode('serve')} --daemonize \\\n  no`,
    `${mode('serve')} --daemon\\\nize=\\\nno`,
    `${mode('serve')} "--daemonize" "n\\\no"`,
    `${mode('serve')} --daemonize 2>"$SVEGA_TMP_DIR/start.log" no`,
    `${mode('serve')} --daemonize 2\\\n>"$SVEGA_TMP_DIR/start.log" no`,
    `${mode('serve')} --daemonize 2\\\n\\\n>"$SVEGA_TMP_DIR/start.log" no`,
    `${mode('serve')} --daemonize >&2 \\\n  no`,
    `${mode('serve')} --daemonize=0>"$SVEGA_TMP_DIR/start.log"`,
    `>"$SVEGA_TMP_DIR/nohup" ${mode('serve')} >&2`,
    `echo a2>"$SVEGA_TMP_DIR/nohup" '>' nohup \\> setsid; ${mode('serve')}`,
  ];
  for (const start of starts) {
    const { evidence } = await runOne({ ...web, id: 'd', start, exercise: mode('cli'), evidenceGlob: [] });
    assert.equal(evidence?.status, 'pass', `${start} ${JSON.stringify(evidence?.reasons)}`);
  }
});

test('a service that exits zero before the runner stops it is not a foreground service', async () => {
  const early = { kind: 'api', start: 'exit 0', exercise: mode('cli') } as const;
  for (const teardown of ['true', undefined]) {
    const { evidence } = await runOne({ id: 'd', ...early, ...(teardown === undefined ? {} : { teardown }) });
    assert.equal(evidence?.status, 'fail');
    assert.equal(evidence?.steps.start?.exitCode, 0);
    assert.deepEqual(evidence?.reasons, ['Service exited before teardown; the start command must stay in the foreground.']);
  }
  const { evidence } = await baselineOf({ start: 'exit 0' });
  assert.equal(evidence?.steps.start?.exitCode, 0);
  assert.equal('reproduced' in (evidence ?? {}), false);
});

const serviceWithChild: VerifyDriverSpec = {
  id: 'd', kind: 'api', exercise: mode('cli'),
  start: 'sh -c \'sleep 30 & echo $! > "$SVEGA_TMP_DIR/child.pid"; echo $$ > "$SVEGA_TMP_DIR/service.pid"; wait\'; true',
  diagnose: 'test -s "$SVEGA_TMP_DIR/service.pid"',
};

const servicePids = async (workdir: string): Promise<readonly number[]> =>
  Promise.all(['service.pid', 'child.pid'].map(async (name) => Number(await readFile(join(workdir, 'tmp', name), 'utf8'))));

test('a failed teardown still stops the foreground service and its descendant', async () => {
  const { evidence } = await runOne({ ...serviceWithChild, teardown: 'exit 7' });
  assert.equal(evidence?.status, 'fail');
  assert.deepEqual(evidence?.reasons, ['Teardown exited with 7: ']);
  for (const pid of await servicePids(evidence?.workdir ?? '')) assert.equal(alive(pid), false);
});

test('a teardown that throws still stops the foreground service and its descendant', async () => {
  const { evidence } = await runOne({ ...serviceWithChild, teardown: 'true\0' });
  assert.equal(evidence?.status, 'fail');
  assert.match(evidence?.reasons.join('\n') ?? '', /^Teardown failed: .*null bytes/);
  assert.equal(evidence?.steps.teardown, undefined);
  assert.notEqual(evidence?.steps.start, undefined);
  for (const pid of await servicePids(evidence?.workdir ?? '')) assert.equal(alive(pid), false);
});

test('a process that left the group cannot keep a step open', async () => {
  const pidFile = join(tmpdir(), `svega-feature-escaped-${process.pid}`);
  const script = `const c=require('child_process').spawn('sleep',['20'],{detached:true,stdio:'inherit'});require('fs').writeFileSync(${JSON.stringify(pidFile)},String(c.pid));c.unref()`;
  const { evidence } = await runOne({ id: 'd', kind: 'custom', exercise: `${mode('cli')} && ${node} -e ${JSON.stringify(script)}` });
  const escaped = Number(await readFile(pidFile, 'utf8'));
  await rm(pidFile, { force: true });
  const outlived = alive(escaped);
  if (outlived) process.kill(escaped, 'SIGKILL');
  assert.equal(outlived, true);
  assert.equal(evidence?.status, 'pass', JSON.stringify(evidence?.reasons));
});

test('a step that exited in time is not timed out by a process still holding its output', async () => {
  const pidFile = join(tmpdir(), `svega-feature-holder-${process.pid}`);
  const script = `require('fs').writeFileSync(process.env.SVEGA_OBSERVED_JSON,'{"answer":"42"}');const c=require('child_process').spawn('sleep',['20'],{detached:true,stdio:'inherit'});require('fs').writeFileSync(${JSON.stringify(pidFile)},String(c.pid));c.unref()`;
  const { evidence } = await runOne({ id: 'd', kind: 'custom', timeoutMs: 1_900, exercise: `${node} -e ${JSON.stringify(script)}` });
  const holder = Number(await readFile(pidFile, 'utf8'));
  await rm(pidFile, { force: true });
  const held = alive(holder);
  if (held) process.kill(holder, 'SIGKILL');
  assert.equal(held, true);
  assert.equal(evidence?.steps.exercise?.exitCode, 0);
  assert.equal(evidence?.steps.exercise?.timedOut, false);
  assert.equal(evidence?.status, 'pass', JSON.stringify(evidence?.reasons));
});

test('no subprocess receives a signing key from a trusted template in either operation', async () => {
  const hidden = 'test -z "$SVEGA_SIGNING_KEY$SVEGA_VERIFIER_SIGNING_KEY$SVEGA_ROOT_SIGNING_KEY$SVEGA_BEFORE_JSON$SVEGA_EXPECTED_JSON"'
    + ' && test "$FIXTURE_ORDINARY" = kept';
  const unobserved = `${hidden} && test -z "$SVEGA_OBSERVED_JSON"`;
  const envTemplate = {
    ...oracle, SVEGA_EXPECTED_JSON: '{"retry":5}', FIXTURE_ORDINARY: 'kept', SVEGA_OBSERVED_JSON: '/nonexistent',
    SVEGA_SIGNING_KEY: 'inert-test-marker', SVEGA_VERIFIER_SIGNING_KEY: 'inert-test-marker',
    SVEGA_ROOT_SIGNING_KEY: 'inert-test-marker',
  };
  const run = await retryOptions({
    envTemplate, start: `${unobserved} && ${mode('serve')}`, diagnose: `${unobserved} && ${mode('probe')}`,
    teardown: `${unobserved} && ${mode('teardown')}`,
    exercise: `${hidden} && test "$SVEGA_OBSERVED_JSON" = "$SVEGA_EVIDENCE_DIR/observed.json" || exit 9; ${failRetry}`,
  }, { expected: {} });
  const before = await runFeatureBaseline(run);
  const after = await runFeatureDrivers(run);
  assert.equal(before.features[0]?.reproduced, true, JSON.stringify(before.features[0]?.reasons));
  assert.equal(after.status, 'pass', JSON.stringify(after.features[0]?.reasons));
  for (const report of [before, after]) {
    const pid = Number(await readFile(join(report.features[0]?.workdir ?? '', 'tmp', 'service.pid'), 'utf8'));
    assert.equal(alive(pid), false);
  }
});
