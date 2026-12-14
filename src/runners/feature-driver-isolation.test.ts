import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { basename, delimiter, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { resolveCacheRoot } from '../core/cache.js';
import { execGit } from '../core/git.js';
import type { VerifyDriverSpec } from '../types.js';
import { runFeatureDrivers } from './feature-driver.js';
import { featureDriverFixture, fixtureCommand } from './feature-driver.test.fixture.js';

for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
const gitEnv = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1' };
Object.assign(process.env, gitEnv);
process.env.PATH = [dirname(process.execPath), process.env.PATH].join(delimiter);

const changed = 'Driver modified the target worktree checkout under test.';
const checkTree = `
  set -eu
  tree=$(pwd -P)
  test "$tree" = "$SVEGA_REPO_ROOT"
  case "$tree" in "$FIXTURE_CACHE"/feature-driver-??????/candidate-??????) ;; *) exit 90 ;; esac
  test -O "$tree" && test -d .git || exit 91
  test "$(git rev-parse --show-toplevel)" = "$tree"
  test "$(git rev-parse HEAD)" = "$FIXTURE_HEAD"
  feature=$(dirname "$SVEGA_WORKDIR")
  case "$feature" in "$(dirname "$tree")"/f-??????) ;; *) exit 92 ;; esac
  test -O "$feature"
  test "$(cd "$SVEGA_WORKDIR" && pwd -P)" = "$feature/work"
  test "$(cd "$SVEGA_TMP_DIR" && pwd -P)" = "$feature/tmp"
`;
const recordTree = `${checkTree}
  printf %s "$tree" > "$SVEGA_WORKDIR/tested-dir"
`;

async function fixture(t: TestContext) {
  const options = await featureDriverFixture(t);
  const { repoRoot, cacheRoot, headSha } = options;
  const parent = dirname(repoRoot);
  assert.equal(dirname(parent), await realpath(resolveCacheRoot()));
  assert.match(basename(parent), /^feature driver-.{6}$/);
  assert.equal(await realpath(repoRoot), join(parent, 'target repo'));
  assert.equal(cacheRoot, join(parent, 'run cache'));
  assert.equal((await lstat(parent)).uid, process.getuid?.());
  const worktrees = () => execGit(repoRoot, ['worktree', 'list', '--porcelain']);
  const initial = await worktrees();
  assert.equal(initial.match(/^worktree /gm)?.length, 1);

  async function run(driver: VerifyDriverSpec, expected = '{"answer":"42"}') {
    const envTemplate = { ...gitEnv, FIXTURE_CACHE: cacheRoot, FIXTURE_HEAD: headSha };
    const report = await runFeatureDrivers({
      ...options,
      featureMap: [{ id: 'f', coveredFiles: ['src/new'], driverId: driver.id, required: true }],
      drivers: [{ timeoutMs: 10_000, ...driver, envTemplate }],
      authorization: { trust: 'trusted', approvedDriverIds: [driver.id] }, expected: { f: expected },
    });
    assert.equal(report.features.length, 1);
    const [evidence] = report.features;
    assert.ok(evidence?.workdir && report.runDir, JSON.stringify(evidence?.reasons));
    assert.equal(report.status, evidence.status);
    assert.equal(dirname(report.runDir), cacheRoot);
    assert.equal(dirname(evidence.workdir), report.runDir);
    const tree = await readFile(join(evidence.workdir, 'work', 'tested-dir'), 'utf8');
    assert.equal(dirname(tree), report.runDir);
    assert.match(basename(tree), /^candidate-.{6}$/);
    await assert.rejects(lstat(tree), { code: 'ENOENT' });
    assert.deepEqual(await readdir(report.runDir), [basename(evidence.workdir)]);
    assert.equal(await worktrees(), initial);
    assert.equal((await execGit(repoRoot, ['rev-parse', 'HEAD'])).trim(), headSha);
    return { evidence, workdir: evidence.workdir };
  }
  return { repoRoot, run };
}

test('a successful CLI exercise fails the report when it writes to the checkout', async (t) => {
  const { repoRoot, run } = await fixture(t);
  const { evidence } = await run({
    id: 'd', kind: 'custom', exercise: `${recordTree}${fixtureCommand('cli')} && touch "$SVEGA_REPO_ROOT/stray.txt"`,
  });
  assert.equal(evidence.status, 'fail');
  assert.equal(evidence.steps.exercise?.exitCode, 0);
  assert.deepEqual(evidence.observed, { answer: '42' });
  assert.deepEqual(evidence.reasons, [changed]);
  assert.equal(await execGit(repoRoot, ['status', '--porcelain']), '');
});

test('a step that fails to launch is reported once and leaves no service or tree behind', async (t) => {
  const { repoRoot, run } = await fixture(t);
  const { evidence, workdir } = await run({
    id: 'd', kind: 'api', exercise: 'true', teardown: 'true',
    start: `${checkTree}
      sleep 30 &
      echo $! > "$SVEGA_TMP_DIR/child.pid"
      echo $$ > "$SVEGA_TMP_DIR/service.pid"
      wait`,
    diagnose: `${recordTree}
      kill -0 "$(cat "$SVEGA_TMP_DIR/service.pid")"
      kill -0 "$(cat "$SVEGA_TMP_DIR/child.pid")"
      rm -rf "$SVEGA_REPO_ROOT"`,
  });
  assert.equal(evidence.status, 'fail');
  assert.equal(evidence.steps.start?.exitCode, null);
  assert.equal(evidence.steps.start.timedOut, false);
  assert.equal(evidence.steps.diagnose?.exitCode, 0);
  const empty = createHash('sha256').digest('hex');
  for (const step of [evidence.steps.exercise, evidence.steps.teardown]) {
    assert.deepEqual(step, { command: 'true', exitCode: null, timedOut: false, stdoutSha256: empty, stderrSha256: empty });
  }
  assert.deepEqual(evidence.reasons, [
    'Exercise ended without an exit status: spawn /bin/sh ENOENT',
    'Teardown exited with null: spawn /bin/sh ENOENT',
    changed,
  ]);
  const pids = new Set<number>();
  for (const file of ['service.pid', 'child.pid']) {
    const pid = Number(await readFile(join(workdir, 'tmp', file), 'utf8'));
    assert.ok(Number.isSafeInteger(pid) && pid > 1);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    pids.add(pid);
  }
  assert.equal(pids.size, 2);
  assert.equal(await execGit(repoRoot, ['status', '--porcelain']), '');
});

test('drivers see only the evaluated commit, in a disposable tree outside the caller worktree', async (t) => {
  const { repoRoot, run } = await fixture(t);
  const source = join(repoRoot, 'src', 'new', 'pay.ts');
  assert.equal(await realpath(source), source);
  assert.equal((await lstat(source)).uid, process.getuid?.());
  const dirty = 'export const retry = 9;\n';
  await writeFile(source, dirty);

  async function exercise(command: string) {
    const { evidence } = await run({ id: 'd', kind: 'custom', exercise: recordTree + command }, '[3,3]');
    assert.equal(await execGit(repoRoot, ['status', '--porcelain', '-z']), ' M src/new/pay.ts\0', command);
    assert.equal(await readFile(source, 'utf8'), dirty, command);
    return evidence;
  }
  const read = `printf '[%s,%s]' "$(tr -cd 0-9 < "$SVEGA_REPO_ROOT/src/new/pay.ts")" "$(tr -cd 0-9 < src/new/pay.ts)" > "$SVEGA_OBSERVED_JSON"`;
  const clean = await exercise(read);
  assert.equal(clean.status, 'pass', JSON.stringify(clean.reasons));
  assert.equal(clean.steps.exercise?.exitCode, 0);
  assert.deepEqual(clean.observed, [3, 3]);
  assert.deepEqual(clean.reasons, []);
  const writes = [
    'touch built.js',
    'echo changed > "$SVEGA_REPO_ROOT/README.md"',
    'git -c user.name=Fixture -c user.email=fixture@example.invalid commit -q --allow-empty -m moved'
      + ' && test "$(git rev-parse HEAD)" != "$FIXTURE_HEAD"',
    'mv .git "$SVEGA_WORKDIR/saved-git"',
    'git worktree add --detach --lock --reason isolation -q nested HEAD'
      + ' && git worktree list --porcelain | grep -qx "locked isolation" && touch built.js',
  ];
  for (const write of writes) {
    const written = await exercise(`${read} && ${write}`);
    assert.equal(written.status, 'fail', write);
    assert.equal(written.steps.exercise?.exitCode, 0, write);
    assert.deepEqual(written.observed, [3, 3], write);
    assert.deepEqual(written.reasons, [changed], write);
  }
  const deleted = await exercise('rm -rf "$SVEGA_REPO_ROOT" && exit 3');
  assert.equal(deleted.status, 'fail');
  assert.equal(deleted.steps.exercise?.exitCode, 3);
  assert.deepEqual(deleted.reasons, ['Exercise exited with 3: ', changed]);
});
