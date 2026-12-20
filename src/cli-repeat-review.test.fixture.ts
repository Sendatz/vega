import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { TestContext } from 'node:test';
import { defaultWorkStorePath } from './core/work.js';
import { envWithoutGh, makeFixture } from './work-cli.test.fixture.js';

export const reproduction = process.platform !== 'win32'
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

export function count(text: string, pattern: RegExp): number {
  return [...text.matchAll(pattern)].length;
}

export async function seedRepeatReviewTask(t: TestContext, title: string) {
  const fx = makeFixture(t);
  const env = envWithoutGh(fx.env, fx.root);
  const add = await fx.run(['task', 'add', title, '--change', '--owner', 'builder'], { env });
  assert.equal(add.code, 0, add.stderr);
  const repro = await fx.run(['task', 'reproduce', 'task-1', '--accept-passing-base', '--', ...reproduction], { env });
  assert.equal(repro.code, 0, repro.stderr);
  const store = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8')) as {
    readonly items: readonly { readonly id: string; readonly binding: { readonly worktreeRoot: string } }[];
  };
  const worktree = store.items[0]?.binding.worktreeRoot;
  assert.ok(worktree);
  return { fx, env, worktree };
}
