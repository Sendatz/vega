import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { hermeticGitEnv, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { fixture, invoke } from './cli-ext.test.fixture.js';
import { tryExecFixtureGitSync } from './core/git-operations.test.fixture.js';

test('PreToolUse landing guard blocks unverified merges and pushes, allows verified patches, catches evasions, and fails closed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { cwd, home, root, git } = fixture(t, tryExecFixtureGitSync);
  git('remote', 'add', 'origin', 'https://github.com/acme/demo.git');
  writeFileSync(join(cwd, 'index.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'base');
  const mainSha = git('rev-parse', 'HEAD').toString().trim();
  mkdirSync(join(cwd, '.git', 'refs', 'remotes', 'origin'), { recursive: true });
  writeFileSync(join(cwd, '.git', 'refs', 'remotes', 'origin', 'main'), `${mainSha}\n`);
  writeFileSync(join(cwd, '.git', 'refs', 'remotes', 'origin', 'HEAD'), 'ref: refs/remotes/origin/main\n');

  git('switch', '-qc', 'feat/landing');
  writeFileSync(join(cwd, 'feature.ts'), 'export const b = 2;\n');
  git('add', 'feature.ts');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'add feature');
  const featureSha = git('rev-parse', 'HEAD').toString().trim();

  const packDir = join(root, 'org-landing-pack');
  mkdirSync(packDir);
  writeFileSync(join(packDir, 'svega-pack.json'), JSON.stringify({
    version: 1,
    id: 'org-landing',
    name: 'Org Landing',
    scope: 'org',
    guard: { requirePassingReview: { enabled: true, enforce: 'locked', branches: ['main', 'release/*'] } },
  }));

  const addPack = await invoke('pack', 'add', packDir, '--cwd', cwd, '--home', home);
  assert.equal(addPack.code, 0, addPack.stderr);

  const fakeBin = join(root, 'fake-bin');
  mkdirSync(fakeBin);
  const fakeGh = join(fakeBin, 'gh');
  writeFileSync(fakeGh, `#!/bin/sh\nprintf '%s\\n' '{"number":41,"headRefName":"feat/landing","baseRefName":"main","headRefOid":"${featureSha}"}'\n`, { mode: 0o755 });

  const envWithFakeGh: NodeJS.ProcessEnv = {
    ...hermeticGitEnv,
    PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ''}`,
    HOME: home,
  };

  async function runHook(harness: string, command: string, extraEnv: NodeJS.ProcessEnv = envWithFakeGh) {
    const payload = harness === 'cursor'
      ? JSON.stringify({ hook_event_name: 'beforeShellExecution', command, workspace_roots: [cwd] })
      : harness === 'gemini'
        ? JSON.stringify({ tool_name: 'run_shell_command', tool_input: { command }, cwd })
        : JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd });
    const res = await runCliInProcess(['hook', harness, '--cwd', cwd, '--home', home], {
      cwd,
      env: extraEnv,
      input: payload,
    });
    return { code: res.code, stdout: res.stdout, stderr: res.stderr };
  }

  const [unverified, cursorDenied, geminiDenied, codexDenied] = await Promise.all([
    runHook('claude', 'gh pr merge 41'),
    runHook('cursor', 'gh pr merge 41'),
    runHook('gemini', 'gh pr merge 41'),
    runHook('codex', 'gh pr merge 41'),
  ]);
  assert.equal(unverified.code, 2);
  assert.match(unverified.stderr, /landing\/required/);
  assert.match(unverified.stderr, /svega pr check-merge --pr 41/);
  assert.equal(cursorDenied.code, 2);
  assert.equal(JSON.parse(cursorDenied.stdout).permission, 'deny');
  assert.equal(geminiDenied.code, 2);
  assert.equal(JSON.parse(geminiDenied.stdout).decision, 'deny');
  assert.equal(codexDenied.code, 2);
  assert.equal(codexDenied.stdout, '');
  assert.match(codexDenied.stderr, /landing\/required/);

  const workAdd = await invoke(
    'work', 'add', 'Land feature', '--change', '--branch', 'feat/landing', '--worktree', cwd,
    '--base', 'origin/main', '--cwd', cwd, '--home', home, '--json',
  );
  assert.equal(workAdd.code, 0, workAdd.stderr);
  const workId: string = JSON.parse(workAdd.stdout).item.id;

  const evasions = [
    'sudo gh pr merge 41',
    'sh -c "gh pr merge 41"',
    'true && gh pr merge 41',
    'gh -R acme/demo pr merge 41',
    'gh api repos/acme/demo/pulls/41/merge -X PUT',
  ];
  const [withWork, ...evasionRes] = await Promise.all([
    runHook('claude', 'gh pr merge 41'),
    ...evasions.map((e) => runHook('claude', e)),
  ]);
  assert.equal(withWork.code, 2);
  assert.match(withWork.stderr, new RegExp(`svega task check-merge ${workId}`));
  evasionRes.forEach((res, i) => {
    assert.equal(res.code, 2, `Expected evasion to block: ${evasions[i]}`);
    assert.match(res.stderr, /landing\/required/);
  });
  const [r1, r2, r3, r4] = await Promise.all([
    runHook('claude', `svega work land ${workId} --merge`),
    runHook('claude', 'git push origin HEAD:main'),
    runHook('claude', 'git push origin feat/landing'),
    runHook('claude', 'git push origin v1.2.0'),
  ]);
  assert.deepEqual([r1.code, r2.code, r3.code, r4.code], [0, 2, 0, 0]);

  const rec = await invoke(
    'verdict', 'record', '--pr', '41', '--owner', 'builder-1', '--verifier', 'verifier-1',
    '--decision', 'pass', '--summary', 'verified', '--evidence', 'live check passed',
    '--base', 'origin/main', '--head', 'HEAD', '--cwd', cwd, '--home', home,
  );
  assert.equal(rec.code, 0, rec.stderr);

  const verifiedMerge = await runHook('claude', 'gh pr merge 41');
  assert.equal(verifiedMerge.code, 0, verifiedMerge.stderr);

  const verifiedPush = await runHook('claude', 'git push origin HEAD:main');
  assert.equal(verifiedPush.code, 0, verifiedPush.stderr);

  writeFileSync(join(cwd, 'feature.ts'), 'export const b = 3;\n');
  git('add', 'feature.ts');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'unverified edit');
  const movedSha = git('rev-parse', 'HEAD').toString().trim();
  writeFileSync(fakeGh, `#!/bin/sh\nprintf '%s\\n' '{"number":41,"headRefName":"feat/landing","baseRefName":"main","headRefOid":"${movedSha}"}'\n`, { mode: 0o755 });

  const afterMove = await runHook('claude', 'gh pr merge 41');
  assert.equal(afterMove.code, 2);
  assert.match(afterMove.stderr, /landing\/required/);

  const cacheRoot = join(home, '.cache', 'svega', 'repos');
  const repoDir = readdirSync(cacheRoot)[0];
  assert.ok(repoDir !== undefined);
  writeFileSync(join(cacheRoot, repoDir, 'evidence', 'verdicts.json'), '{not valid json');

  const corrupt = await runHook('claude', 'gh pr merge 41');
  assert.equal(corrupt.code, 2);
  assert.match(corrupt.stderr, /Could not verify review evidence/);
});
