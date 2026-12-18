import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { defaultWorkStorePath } from './core/work.js';
import { envWithoutGh, makeFixture } from './work-cli.test.fixture.js';

const reproduction = process.platform !== 'win32'
  ? [
      '/bin/sh', '-c',
      `PATH=/usr/bin:/bin; grep -Eq "^(v1|version [123])$" app.txt && printf "TAP version 13\\n# Subtest: app.txt holds a known version\\nok 1 - app.txt holds a known version\\n  ---\\n  duration_ms: 0.1\\n  type: 'test'\\n  ...\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n"`,
    ]
  : [
      process.execPath, '--test-reporter=tap', '--input-type=module', '-e', String.raw`
        import assert from 'node:assert/strict';
        import { readFileSync } from 'node:fs';
        import test from 'node:test';
        test('app.txt holds a known version', () => {
          assert.match(readFileSync('app.txt', 'utf8'), /^(v1|version [123])\n$/);
        });
      `,
    ];

function count(text: string, pattern: RegExp): number {
  return [...text.matchAll(pattern)].length;
}

test('repeated failed reviews advise once, keep next, and stop advice after the retry limit', async (t) => {
  const fx = makeFixture(t);
  const env = envWithoutGh(fx.env, fx.root);
  const add = await fx.run(['task', 'add', 'Protect identifier behavior', '--change', '--owner', 'builder'], { env });
  assert.equal(add.code, 0, add.stderr);
  const repro = await fx.run(['task', 'reproduce', 'task-1', '--accept-passing-base', '--', ...reproduction], { env });
  assert.equal(repro.code, 0, repro.stderr);

  const store = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8')) as {
    readonly items: readonly { readonly id: string; readonly binding: { readonly worktreeRoot: string } }[];
  };
  const worktree = store.items[0]?.binding.worktreeRoot;
  assert.ok(worktree);

  const failReview = async (attempt: number, alias: boolean, reviewer: string, repro: string, invariant: string) => {
    writeFileSync(join(worktree, 'app.txt'), `version ${attempt}\n`);
    fx.git(worktree, 'add', '.');
    fx.git(worktree, 'commit', '-m', `attempt ${attempt}`);
    const checks = await fx.run(['task', 'run-checks', 'task-1'], { env });
    assert.equal(checks.code, 0, `${checks.stdout}\n${checks.stderr}`);
    const summary = `Invariant: ${invariant}\nFeature: feature.identifier\nRepro: ${repro}`;
    const command = alias ? 'work' : 'task';
    const action = alias ? 'verdict' : 'record-review';
    return fx.run([
      command, action, 'task-1', '--fail', '--by', reviewer, '--evidence', `observed attempt ${attempt}`,
      '--summary', summary, ...(attempt === 2 ? ['--json'] : []),
    ], { env });
  };

  const first = await failReview(1, false, 'reviewer-a', 'old-case', 'identifier.stable');
  assert.equal(first.code, 0, first.stderr);
  assert.equal(first.stdout.includes('reviewAdvice'), false);

  const second = await failReview(2, true, 'reviewer-b', 'new-case', 'identifier.stable');
  assert.equal(second.code, 0, second.stderr);
  const secondJson = JSON.parse(second.stdout) as {
    readonly item: { readonly stage: string };
    readonly verdict: { readonly decision: string };
    readonly next: { readonly action: string; readonly command?: string };
    readonly reviewAdvice: { readonly invariant: string; readonly counterexample: string; readonly proposal: string };
  };
  assert.equal(secondJson.item.stage, 'in-progress');
  assert.equal(secondJson.verdict.decision, 'fail');
  assert.deepEqual(secondJson.reviewAdvice, {
    invariant: 'identifier.stable',
    counterexample: 'new-case',
    proposal: 'Change the API or type so that the invariant cannot be violated. Keep the failing example as a regression test.',
  }, JSON.stringify(secondJson));
  assert.ok(secondJson.next.action.length > 0);

  const third = await failReview(3, false, 'reviewer-c', 'third-case', 'identifier.stable');
  assert.equal(third.code, 0, third.stderr);
  assert.equal(third.stdout.includes('reviewAdvice'), false);
  assert.match(third.stdout.trimEnd().split('\n').at(-1) ?? '', /^next:/);
  assert.equal(count(third.stdout, /Review advice:/g), 0);
});

