import assert from 'node:assert/strict';

import { readFileSync } from 'node:fs';

import { join } from 'node:path';

import test from 'node:test';

import { defaultWorkStorePath, workArtifactsDir } from './core/work.js';

import { makeFixture } from './work-cli.test.fixture.js';

import { lastNonEmptyLine, sha256 } from './work-cli-ext.test.fixture.js';

test('checks 4, 5, 6, 7, 8: repro execution, passing refusal + --accept-passing-base, exit 127, guard exit 2, signing key scrubbing', async (t) => {
  const fx = makeFixture(t);
  const baseSha = fx.git(fx.repo, 'rev-parse', 'HEAD');

  const add = await fx.run(['work', 'add', 'Fix crash', '--bug', '--owner', 'ana']);
  assert.equal(add.code, 0, add.stderr);
  assert.match(add.stdout, /^Created task-1  Fix crash \(bug\)/);
  assert.match(add.stdout, /Branch  svega\/task-1/);
  assert.match(add.stdout, /worktrees[\\/]task-1/);
  assert.match(lastNonEmptyLine(add.stdout), /^next: /);

  const blocked = await fx.run(['work', 'repro', 'task-1', '--', 'git', 'push', '--force', 'origin', 'main']);
  assert.equal(blocked.code, 2);
  assert.match(blocked.stderr, /blocked/i);

  const missingCmd = await fx.run(['work', 'repro', 'task-1', '--', 'definitely-not-a-command-xyz']);
  assert.equal(missingCmd.code, 1);
  assert.match(missingCmd.stdout, /exit 127/);
  assert.match(lastNonEmptyLine(missingCmd.stdout), /^next: /);

  const passingBug = await fx.run(['work', 'repro', 'task-1', '--', process.execPath, '-e', 'process.exit(0)']);
  assert.equal(passingBug.code, 1);
  assert.match(passingBug.stdout, /The command passed on the base revision\. The failure was not reproduced/);
  assert.match(lastNonEmptyLine(passingBug.stdout), /^next: /);
  const storeAfterPass = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  assert.equal(storeAfterPass.items[0].stage, 'created');
  assert.equal(storeAfterPass.items[0].reproAttempts, 1);

  const leakCheck = await fx.run(
    ['work', 'repro', 'task-1', '--', process.execPath, '-e', 'console.log(JSON.stringify(process.env)); process.exit(3)'],
    {
      env: {
        ...fx.env,
        SVEGA_SIGNING_KEY: 'super-secret-1',
        SVEGA_VERIFIER_SIGNING_KEY: 'super-secret-2',
        SVEGA_ROOT_SIGNING_KEY: 'super-secret-3',
      },
    },
  );
  assert.equal(leakCheck.code, 0, leakCheck.stderr);
  const envOut = readFileSync(join(workArtifactsDir(fx.stateDir(), 'task-1'), 'repro-2.stdout'), 'utf8');
  assert.equal(envOut.includes('super-secret-1'), false);
  assert.equal(envOut.includes('super-secret-2'), false);
  assert.equal(envOut.includes('super-secret-3'), false);

  const add2 = await fx.run(['work', 'add', 'Boom bug', '--bug', '--owner', 'ana']);
  assert.equal(add2.code, 0);
  const boom = await fx.run(['work', 'repro', 'task-2', '--', process.execPath, '-e', "console.log('boom'); process.exit(3)"]);
  assert.equal(boom.code, 0, boom.stderr);
  assert.match(boom.stdout, /task-2  Boom bug · Bug reproduced/);
  assert.match(lastNonEmptyLine(boom.stdout), /^next: /);

  const store = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const t2 = store.items.find((i: { id: string }) => i.id === 'task-2');
  assert.equal(t2.stage, 'base-result-recorded');
  assert.equal(t2.repro.exitCode, 3);
  assert.equal(t2.repro.stdoutDigest, sha256('boom\n'));
  assert.equal(t2.repro.baseSha, baseSha);
  assert.equal(t2.repro.expectation, 'fail');
  const repro1Out = readFileSync(join(workArtifactsDir(fx.stateDir(), 'task-2'), 'repro-1.stdout'), 'utf8');
  assert.equal(repro1Out.trim(), 'boom');

  const add3 = await fx.run(['work', 'add', 'Weak repro bug', '--bug', '--owner', 'ana']);
  assert.equal(add3.code, 0);
  const weak = await fx.run(['work', 'repro', 'task-3', '--allow-pass', '--', process.execPath, '-e', 'process.exit(0)']);
  assert.equal(weak.code, 0, weak.stderr);
  assert.match(weak.stdout, /task-3  Weak repro bug · Command passed on base/);
  assert.equal(weak.stdout.includes('Bug reproduced'), false);
  const store3 = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const t3 = store3.items.find((i: { id: string }) => i.id === 'task-3');
  assert.equal(t3.stage, 'base-result-recorded');
  assert.equal(t3.repro.expectation, 'pass');
});
