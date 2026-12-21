import assert from 'node:assert/strict';

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { dirname, join } from 'node:path';

import test from 'node:test';

import { defaultWorkStorePath, workArtifactsDir } from './core/work.js';

import { envWithoutGh, makeFixture } from './work-cli.test.fixture.js';

test('legacy work.json compatibility: w1 loads, resolves task-1 and w1, keeps stored binding and review key, allocates task-2, rejects ambiguity, and warns on corrupt store', async (t) => {
  const fx = makeFixture(t, { 'app.js': 'export const ok = false;\n' });
  const offlineEnv = envWithoutGh(fx.env, fx.root);

  const baseSha = fx.git(fx.repo, 'rev-parse', 'HEAD');
  const legacyWt = join(fx.root, 'legacy-work-w1');
  fx.git(fx.repo, 'worktree', 'add', '-b', 'svega/work-w1', legacyWt, 'main');
  writeFileSync(join(legacyWt, 'app.js'), 'export const ok = true;\n');
  fx.git(legacyWt, 'add', '.');
  fx.git(legacyWt, 'commit', '-m', 'legacy fix');

  const storePath = defaultWorkStorePath(fx.stateDir());
  mkdirSync(dirname(storePath), { recursive: true });
  const now = '2026-01-01T00:00:00.000Z';
  writeFileSync(storePath, JSON.stringify({
    version: 1,
    updatedAt: now,
    nextSeq: 2,
    items: [
      {
        id: 'w1',
        title: 'Legacy bug item',
        kind: 'bug',
        ownerId: 'ana',
        binding: {
          ownership: 'external',
          worktreeRoot: legacyWt,
          branch: 'svega/work-w1',
          baseRef: 'refs/heads/main',
          baseSha,
        },
        stage: 'repro-verified',
        repro: {
          command: [process.execPath, '-e', "const fs = require('node:fs'); process.exit(fs.readFileSync('app.js', 'utf8').includes('true') ? 0 : 2);"],
          exitCode: 2,
          stdoutDigest: '1'.repeat(64),
          stderrDigest: '2'.repeat(64),
          baseSha,
          expectation: 'fail',
          isolated: false,
          durationMs: 12,
          ranAt: now,
        },
        rebases: 0,
        failedVerdicts: 0,
        reproAttempts: 1,
        createdAt: now,
        updatedAt: now,
        history: [
          { at: now, from: 'none', to: 'framed', cause: 'add' },
          { at: now, from: 'framed', to: 'repro-verified', cause: 'repro' },
        ],
      },
    ],
  }, null, 2));

  const statusRes = await fx.run(['task', 'status'], { env: offlineEnv });
  assert.equal(statusRes.code, 0, statusRes.stderr);
  assert.match(statusRes.stdout, /task-1  Legacy bug item/);

  const checksByTaskId = await fx.run(['task', 'run-checks', 'task-1'], { env: offlineEnv });
  assert.equal(checksByTaskId.code, 0, `${checksByTaskId.stdout}\n${checksByTaskId.stderr}`);
  assert.equal(existsSync(join(workArtifactsDir(fx.stateDir(), 'w1'), 'gate.json')), true);

  const reviewByLegacyId = await fx.run(['task', 'record-review', 'w1', '--pass', '--by', 'ben', '--evidence', 'checked'], { env: offlineEnv });
  assert.equal(reviewByLegacyId.code, 0, reviewByLegacyId.stderr);
  const storeAfterReview = JSON.parse(readFileSync(storePath, 'utf8'));
  assert.equal(storeAfterReview.items[0].id, 'w1');
  assert.equal(storeAfterReview.items[0].binding.branch, 'svega/work-w1');
  assert.equal(storeAfterReview.items[0].verdict.prRef, 'work:w1');

  const addNext = await fx.run(['task', 'add', 'Second task', '--change', '--owner', 'ana', '--json'], { env: offlineEnv });
  assert.equal(addNext.code, 0, addNext.stderr);
  assert.equal(JSON.parse(addNext.stdout).item.id, 'task-2');

  const conflictStore = JSON.parse(readFileSync(storePath, 'utf8'));
  conflictStore.items.push({ ...conflictStore.items[1], id: 'task-1' });
  writeFileSync(storePath, JSON.stringify(conflictStore, null, 2));
  const ambiguous = await fx.run(['task', 'stop', 'task-1', '--reason', 'cannot-reproduce'], { env: offlineEnv });
  assert.equal(ambiguous.code, 1);
  assert.match(ambiguous.stderr, /Ambiguous task ID/);

  writeFileSync(storePath, '{not valid json');
  const corruptStatus = await fx.run(['status'], { env: offlineEnv });
  assert.equal(corruptStatus.code, 0, corruptStatus.stderr);
  assert.match(corruptStatus.stdout, /Warning\s+Could not read task store/);
});