test('different failed-review invariants do not produce advice', async (t) => {
  const fx = makeFixture(t);
  const env = envWithoutGh(fx.env, fx.root);
  const add = await fx.run(['task', 'add', 'Keep separate invariants', '--change', '--owner', 'builder'], { env });
  assert.equal(add.code, 0, add.stderr);
  const repro = await fx.run(['task', 'reproduce', 'task-1', '--accept-passing-base', '--', ...reproduction], { env });
  assert.equal(repro.code, 0, repro.stderr);
  const store = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8')) as {
    readonly items: readonly { readonly binding: { readonly worktreeRoot: string } }[];
  };
  const worktree = store.items[0]?.binding.worktreeRoot;
  assert.ok(worktree);

  for (const [attempt, invariant] of [[1, 'invariant.first'], [2, 'invariant.second']] as const) {
    writeFileSync(join(worktree, 'app.txt'), `version ${attempt}\n`);
    fx.git(worktree, 'add', '.');
    fx.git(worktree, 'commit', '-m', `attempt ${attempt}`);
    const checks = await fx.run(['task', 'run-checks', 'task-1'], { env });
    assert.equal(checks.code, 0, `${checks.stdout}\n${checks.stderr}`);
    const review = await fx.run([
      'task', 'record-review', 'task-1', '--fail', '--by', `reviewer-${attempt}`, '--evidence', 'observed',
      '--summary', `Invariant: ${invariant}\nFeature: feature\nRepro: case-${attempt}`, '--json',
    ], { env });
    assert.equal(review.code, 0, review.stderr);
    const payload = JSON.parse(review.stdout) as Record<string, unknown>;
    assert.equal(Object.hasOwn(payload, 'reviewAdvice'), false);
  }

  writeFileSync(join(worktree, 'app.txt'), 'version 3\n');
  fx.git(worktree, 'add', '.');
  fx.git(worktree, 'commit', '-m', 'attempt 3');
  const checks = await fx.run(['task', 'run-checks', 'task-1'], { env });
  assert.equal(checks.code, 0, `${checks.stdout}\n${checks.stderr}`);
  const passed = await fx.run(['task', 'record-review', 'task-1', '--pass', '--by', 'reviewer-c', '--evidence', 'verified', '--json'], { env });
  assert.equal(passed.code, 0, passed.stderr);
  assert.equal(Object.hasOwn(JSON.parse(passed.stdout) as Record<string, unknown>, 'reviewAdvice'), false);
});

