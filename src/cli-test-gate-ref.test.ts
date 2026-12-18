import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { defaultWorkStorePath, workArtifactsDir } from './core/work.js';
import { makeFixture } from './work-cli.test.fixture.js';

type WorkItem = {
  readonly stage: string;
  readonly activeRun?: unknown;
  readonly binding: { readonly worktreeRoot: string };
  readonly repro?: { readonly exitCode: number };
  readonly gate?: { readonly headSha: string };
};

async function prepare(t: test.TestContext, drift: 'none' | 'empty commit' | 'same-tree branch switch' | 'detached HEAD' | 'missing ref' | 'unreadable checkout' | 'tracked edit') {
  const fixture = makeFixture(t, { 'app.js': 'module.exports = 1;\n' });
  const add = await fixture.run(['task', 'add', 'Check bound checkout', '--bug', '--owner', 'caseworker', '--base', 'main', '--json']);
  assert.equal(add.code, 0, `${add.stdout}\n${add.stderr}`);
  const storePath = defaultWorkStorePath(fixture.stateDir());
  const item = () => {
    const current = (JSON.parse(readFileSync(storePath, 'utf8')) as { items: WorkItem[] }).items[0];
    assert.ok(current);
    return current;
  };
  const worktree = item().binding.worktreeRoot;
  const mutation = drift === 'empty commit'
    ? "require('node:child_process').execFileSync('git', ['commit', '--allow-empty', '-m', 'metadata only'])"
    : drift === 'same-tree branch switch'
      ? "require('node:child_process').execFileSync('git', ['switch', '-c', 'alternate'])"
      : drift === 'detached HEAD'
        ? "require('node:child_process').execFileSync('git', ['checkout', '--detach', 'HEAD'])"
        : drift === 'missing ref'
          ? "require('node:child_process').execFileSync('git', ['update-ref', '-d', 'refs/heads/svega/task-1'])"
          : drift === 'unreadable checkout'
            ? "require('node:fs').writeFileSync('.git', 'invalid git directory')"
            : drift === 'tracked edit'
              ? "require('node:fs').appendFileSync('app.js', '\\n')"
              : 'void 0';
  const reproduce = await fixture.run([
    'task', 'reproduce', 'task-1', '--json', '--', process.execPath,
    '-e', `if (require('./app.js') !== 42) process.exit(7); ${mutation}`,
  ]);
  assert.equal(reproduce.code, 0, `${reproduce.stdout}\n${reproduce.stderr}`);
  assert.equal(item().repro?.exitCode, 7);
  writeFileSync(join(worktree, 'app.js'), 'module.exports = 42;\n');
  fixture.git(worktree, 'add', 'app.js');
  fixture.git(worktree, 'commit', '-m', 'fix');
  return { fixture, item, worktree };
}

for (const drift of ['empty commit', 'same-tree branch switch', 'detached HEAD', 'missing ref', 'unreadable checkout'] as const) {
  test(`task run-checks rejects ${drift} during the gate`, async (t) => {
    const { fixture, item } = await prepare(t, drift);
    const result = await fixture.run(['task', 'run-checks', 'task-1', '--json']);
    assert.notEqual(result.code, 0, `${result.stdout}\n${result.stderr}`);
    const current = item();
    assert.ok(current);
    assert.equal(current.stage, 'in-progress');
    assert.equal(current.gate, undefined);
    assert.equal(current.activeRun, undefined);
  });
}

test('task run-checks passes for an unchanged bound checkout', async (t) => {
  const { fixture, item } = await prepare(t, 'none');
  const head = fixture.git(item().binding.worktreeRoot, 'rev-parse', 'HEAD');
  const result = await fixture.run(['task', 'run-checks', 'task-1', '--json']);
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(item().stage, 'checks-passed');
  assert.equal(item().gate?.headSha, head);
});

test('task run-checks still rejects a tracked working tree edit during the gate', async (t) => {
  const { fixture, item } = await prepare(t, 'tracked edit');
  const result = await fixture.run(['task', 'run-checks', 'task-1', '--json']);
  assert.notEqual(result.code, 0);
  assert.match(result.stdout, /worktree changed during the gate/);
  assert.equal(item().stage, 'in-progress');
  assert.equal(item().activeRun, undefined);
});

for (const drift of ['same-tree branch switch', 'detached HEAD', 'empty commit'] as const) {
  test(`repeated task run-checks rejects ${drift} during the gate`, async (t) => {
    const fixture = makeFixture(t, { 'app.js': 'module.exports = 1;\n' });
    const run = async (args: string[]) => fixture.run(['task', ...args]);
    const add = await run(['add', 'Check repeated bound checkout', '--bug', '--owner', 'caseworker', '--base', 'main', '--json']);
    assert.equal(add.code, 0, `${add.stdout}\n${add.stderr}`);
    const storePath = defaultWorkStorePath(fixture.stateDir());
    const item = () => {
      const current = (JSON.parse(readFileSync(storePath, 'utf8')) as { items: WorkItem[] }).items[0];
      assert.ok(current);
      return current;
    };
    const worktree = item().binding.worktreeRoot;
    const marker = join(fixture.root, 'repeat-gate');
    const mutation = drift === 'same-tree branch switch'
      ? "require('node:child_process').execFileSync('git', ['switch', '-c', 'alternate'])"
      : drift === 'detached HEAD'
        ? "require('node:child_process').execFileSync('git', ['checkout', '--detach', 'HEAD'])"
        : "require('node:child_process').execFileSync('git', ['commit', '--allow-empty', '-m', 'metadata only'])";
    const reproduce = await run([
      'reproduce', 'task-1', '--json', '--', process.execPath,
      '-e', `if (require('./app.js') !== 42) process.exit(7); if (require('node:fs').existsSync(${JSON.stringify(marker)})) ${mutation}`,
    ]);
    assert.equal(reproduce.code, 0, `${reproduce.stdout}\n${reproduce.stderr}`);
    assert.equal(item().repro?.exitCode, 7);
    writeFileSync(join(worktree, 'app.js'), 'module.exports = 42;\n');
    fixture.git(worktree, 'add', 'app.js');
    fixture.git(worktree, 'commit', '-m', 'fix');
    const first = await run(['run-checks', 'task-1', '--json']);
    assert.equal(first.code, 0, `${first.stdout}\n${first.stderr}`);
    assert.equal(item().stage, 'checks-passed');
    const artifact = join(workArtifactsDir(fixture.stateDir(), 'task-1'), 'gate.json');
    assert.equal((JSON.parse(readFileSync(artifact, 'utf8')) as { passed: boolean }).passed, true);

    writeFileSync(marker, 'repeat');
    const repeated = await run(['run-checks', 'task-1', '--json']);
    assert.notEqual(repeated.code, 0, `${repeated.stdout}\n${repeated.stderr}`);
    const current = item();
    assert.equal(current.stage, 'in-progress');
    assert.equal(current.gate, undefined);
    assert.equal(current.activeRun, undefined);
    assert.equal((JSON.parse(readFileSync(artifact, 'utf8')) as { passed: boolean }).passed, false);

    const nextResult = await run(['next', '--json']);
    assert.equal(nextResult.code, 0, `${nextResult.stdout}\n${nextResult.stderr}`);
    const next = (JSON.parse(nextResult.stdout) as { actor: string }[])[0];
    assert.ok(next);
    assert.notEqual(next.actor, 'verifier');
    const review = await run(['record-review', 'task-1', '--pass', '--by', 'fixture-reviewer', '--evidence', 'Observed repeated gate drift', '--json']);
    assert.notEqual(review.code, 0);
    assert.equal(item().stage, 'in-progress');
  });
}
