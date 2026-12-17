import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { findingFingerprint } from './core/ratchet.js';
import { defaultWorkStorePath } from './core/work.js';
import type { GateFinding, WorkItem } from './types.js';
import { makeFixture } from './work-cli.test.fixture.js';

const spec = 'test/already.e2e-spec.ts';
const debt = Array.from({ length: 51 }, (_, index) => `export function f${index}(x?: number) { return x!; }\n`).join('');
const sourceDebt: GateFinding = {
  tool: 'policy', ruleId: 'ts/no-non-null-assertion', file: 'src/main.ts', line: 1, severity: 'error',
  message: 'Check for null or undefined before using this value.',
};

async function reproducedTask(t: TestContext, specAddition: string) {
  const fx = makeFixture(t, {
    'package.json': '{"name":"test-app","dependencies":{"@nestjs/core":"1.0.0"}}',
    'src/main.ts': 'export const existing = (x?: number) => x!;\n',
    [spec]: debt,
    'calc.cjs': 'module.exports = () => 0;\n',
  });
  const base = fx.git(fx.repo, 'rev-parse', 'HEAD');
  const item = () => {
    const { items }: { items: WorkItem[] } = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
    const [only] = items;
    assert.ok(only);
    return only;
  };

  const added = await fx.run(['task', 'add', 'Calc returns zero', '--bug', '--owner', 'builder', '--base', 'main']);
  assert.equal(added.code, 0, added.stderr);
  const reproduced = await fx.run([
    'task', 'reproduce', 'task-1', '--', process.execPath, '-e',
    "require('node:assert/strict').equal(require('./calc.cjs')(), 1)",
  ]);
  assert.equal(reproduced.code, 0, reproduced.stderr);
  assert.match(reproduced.stdout, /Bug reproduced/);
  const worktree = item().binding.worktreeRoot;

  const recorded = await fx.run(['baseline', 'record', '--base', base, '--json'], { cwd: worktree });
  assert.equal(recorded.code, 0, recorded.stderr);
  const { path: snapshot }: { path: string } = JSON.parse(recorded.stdout);
  assert.ok(snapshot.startsWith(`${fx.cacheDir}${sep}`), snapshot);
  assert.equal(basename(snapshot), `${base}.json`);
  const fingerprint = findingFingerprint(sourceDebt);
  const { fingerprints }: { fingerprints: string[] } = JSON.parse(readFileSync(snapshot, 'utf8'));
  assert.ok(fingerprints.includes(fingerprint));
  const legacy = JSON.stringify({ version: 1, fingerprints: [fingerprint] });
  writeFileSync(snapshot, legacy);

  writeFileSync(join(worktree, 'calc.cjs'), 'module.exports = () => 1;\n');
  appendFileSync(join(worktree, spec), specAddition);
  fx.git(worktree, 'add', '.');
  fx.git(worktree, 'commit', '-m', 'fix calc');

  const assertUntouched = () => {
    assert.equal(readFileSync(snapshot, 'utf8'), legacy);
    assert.equal(fx.git(worktree, 'status', '--porcelain', '--untracked-files=all'), '');
    assert.equal(fx.git(fx.repo, 'status', '--porcelain', '--untracked-files=all'), '');
  };
  return { fx, item, assertUntouched };
}

test('a task with historical assertion debt passes checks and independent review', async (t) => {
  const { fx, item, assertUntouched } = await reproducedTask(t, 'export const unrelated = 1;\n');

  const checks = await fx.run(['task', 'run-checks', 'task-1']);
  assert.equal(checks.code, 0, `${checks.stdout}\n${checks.stderr}`);
  const checked = item();
  assert.equal(checked.stage, 'checks-passed');
  assert.equal(checked.gate.reproRerun?.exitCode, 0);

  const review = await fx.run([
    'task', 'record-review', 'task-1', '--pass', '--by', 'independent',
    '--evidence', `run-checks exited ${checks.code}: ${checked.gate.summary}; reproduction exited 0`,
  ]);
  assert.equal(review.code, 0, review.stderr);
  assert.equal(item().stage, 'review-passed');
  assertUntouched();
});

test('a new assertion beside historical debt blocks checks and review', async (t) => {
  const { fx, item, assertUntouched } = await reproducedTask(t, 'export const added = (x?: number) => x!;\n');

  const checks = await fx.run(['task', 'run-checks', 'task-1', '--json']);
  assert.equal(checks.code, 1, `${checks.stdout}\n${checks.stderr}`);
  const { outcome }: { outcome: { failure: { failing: string[] } } } = JSON.parse(checks.stdout);
  assert.deepEqual(outcome.failure.failing, ['policy: 1 blocking findings']);
  assert.equal(item().stage, 'in-progress');

  const review = await fx.run([
    'task', 'record-review', 'task-1', '--pass', '--by', 'independent',
    '--evidence', `run-checks exited ${checks.code}: ${outcome.failure.failing.join('; ')}`,
  ]);
  assert.notEqual(review.code, 0);
  assert.match(review.stderr, /Run svega task run-checks task-1 first/);
  assert.equal(item().stage, 'in-progress');
  assertUntouched();
});