test('plain text repeats advice once and preserves the final next line', async (t) => {
  const fx = makeFixture(t);
  const env = envWithoutGh(fx.env, fx.root);
  const add = await fx.run(['task', 'add', 'Format safe review advice', '--change', '--owner', 'builder'], { env });
  assert.equal(add.code, 0, add.stderr);
  const repro = await fx.run(['task', 'reproduce', 'task-1', '--accept-passing-base', '--', ...reproduction], { env });
  assert.equal(repro.code, 0, repro.stderr);
  const store = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8')) as {
    readonly items: readonly { readonly binding: { readonly worktreeRoot: string } }[];
  };
  const worktree = store.items[0]?.binding.worktreeRoot;
  assert.ok(worktree);

  for (const [attempt, reviewer] of [[1, 'reviewer-a'], [2, 'reviewer-b']] as const) {
    writeFileSync(join(worktree, 'app.txt'), `version ${attempt}\n`);
    fx.git(worktree, 'add', '.');
    fx.git(worktree, 'commit', '-m', `attempt ${attempt}`);
    const checks = await fx.run(['task', 'run-checks', 'task-1'], { env });
    assert.equal(checks.code, 0, `${checks.stdout}\n${checks.stderr}`);
    const review = await fx.run([
      'task', 'record-review', 'task-1', '--fail', '--by', reviewer, '--evidence', `observed ${attempt}`,
      '--summary', `Invariant: identifier.safe\nRepro: case\u202e${attempt}`,
    ], { env });
    assert.equal(review.code, 0, review.stderr);
    if (attempt === 2) {
      assert.equal(count(review.stdout, /Review advice:/g), 1);
      assert.equal(review.stdout.includes('\u202e'), false);
      assert.match(review.stdout.trimEnd().split('\n').at(-1) ?? '', /^next:/);
      assert.ok(review.stdout.includes('counterexample: "case 1"') || review.stdout.includes('counterexample: "case 2"'));
    }
  }
});

test('latest review advice preserves spaces and printable content while filtering bidi controls', async (t) => {
  for (const json of [true, false]) {
    await t.test(json ? 'JSON output' : 'plain text output', async (subtest) => {
      const fx = makeFixture(subtest);
      const env = envWithoutGh(fx.env, fx.root);
      const add = await fx.run(['task', 'add', 'Preserve the latest counterexample', '--change', '--owner', 'builder'], { env });
      assert.equal(add.code, 0, add.stderr);
      const repro = await fx.run(['task', 'reproduce', 'task-1', '--accept-passing-base', '--', ...reproduction], { env });
      assert.equal(repro.code, 0, repro.stderr);
      const store = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8')) as {
        readonly items: readonly { readonly binding: { readonly worktreeRoot: string } }[];
      };
      const worktree = store.items[0]?.binding.worktreeRoot;
      assert.ok(worktree);

      let review = undefined;
      for (const [attempt, latest] of [[1, false], [2, true]] as const) {
        writeFileSync(join(worktree, 'app.txt'), `version ${attempt}\n`);
        fx.git(worktree, 'add', '.');
        fx.git(worktree, 'commit', '-m', `attempt ${attempt}`);
        const checks = await fx.run(['task', 'run-checks', 'task-1'], { env });
        assert.equal(checks.code, 0, `${checks.stdout}\n${checks.stderr}`);
        review = await fx.run([
          'task', 'record-review', 'task-1', '--fail', '--by', `reviewer-${attempt}`, '--evidence', `observed ${attempt}`,
          '--summary', `Invariant: identifier.safe\nFeature: feature.identifier\nRepro: ${latest ? 'a  b\u202eVISIBLE' : 'old-case'}`,
          ...(json ? ['--json'] : []),
        ], { env });
        assert.equal(review.code, 0, review.stderr);
      }

      assert.ok(review);
      if (json) {
        const payload = JSON.parse(review.stdout) as {
          readonly reviewAdvice: { readonly invariant: string; readonly counterexample: string; readonly proposal: string };
        };
        assert.deepEqual(payload.reviewAdvice, {
          invariant: 'identifier.safe',
          counterexample: 'a  b VISIBLE',
          proposal: 'Change the API or type so that the invariant cannot be violated. Keep the failing example as a regression test.',
        }, review.stdout);
        assert.equal(payload.reviewAdvice.counterexample.includes('\u202e'), false);
      } else {
        const start = review.stdout.indexOf('Review advice:');
        const end = review.stdout.indexOf('\nnext:', start);
        assert.notEqual(start, -1, review.stdout);
        assert.notEqual(end, -1, review.stdout);
        const advisory = review.stdout.slice(start, end);
        assert.ok(advisory.includes('counterexample: "a  b VISIBLE"'), advisory);
        assert.equal(advisory.includes('\u202e'), false);
      }
    });
  }
});
