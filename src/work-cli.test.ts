import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolveRepoStateDir } from './core/cache.js';
import { defaultWorkStorePath, workArtifactsDir } from './core/work.js';

const execFileAsync = promisify(execFile);
const cli = fileURLToPath(new URL('./cli.js', import.meta.url));

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function lastNonEmptyLine(stdout: string): string {
  return stdout.trimEnd().split('\n').filter((line) => line.trim().length > 0).at(-1) ?? '';
}

interface RepoFixture {
  readonly root: string;
  readonly repo: string;
  readonly home: string;
  readonly cacheDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly git: (cwd: string, ...args: string[]) => string;
  readonly run: (args: readonly string[], opts?: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv }) => Promise<{
    readonly code: number;
    readonly stdout: string;
    readonly stderr: string;
  }>;
  readonly stateDir: () => string;
}

function makeFixture(t: test.TestContext, files: Record<string, string> = { 'app.txt': 'v1\n' }): RepoFixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'svega-work-cli-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const cacheDir = join(root, 'cache');
  mkdirSync(repo, { recursive: true });
  mkdirSync(home, { recursive: true });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test User');
  git(repo, 'config', 'user.email', 'test@example.com');
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(repo, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');

  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: cacheDir,
  };

  const run = async (
    args: readonly string[],
    opts: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv } = {},
  ) => {
    try {
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        [cli, '--cwd', opts.cwd ?? repo, '--home', home, ...args],
        { cwd: opts.cwd ?? repo, env: opts.env ?? baseEnv, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
      );
      return { code: 0, stdout, stderr };
    } catch (error) {
      const err = error as { code?: number; stdout?: string; stderr?: string };
      return {
        code: typeof err.code === 'number' ? err.code : 1,
        stdout: err.stdout ?? '',
        stderr: err.stderr ?? '',
      };
    }
  };

  const stateDir = () => {
    const commonDir = realpathSync(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
    return resolveRepoStateDir(commonDir, baseEnv);
  };

  return { root, repo, home, cacheDir, env: baseEnv, git, run, stateDir };
}

function makeFakeGhDir(root: string, behavior: 'merged' | 'open-after-merge', branch: string, headSha: string, trunkSha: string): string {
  const binDir = join(root, `fake-bin-${behavior}`);
  mkdirSync(binDir, { recursive: true });
  const stateFile = join(binDir, 'merged.flag');
  const scriptPath = join(binDir, 'gh');
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const flagFile = ${JSON.stringify(stateFile)};
const mode = ${JSON.stringify(behavior)};
const branch = ${JSON.stringify(branch)};
const headSha = ${JSON.stringify(headSha)};
const trunkSha = ${JSON.stringify(trunkSha)};
const mergedAt = '2026-01-01T06:00:00.000Z';
const mergeOid = '${'9'.repeat(40)}';

if (args[0] === 'repo' && args[1] === 'view') {
  process.stdout.write(JSON.stringify({
    defaultBranchRef: { name: 'main', target: { oid: trunkSha } },
    nameWithOwner: 'org/repo',
    url: 'https://github.com/org/repo',
  }));
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'merge') {
  fs.writeFileSync(flagFile, '1');
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'view') {
  const target = args[2];
  if (target !== '42' && target !== branch) {
    process.stderr.write('no pull requests found');
    process.exit(1);
  }
  const merged = fs.existsSync(flagFile) && mode === 'merged';
  process.stdout.write(JSON.stringify({
    number: 42,
    state: merged ? 'MERGED' : 'OPEN',
    baseRefName: 'main',
    baseRefOid: trunkSha,
    headRefOid: headSha,
    mergedAt: merged ? mergedAt : null,
    mergeCommit: merged ? { oid: mergeOid } : null,
    statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
  }));
  process.exit(0);
}
process.stderr.write('unexpected gh args: ' + args.join(' '));
process.exit(1);
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  return binDir;
}

function envWithoutGh(baseEnv: NodeJS.ProcessEnv, root: string): NodeJS.ProcessEnv {
  const safeBin = join(root, 'no-gh-bin');
  mkdirSync(safeBin, { recursive: true });
  const gitPath = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const gitShim = join(safeBin, 'git');
  writeFileSync(gitShim, `#!/bin/sh\nexec ${JSON.stringify(gitPath)} "$@"\n`, { mode: 0o755 });
  chmodSync(gitShim, 0o755);
  return { ...baseEnv, PATH: `${safeBin}:${dirname(process.execPath)}` };
}

test('checks 1 & 25: task has no --stage option, primary help lists canonical 7 commands, help --all lists Advanced', async (t) => {
  const fx = makeFixture(t);

  const taskHelp = await fx.run(['task', '--help']);
  assert.equal(taskHelp.code, 0, taskHelp.stderr);
  assert.equal(taskHelp.stdout.includes('--stage'), false);

  for (const sub of ['add', 'reproduce', 'run-checks', 'record-review', 'check-merge', 'merge', 'stop', 'status', 'next']) {
    const subHelp = await fx.run(['task', sub, '--help']);
    assert.equal(subHelp.code, 0, subHelp.stderr);
    assert.equal(subHelp.stdout.includes('--stage'), false, `task ${sub} --help must not contain --stage`);
  }

  const primaryHelp = await fx.run(['--help']);
  assert.equal(primaryHelp.code, 0);
  assert.match(primaryHelp.stdout, /^Vega checks code changes and tracks tasks through review and merge\./);
  for (const primary of ['init', 'doctor', 'status', 'check', 'pack', 'trust', 'task']) {
    assert.match(primaryHelp.stdout, new RegExp(`\\n  ${primary}\\s+`), `primary help missing ${primary}`);
  }
  for (const hidden of ['pr', 'job-run', 'parallel-tasks', 'hook', 'fleet', 'mission', 'verdict', 'land', 'work', 'rules']) {
    assert.equal(new RegExp(`\\n  ${hidden}\\s+`).test(primaryHelp.stdout), false, `primary help must omit ${hidden}`);
  }

  const allHelp = await fx.run(['help', '--all']);
  assert.equal(allHelp.code, 0);
  assert.equal(allHelp.stdout.includes('\nPlumbing\n'), false);
  assert.equal(allHelp.stdout.toLowerCase().includes('ketchup'), false);
  const advancedSection = allHelp.stdout.slice(allHelp.stdout.indexOf('\nAdvanced\n'));
  for (const advanced of ['pr', 'job-run', 'parallel-tasks', 'hook']) {
    assert.match(advancedSection, new RegExp(`\\n  ${advanced}\\s+`), `Advanced section missing ${advanced}`);
  }

  for (const [alias, canonical] of [
    ['work', 'task'],
    ['rules', 'pack'],
    ['evolve', 'pack'],
    ['fleet', 'parallel-tasks'],
    ['mission', 'job-run'],
    ['verdict', 'pr'],
    ['land', 'pr'],
  ] as const) {
    const helpRes = await fx.run([alias, '--help']);
    assert.equal(helpRes.code, 0, `${alias} --help failed: ${helpRes.stderr}`);
    assert.match(helpRes.stdout, new RegExp(`^Usage: svega ${canonical} `));
    const helpCmdRes = await fx.run(['help', alias]);
    assert.equal(helpCmdRes.code, 0, `help ${alias} failed: ${helpCmdRes.stderr}`);
    assert.equal(helpCmdRes.stdout, helpRes.stdout);
  }
});

test('checks 4, 5, 6, 7, 8: repro execution, passing refusal + --accept-passing-base, exit 127, guard exit 2, signing key scrubbing', async (t) => {
  const fx = makeFixture(t);
  const baseSha = fx.git(fx.repo, 'rev-parse', 'HEAD');

  const add = await fx.run(['work', 'add', 'Fix crash', '--bug', '--owner', 'ana']);
  assert.equal(add.code, 0, add.stderr);
  assert.match(add.stdout, /^Created task-1  Fix crash \(bug\)/);
  assert.match(add.stdout, /Branch  svega\/task-1/);
  assert.match(add.stdout, /worktrees\/task-1/);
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

test('checks 9, 10, 11, 13, 14, 15, 18, 19, 20, 21, 22: full bug lifecycle, stale gate, ledger, landing confirmation, offline status', async (t) => {
  const fx = makeFixture(t, { 'buggy.js': 'export const ok = false;\n' });
  const offlineEnv = envWithoutGh(fx.env, fx.root);

  const addSkipped = await fx.run(['work', 'add', 'Skipped repro bug', '--bug', '--owner', 'ana']);
  assert.equal(addSkipped.code, 0);
  const store0 = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const wtSkipped = store0.items[0].binding.worktreeRoot;
  writeFileSync(join(wtSkipped, 'buggy.js'), 'export const ok = true;\n');
  fx.git(wtSkipped, 'add', '.');
  fx.git(wtSkipped, 'commit', '-m', 'edit without repro');

  const gateBlocked = await fx.run(['work', 'gate', 'task-1'], { env: offlineEnv });
  assert.notEqual(gateBlocked.code, 0);
  const statusSkipped = await fx.run(['work', 'status'], { env: offlineEnv });
  assert.equal(statusSkipped.code, 0);
  assert.match(statusSkipped.stdout, /task-1  Skipped repro bug/);
  assert.match(statusSkipped.stdout, /commits before base reproduction/);
  assert.match(statusSkipped.stdout, /Remote: unavailable/);
  assert.match(lastNonEmptyLine(statusSkipped.stdout), /^next: /);

  const stopSkipped = await fx.run(['work', 'stop', 'task-1', '--reason', 'not-reproduced']);
  assert.equal(stopSkipped.code, 0);
  assert.match(lastNonEmptyLine(stopSkipped.stdout), /^next: /);

  const addBug = await fx.run(['work', 'add', 'Real bug', '--bug', '--owner', 'ana', '--contract', 'ok is true']);
  assert.equal(addBug.code, 0);
  const repro = await fx.run([
    'work', 'repro', 'task-2', '--', process.execPath, '-e',
    "const fs = require('node:fs'); process.exit(fs.readFileSync('buggy.js', 'utf8').includes('true') ? 0 : 2);",
  ]);
  assert.equal(repro.code, 0, repro.stderr);

  const store2 = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const wt2 = store2.items.find((i: { id: string }) => i.id === 'task-2').binding.worktreeRoot;

  writeFileSync(join(wt2, 'note.txt'), 'still broken\n');
  fx.git(wt2, 'add', '.');
  fx.git(wt2, 'commit', '-m', 'wip without fix');

  const offlineStatus = await fx.run(['work', 'status'], { env: offlineEnv });
  assert.equal(offlineStatus.code, 0);
  assert.match(offlineStatus.stdout, /task-2 Bug reproduced → In progress/);
  assert.match(offlineStatus.stdout, /Remote: unavailable/);

  const gateStillFails = await fx.run(['work', 'gate', 'task-2'], { env: offlineEnv });
  assert.equal(gateStillFails.code, 1);
  assert.match(lastNonEmptyLine(gateStillFails.stdout), /^next: /);
  const storeAfterFailGate = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  assert.equal(storeAfterFailGate.items.find((i: { id: string }) => i.id === 'task-2').stage, 'in-progress');

  writeFileSync(join(wt2, 'buggy.js'), 'export const ok = true;\n');
  fx.git(wt2, 'add', '.');
  fx.git(wt2, 'commit', '-m', 'fix buggy');
  const headSha = fx.git(wt2, 'rev-parse', 'HEAD');
  const treeSha = fx.git(wt2, 'rev-parse', 'HEAD^{tree}');

  const gatePass = await fx.run(['work', 'gate', 'task-2'], { env: offlineEnv });
  assert.equal(gatePass.code, 0, `${gatePass.stdout}\n${gatePass.stderr}`);
  assert.match(gatePass.stdout, /Independent reviewer instructions — paste into a fresh agent that is not ana:\n\nRead .+skills\/svega\/worker\.md before anything else\./);
  assert.ok(gatePass.stdout.includes('task-2  Real bug'));
  assert.ok(gatePass.stdout.includes(headSha));
  assert.ok(gatePass.stdout.includes('svega task record-review task-2 --pass '));
  assert.ok(gatePass.stdout.includes('svega task record-review task-2 --pass-with-notes '));
  assert.ok(gatePass.stdout.includes('svega task record-review task-2 --fail '));
  assert.match(lastNonEmptyLine(gatePass.stdout), /^next: svega task record-review task-2 --pass /);

  const storeGated = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const t2Gated = storeGated.items.find((i: { id: string }) => i.id === 'task-2');
  assert.equal(t2Gated.stage, 'checks-passed');
  assert.equal(t2Gated.gate.treeSha, treeSha);
  assert.equal(t2Gated.gate.reproRerun.exitCode, 0);

  const nextJsonRes = await fx.run(['work', 'next', '--json'], { env: offlineEnv });
  assert.equal(nextJsonRes.code, 0);
  const nextItems = JSON.parse(nextJsonRes.stdout) as { id: string; title: string; actor: string; action: string; kickoff?: string }[];
  assert.equal(nextItems.length, 1);
  assert.equal(nextItems[0]?.id, 'task-2');
  assert.equal(nextItems[0]?.title, 'Real bug');
  assert.equal(nextItems[0]?.actor, 'verifier');
  assert.ok((nextItems[0]?.action ?? '').length > 0);
  assert.ok((nextItems[0]?.kickoff ?? '').startsWith('Read '));

  const nextTextRes = await fx.run(['work', 'next'], { env: offlineEnv });
  assert.equal(nextTextRes.code, 0);
  assert.match(nextTextRes.stdout, /task-2  Real bug \[Checks passed\]/);
  assert.match(lastNonEmptyLine(nextTextRes.stdout), /^next: /);

  const landOnGated = await fx.run(['work', 'land', 'task-2'], { env: offlineEnv });
  assert.notEqual(landOnGated.code, 0);
  assert.match(landOnGated.stderr, /svega task record-review/);

  const workJsonBeforeOwner = readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8');
  const ledgerPath = join(fx.stateDir(), 'verdicts.json');
  const ledgerBeforeOwner = existsSync(ledgerPath) ? readFileSync(ledgerPath, 'utf8') : null;
  const selfVerify = await fx.run(['work', 'verdict', 'task-2', '--pass', '--by', 'ana', '--evidence', 'ran it'], { env: offlineEnv });
  assert.notEqual(selfVerify.code, 0);
  assert.match(selfVerify.stderr, /Reviewer must differ from the owner/);
  assert.equal(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'), workJsonBeforeOwner);
  assert.equal(existsSync(ledgerPath) ? readFileSync(ledgerPath, 'utf8') : null, ledgerBeforeOwner);

  writeFileSync(join(wt2, 'extra.txt'), 'moved head\n');
  fx.git(wt2, 'add', '.');
  fx.git(wt2, 'commit', '-m', 'move head');
  const staleStatus = await fx.run(['work', 'status'], { env: offlineEnv });
  assert.equal(staleStatus.code, 0);
  assert.match(staleStatus.stdout, /task-2 Checks passed → In progress \(checks stale\)/);

  const reGate = await fx.run(['work', 'gate', 'task-2'], { env: offlineEnv });
  assert.equal(reGate.code, 0, reGate.stdout);
  const finalHeadSha = fx.git(wt2, 'rev-parse', 'HEAD');
  const trunkSha = fx.git(fx.repo, 'rev-parse', 'main');

  const verifyPass = await fx.run(['work', 'verdict', 'task-2', '--pass', '--by', 'ben', '--evidence', 'ran repro -> exit 0'], { env: offlineEnv });
  assert.equal(verifyPass.code, 0, verifyPass.stderr);
  assert.match(lastNonEmptyLine(verifyPass.stdout), /^next: /);

  const storeVerified = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const t2Verified = storeVerified.items.find((i: { id: string }) => i.id === 'task-2');
  assert.equal(t2Verified.stage, 'review-passed');

  const plumbingCheck = await fx.run(['verdict', 'check', '--pr', 'work:task-2', '--json'], { cwd: wt2, env: offlineEnv });
  assert.equal(plumbingCheck.code, 0, plumbingCheck.stderr);
  assert.equal(JSON.parse(plumbingCheck.stdout).valid, true);
  const ledgerRecords = JSON.parse(readFileSync(ledgerPath, 'utf8')) as { prRef: string; patchId: string }[];
  assert.equal(ledgerRecords.find((r) => r.prRef === 'work:task-2')?.patchId, t2Verified.verdict.patchId);

  const openGhBin = makeFakeGhDir(fx.root, 'open-after-merge', 'svega/task-2', finalHeadSha, trunkSha);
  const openEnv = { ...fx.env, PATH: `${openGhBin}:${fx.env.PATH ?? ''}` };
  const landUnconfirmed = await fx.run(['work', 'land', 'task-2', '--merge'], { env: openEnv });
  assert.equal(landUnconfirmed.code, 1);
  assert.match(lastNonEmptyLine(landUnconfirmed.stdout), /^next: /);
  const storeStillVerified = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  assert.equal(storeStillVerified.items.find((i: { id: string }) => i.id === 'task-2').stage, 'review-passed');

  const mergedGhBin = makeFakeGhDir(fx.root, 'merged', 'svega/task-2', finalHeadSha, trunkSha);
  const mergedEnv = { ...fx.env, PATH: `${mergedGhBin}:${fx.env.PATH ?? ''}` };
  const landCheck = await fx.run(['work', 'land', 'task-2'], { env: mergedEnv });
  assert.equal(landCheck.code, 0, landCheck.stdout);
  assert.match(lastNonEmptyLine(landCheck.stdout), /^next: svega task merge task-2/);

  const landMerge = await fx.run(['work', 'land', 'task-2', '--merge'], { env: mergedEnv });
  assert.equal(landMerge.code, 0, `${landMerge.stdout}\n${landMerge.stderr}`);
  assert.match(lastNonEmptyLine(landMerge.stdout), /^next: /);

  const storeMerged = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const t2Merged = storeMerged.items.find((i: { id: string }) => i.id === 'task-2');
  assert.equal(t2Merged.stage, 'merged');
  assert.equal(t2Merged.landing.prNumber, 42);
  assert.equal(t2Merged.landing.source, 'github');
  assert.equal(t2Merged.landing.mergeCommitSha, '9'.repeat(40));
});

test('checks 12, 16, 17: vacuous gate rejected, gate loosening requires countersign, 3rd fail stops item', async (t) => {
  const fx = makeFixture(t, {
    'notes.txt': 'hello\n',
    'app.js': 'export const value = 1;\n',
    '.github/workflows/ci.yml': 'name: ci\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n',
  });
  const offlineEnv = envWithoutGh(fx.env, fx.root);

  await fx.run(['work', 'add', 'Docs only', '--change', '--owner', 'ana']);
  const s1 = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const wt1 = s1.items[0].binding.worktreeRoot;
  writeFileSync(join(wt1, 'notes.txt'), 'updated\n');
  fx.git(wt1, 'add', '.');
  fx.git(wt1, 'commit', '-m', 'update docs');

  const vacuousGate = await fx.run(['work', 'gate', 'task-1'], { env: offlineEnv });
  assert.equal(vacuousGate.code, 1);
  assert.match(vacuousGate.stdout, /Nothing exercised this change\./);

  await fx.run(['work', 'add', 'Weaken CI', '--change', '--owner', 'ana']);
  const probe2 = await fx.run([
    'work', 'repro', 'task-2', '--accept-passing-base', '--', process.execPath, '-e',
    "require('node:test')('keeps the export', () => require('node:assert').ok(require('node:fs').readFileSync('app.js', 'utf8').includes('export const value')));",
  ], { env: offlineEnv });
  assert.equal(probe2.code, 0, probe2.stderr);
  const s2 = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const wt2 = s2.items.find((i: { id: string }) => i.id === 'task-2').binding.worktreeRoot;
  writeFileSync(join(wt2, 'app.js'), 'export const value = 2;\n');
  writeFileSync(join(wt2, '.github/workflows/ci.yml'), 'name: ci\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo skipped\n');
  fx.git(wt2, 'add', '.');
  fx.git(wt2, 'commit', '-m', 'weaken ci');

  const g2 = await fx.run(['work', 'gate', 'task-2'], { env: offlineEnv });
  assert.equal(g2.code, 0, g2.stdout);

  const looseVerdict = await fx.run(['work', 'verdict', 'task-2', '--pass', '--by', 'ben', '--evidence', 'checked'], { env: offlineEnv });
  assert.notEqual(looseVerdict.code, 0);
  assert.match(looseVerdict.stderr, /svega pr approve-rule-change/);

  await fx.run(['work', 'add', 'Three strikes', '--change', '--owner', 'ana']);
  const probe3 = await fx.run([
    'work', 'repro', 'task-3', '--accept-passing-base', '--', process.execPath, '-e',
    "require('node:test')('keeps the export', () => require('node:assert').ok(require('node:fs').readFileSync('app.js', 'utf8').includes('export const value')));",
  ], { env: offlineEnv });
  assert.equal(probe3.code, 0, probe3.stderr);
  const s3 = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const wt3 = s3.items.find((i: { id: string }) => i.id === 'task-3').binding.worktreeRoot;
  writeFileSync(join(wt3, 'app.js'), 'export const value = 3;\n');
  fx.git(wt3, 'add', '.');
  fx.git(wt3, 'commit', '-m', 'attempt');

  for (let attempt = 1; attempt <= 3; attempt++) {
    const g = await fx.run(['work', 'gate', 'task-3'], { env: offlineEnv });
    assert.equal(g.code, 0, g.stdout);
    const v = await fx.run(
      ['work', 'verdict', 'task-3', '--fail', '--by', 'ben', '--evidence', `fail ${attempt}`, '--summary', `issue ${attempt}`],
      { env: offlineEnv },
    );
    assert.equal(v.code, 0, v.stderr);
  }
  const sAfter3 = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const t3 = sAfter3.items.find((i: { id: string }) => i.id === 'task-3');
  assert.equal(t3.stage, 'stopped');
  assert.equal(t3.stop.reason, 'retry-limit-reached');
});

test('task run-checks rejects unclassified custom checks and accepts a declared exercise', async (t) => {
  const fx = makeFixture(t, {
    'package.json': JSON.stringify({ name: 'exercise-fixture', type: 'module' }),
    'app.js': 'export const score = (count) => count + 1;\n',
  });
  const offlineEnv = envWithoutGh(fx.env, fx.root);
  const exerciseSource = `import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const { score } = await import(pathToFileURL(join(process.cwd(), 'app.js')).href);
assert.equal(score(3), 5);
`;
  const writePack = (id: string, check: Record<string, unknown>) => {
    const dir = join(fx.root, `${id}-pack`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'svega-pack.json'), JSON.stringify({
      version: 1,
      id,
      name: id,
      scope: 'project',
      checks: [check],
    }));
    if (id !== 'syntax-only') writeFileSync(join(dir, 'exercise.mjs'), exerciseSource);
    return dir;
  };
  const register = async (dir: string) => {
    const result = await fx.run(['pack', 'register', dir, '--trust'], { env: offlineEnv });
    assert.equal(result.code, 0, result.stderr);
  };

  await register(writePack('syntax-only', {
    id: 'custom-syntax',
    command: 'node --check app.js',
    parser: 'exit-code',
    tool: 'js-syntax',
  }));

  const addedResult = await fx.run([
    'task', 'add', 'Static syntax only', '--change', '--owner', 'ana', '--json',
  ], { env: offlineEnv });
  assert.equal(addedResult.code, 0, addedResult.stderr);
  const added = JSON.parse(addedResult.stdout) as {
    item: { id: string; binding: { worktreeRoot: string } };
  };
  const worktree = added.item.binding.worktreeRoot;
  writeFileSync(join(worktree, 'app.js'), 'export const score = (count) => count + 2;\n');
  fx.git(worktree, 'add', 'app.js');
  fx.git(worktree, 'commit', '-m', 'adjust score');

  const staticOnly = await fx.run(['task', 'run-checks', added.item.id, '--json'], { env: offlineEnv });
  assert.equal(staticOnly.code, 1, staticOnly.stdout);
  const staticOutcome = JSON.parse(staticOnly.stdout) as {
    outcome: { passed: boolean; reason?: string };
  };
  assert.equal(staticOutcome.outcome.passed, false);
  assert.match(staticOutcome.outcome.reason ?? '', /Nothing exercised this change/);
  const storeAfterStatic = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8')) as {
    items: { id: string; history: { to: string }[] }[];
  };
  const staticItem = storeAfterStatic.items.find((item) => item.id === added.item.id);
  assert.equal(staticItem?.history.some((entry) => entry.to === 'checks-passed'), false);

  await register(writePack('unclassified-exercise', {
    id: 'unclassified-score-exercise',
    command: 'node "${packDir}/exercise.mjs"',
    parser: 'exit-code',
  }));
  const unclassified = await fx.run(['task', 'run-checks', added.item.id, '--json'], { env: offlineEnv });
  assert.equal(unclassified.code, 1, unclassified.stdout);
  const unclassifiedOutcome = JSON.parse(unclassified.stdout) as {
    outcome: { passed: boolean; reason?: string };
  };
  assert.equal(unclassifiedOutcome.outcome.passed, false);
  assert.match(unclassifiedOutcome.outcome.reason ?? '', /Nothing exercised this change/);

  await register(writePack('declared-exercise', {
    id: 'declared-score-exercise',
    command: 'node "${packDir}/exercise.mjs"',
    parser: 'exit-code',
    evidence: 'exercise',
  }));
  const declared = await fx.run(['task', 'run-checks', added.item.id, '--json'], { env: offlineEnv });
  assert.equal(declared.code, 0, `${declared.stdout}\n${declared.stderr}`);
  const declaredOutcome = JSON.parse(declared.stdout) as {
    outcome: {
      passed: boolean;
      proof: { checks: { status: string; customCheckId?: string; evidence?: string; execution?: string }[] };
    };
    item: { stage: string };
  };
  assert.equal(declaredOutcome.outcome.passed, true);
  assert.equal(declaredOutcome.item.stage, 'checks-passed');
  assert.equal(declaredOutcome.outcome.proof.checks.some((check) =>
    check.customCheckId === 'declared-score-exercise' && check.status === 'pass' && check.evidence === 'exercise'
    && check.execution === 'success'), true);
});

test('task run-checks requires observed passing evidence from configured test modes', async (t) => {
  const fx = makeFixture(t, {
    'package.json': JSON.stringify({ name: 'configured-test-evidence-fixture', type: 'module' }),
    'calc.js': 'export const double = (value) => value * 2;\n',
    'behavior.test.mjs': `import assert from 'node:assert/strict';
import test from 'node:test';
import { double } from './calc.js';
test('double behavior', () => {
  assert.equal(double(3), 6);
});
test('unrelated skipped case', { skip: true }, () => {
  throw new Error('must not execute');
});
`,
    'report-text.mjs': `process.stdout.write(Buffer.from(process.argv[2], 'base64').toString('utf8'));
`,
    'skipped.test.mjs': `import test from 'node:test';
test('deliberately skipped behavioral assertion', { skip: true }, () => {
  throw new Error('must not execute');
});
`,
    'no-assertion.mjs': `import './calc.js';
`,
  });
  const offlineEnv = envWithoutGh(fx.env, fx.root);
  const packDir = join(fx.root, 'configured-tests-pack');
  mkdirSync(packDir, { recursive: true });
  const reported = (output: string) => ({
    command: `node report-text.mjs ${Buffer.from(output, 'utf8').toString('base64')}`,
  });
  const malformedReporterCases: Readonly<Record<string, string>> = {
    tapPartial: 'TAP version 13\n# tests 1\n# pass 1\n',
    tapBare: '# pass 1\n',
    tapConflict: 'TAP version 13\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 0\n',
    tapCountsOnly: 'TAP version 13\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n',
    tapUnframedCounts: '# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n',
    tapMalformedTail: 'TAP version 13\n# Subtest: behavioral case\nok 1 - behavioral case\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# fail -1\n',
    jestPartial: 'Tests:       1 passed\n',
    jestConflict: 'Tests:       2 passed, 1 total\n',
    jestFailureThenSuccess: 'Tests:       1 passed, 1 total\nTests:       1 failed, 1 total\n',
    vitestPartial: '      Tests  1 passed\n',
    vitestConflict: '      Tests  1 passed | 1 skipped (1)\n',
  };
  writeFileSync(join(packDir, 'svega-pack.json'), JSON.stringify({
    version: 1,
    id: 'configured-test-evidence',
    name: 'configured-test-evidence',
    scope: 'project',
    tests: {
      onlySkipped: { command: 'node --test skipped.test.mjs' },
      syntax: { command: 'node --check calc.js' },
      noAssertion: { command: 'node --test no-assertion.mjs' },
      behavioral: { command: 'node --test behavior.test.mjs' },
      spec: { command: 'node --test --test-reporter=spec behavior.test.mjs' },
      ...Object.fromEntries(Object.entries(malformedReporterCases).map(([mode, output]) => [mode, reported(output)])),
    },
  }));
  const registered = await fx.run(['pack', 'register', packDir, '--trust'], { env: offlineEnv });
  assert.equal(registered.code, 0, registered.stderr);

  const addedResult = await fx.run([
    'task', 'add', 'Configured test evidence', '--change', '--owner', 'ana', '--json',
  ], { env: offlineEnv });
  assert.equal(addedResult.code, 0, addedResult.stderr);
  const added = JSON.parse(addedResult.stdout) as {
    item: { id: string; binding: { worktreeRoot: string } };
  };
  const worktree = added.item.binding.worktreeRoot;
  writeFileSync(join(worktree, 'calc.js'), 'export const double = (value) => value + value;\n');
  fx.git(worktree, 'add', 'calc.js');
  fx.git(worktree, 'commit', '-m', 'adjust doubling implementation');

  const persistedStage = () => {
    const store = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8')) as {
      items: { id: string; stage: string }[];
    };
    return store.items.find((item) => item.id === added.item.id)?.stage;
  };
  const runMode = async (mode: string) => {
    const result = await fx.run(['task', 'run-checks', added.item.id, '--test-mode', mode, '--json'], { env: offlineEnv });
    const outcome = JSON.parse(result.stdout) as {
      item: { stage: string };
      outcome: {
        passed: boolean;
        reason?: string;
        proof?: { testExecution?: unknown };
      };
    };
    return { ...result, outcome, stage: persistedStage() };
  };

  for (const mode of ['onlySkipped', 'syntax', 'noAssertion', ...Object.keys(malformedReporterCases)]) {
    const result = await runMode(mode);
    assert.equal(result.code, 1, `${mode}: ${result.stdout}\n${result.stderr}`);
    assert.equal(result.outcome.item.stage, 'in-progress', mode);
    assert.equal(result.stage, 'in-progress', mode);
  }

  const behavioral = await runMode('behavioral');
  assert.equal(behavioral.code, 0, `${behavioral.stdout}\n${behavioral.stderr}`);
  assert.equal(behavioral.outcome.item.stage, 'checks-passed');
  assert.equal(behavioral.stage, 'checks-passed');
  assert.deepEqual(behavioral.outcome.outcome.proof?.testExecution, {
    status: 'success', format: 'tap', total: 2, passed: 1, failed: 0, skipped: 1, cancelled: 0,
  });

  const spec = await runMode('spec');
  assert.equal(spec.code, 0, `${spec.stdout}\n${spec.stderr}`);
  assert.equal(spec.outcome.item.stage, 'checks-passed');
  assert.equal(spec.stage, 'checks-passed');
  assert.deepEqual(spec.outcome.outcome.proof?.testExecution, {
    status: 'success', format: 'node-spec', total: 2, passed: 1, failed: 0, skipped: 1, cancelled: 0,
  });

  const standaloneSkipped = await fx.run(['test', '--mode', 'onlySkipped', '--json'], { env: offlineEnv });
  assert.equal(standaloneSkipped.code, 0, standaloneSkipped.stderr);
  const skippedReport = JSON.parse(standaloneSkipped.stdout) as { exitCode: number; execution?: { status?: string } };
  assert.equal(skippedReport.exitCode, 0);
  assert.equal(skippedReport.execution?.status, 'skipped');

  const standaloneSyntax = await fx.run(['test', '--mode', 'syntax', '--json'], { env: offlineEnv });
  assert.equal(standaloneSyntax.code, 0, standaloneSyntax.stderr);
  const syntaxReport = JSON.parse(standaloneSyntax.stdout) as { exitCode: number; execution?: { status?: string } };
  assert.equal(syntaxReport.exitCode, 0);
  assert.equal(syntaxReport.execution?.status, 'unknown');

  const standaloneSpec = await fx.run(['test', '--mode', 'spec', '--json'], { env: offlineEnv });
  assert.equal(standaloneSpec.code, 0, standaloneSpec.stderr);
  const specReport = JSON.parse(standaloneSpec.stdout) as { exitCode: number; execution?: { status?: string; format?: string } };
  assert.equal(specReport.exitCode, 0);
  assert.equal(specReport.execution?.status, 'success');
  assert.equal(specReport.execution?.format, 'node-spec');
});

test('task run-checks refuses a failing exercise hidden by diff-files ratcheting', async (t) => {
  const fx = makeFixture(t, {
    'package.json': JSON.stringify({ name: 'ratcheted-exercise-fixture', type: 'module' }),
    'app.js': 'export const score = (count) => count + 1;\n',
  });
  const offlineEnv = envWithoutGh(fx.env, fx.root);
  const packDir = join(fx.root, 'failing-exercise-pack');
  mkdirSync(packDir, { recursive: true });
  writeFileSync(join(packDir, 'behavior.mjs'), `import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const { score } = await import(pathToFileURL(join(process.cwd(), 'app.js')).href);
assert.equal(score(3), 99);
`);
  writeFileSync(join(packDir, 'svega-pack.json'), JSON.stringify({
    version: 1,
    id: 'failing-exercise',
    name: 'failing-exercise',
    scope: 'project',
    checks: [{
      id: 'failing-score-exercise',
      command: 'node "${packDir}/behavior.mjs"',
      parser: 'exit-code',
      evidence: 'exercise',
      ratchetMode: 'diff-files',
    }],
  }));
  const registered = await fx.run(['pack', 'register', packDir, '--trust'], { env: offlineEnv });
  assert.equal(registered.code, 0, registered.stderr);

  const base = fx.git(fx.repo, 'rev-parse', 'HEAD');
  const addedResult = await fx.run([
    'task', 'add', 'Ratcheted failing exercise', '--change', '--owner', 'ana', '--json',
  ], { env: offlineEnv });
  assert.equal(addedResult.code, 0, addedResult.stderr);
  const added = JSON.parse(addedResult.stdout) as {
    item: { id: string; binding: { worktreeRoot: string } };
  };
  const worktree = added.item.binding.worktreeRoot;
  writeFileSync(join(worktree, 'app.js'), 'export const score = (count) => count + 2;\n');
  fx.git(worktree, 'add', 'app.js');
  fx.git(worktree, 'commit', '-m', 'adjust score');

  const check = await fx.run(['check', '--base', base, '--json'], { cwd: worktree, env: offlineEnv });
  assert.equal(check.code, 0, `${check.stdout}\n${check.stderr}`);
  const report = JSON.parse(check.stdout) as {
    checks: {
      customCheckId?: string;
      status: string;
      execution?: string;
      suppressedBaselineCount: number;
    }[];
  };
  const failingCheck = report.checks.find((entry) => entry.customCheckId === 'failing-score-exercise');
  assert.equal(failingCheck?.status, 'pass');
  assert.equal(failingCheck?.execution, 'failure');
  assert.equal(failingCheck?.suppressedBaselineCount, 1);

  const run = await fx.run(['task', 'run-checks', added.item.id, '--json'], { env: offlineEnv });
  assert.equal(run.code, 1, `${run.stdout}\n${run.stderr}`);
  const outcome = JSON.parse(run.stdout) as {
    outcome: { passed: boolean; reason?: string };
    item: { stage: string };
  };
  assert.equal(outcome.outcome.passed, false);
  assert.match(outcome.outcome.reason ?? '', /Nothing exercised this change/);
  assert.equal(outcome.item.stage, 'in-progress');
  const store = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8')) as {
    items: { id: string; stage: string; history: { to: string }[] }[];
  };
  const item = store.items.find((entry) => entry.id === added.item.id);
  assert.equal(item?.stage, 'in-progress');
  assert.equal(item?.history.some((entry) => entry.to === 'checks-passed'), false);
});

test('checks 23 & 24: shared across worktrees with clean git status, and 20 parallel work adds', async (t) => {
  const fx = makeFixture(t);
  const offlineEnv = envWithoutGh(fx.env, fx.root);

  const peer = join(fx.root, 'peer-worktree');
  fx.git(fx.repo, 'worktree', 'add', '-b', 'peer-branch', peer, 'main');

  const addInMain = await fx.run(['work', 'add', 'Shared item', '--change', '--owner', 'ana'], { cwd: fx.repo, env: offlineEnv });
  assert.equal(addInMain.code, 0, addInMain.stderr);

  const statusInPeer = await fx.run(['work', 'status', '--json'], { cwd: peer, env: offlineEnv });
  assert.equal(statusInPeer.code, 0, statusInPeer.stderr);
  const peerData = JSON.parse(statusInPeer.stdout) as { items: { id: string; title: string }[] };
  assert.equal(peerData.items.some((i) => i.id === 'task-1' && i.title === 'Shared item'), true);

  assert.equal(fx.git(fx.repo, 'status', '--porcelain'), '');
  assert.equal(fx.git(peer, 'status', '--porcelain'), '');

  const parallelAdds = await Promise.all(
    Array.from({ length: 20 }, (_, index) =>
      fx.run(['work', 'add', `Parallel ${index + 1}`, '--change', '--owner', 'ana'], { cwd: fx.repo, env: offlineEnv }),
    ),
  );
  for (const res of parallelAdds) {
    assert.equal(res.code, 0, `parallel add failed: ${res.stderr}`);
  }
  const store = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8')) as {
    nextSeq: number;
    items: { id: string }[];
  };
  assert.equal(store.items.length, 21);
  assert.equal(new Set(store.items.map((i) => i.id)).size, 21);
  assert.equal(store.nextSeq, 22);
});

test('external worktree binding, custom branch, duplicate branch refusal, and detached HEAD refusal', async (t) => {
  const fx = makeFixture(t);
  const offlineEnv = envWithoutGh(fx.env, fx.root);

  const extWt = join(fx.root, 'ext-wt');
  fx.git(fx.repo, 'worktree', 'add', '-b', 'feat/ext', extWt, 'main');

  const addedExt = await fx.run(['work', 'add', 'External work', '--change', '--worktree', extWt, '--owner', 'ana'], { env: offlineEnv });
  assert.equal(addedExt.code, 0, addedExt.stderr);
  assert.match(addedExt.stdout, /Created task-1  External work \(change\)/);
  assert.match(addedExt.stdout, /Branch  feat\/ext/);

  const dupBranch = await fx.run(['work', 'add', 'Dup branch', '--change', '--branch', 'feat/ext', '--owner', 'ana'], { env: offlineEnv });
  assert.notEqual(dupBranch.code, 0);
  assert.match(dupBranch.stderr, /Branch feat\/ext is bound to task-1\./);

  const customBranch = await fx.run(['work', 'add', 'Custom branch', '--change', '--branch', 'feat/custom', '--owner', 'ana'], { env: offlineEnv });
  assert.equal(customBranch.code, 0, customBranch.stderr);
  assert.match(customBranch.stdout, /Created task-2  Custom branch \(change\)/);
  assert.match(customBranch.stdout, /Branch  feat\/custom/);

  const detachedWt = join(fx.root, 'detached-wt');
  fx.git(fx.repo, 'worktree', 'add', '--detach', detachedWt, 'main');
  const detachedRes = await fx.run(['work', 'add', 'Detached', '--change', '--worktree', detachedWt, '--owner', 'ana'], { env: offlineEnv });
  assert.notEqual(detachedRes.code, 0);
  assert.match(detachedRes.stderr, /must be checked out on a branch/);
});

test('edge cases: repro modifying tracked files refused without revert, status surfaces open work, non-git repo refused', async (t) => {
  const fx = makeFixture(t, { 'tracked.txt': 'original\n' });
  const offlineEnv = envWithoutGh(fx.env, fx.root);

  const outside = join(fx.root, 'outside');
  mkdirSync(outside);
  const outsideRes = await fx.run(['work', 'status'], { cwd: outside, env: offlineEnv });
  assert.notEqual(outsideRes.code, 0);
  assert.match(outsideRes.stderr, /Run svega task inside a Git repository\./);

  await fx.run(['work', 'add', 'Dirty repro', '--bug', '--owner', 'ana'], { env: offlineEnv });
  const dirtyRepro = await fx.run([
    'work', 'repro', 'task-1', '--', process.execPath, '-e',
    "require('node:fs').writeFileSync('tracked.txt', 'mutated\\n'); process.exit(2);",
  ], { env: offlineEnv });
  assert.equal(dirtyRepro.code, 1);
  assert.match(dirtyRepro.stdout, /The base command modified tracked files: tracked\.txt/);
  assert.match(lastNonEmptyLine(dirtyRepro.stdout), /^next: /);

  const store = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const wt = store.items[0].binding.worktreeRoot;
  assert.equal(store.items[0].stage, 'created');
  assert.equal(readFileSync(join(wt, 'tracked.txt'), 'utf8'), 'mutated\n');

  const statusRes = await fx.run(['status'], { env: offlineEnv });
  assert.equal(statusRes.code, 0, statusRes.stderr);
  assert.match(statusRes.stdout, /Open task  task-1  Dirty repro · Created/);
});

test('multi-repo work add isolates worktree paths per repo and detached worktree refuses symlink escape with exit 2', async (t) => {
  const fx1 = makeFixture(t);
  const offlineEnv = envWithoutGh(fx1.env, fx1.root);

  const repo2 = join(fx1.root, 'repo-two');
  mkdirSync(repo2, { recursive: true });
  const git2 = (...args: string[]) => execFileSync('git', args, { cwd: repo2, stdio: 'pipe', encoding: 'utf8' });
  git2('init', '-b', 'main');
  git2('config', 'user.email', 'test@example.com');
  git2('config', 'user.name', 'Test User');
  writeFileSync(join(repo2, 'app.js'), 'export const two = 2;\n');
  git2('add', '.');
  git2('commit', '-m', 'init repo two');

  const add1 = await fx1.run(['work', 'add', 'Repo 1 item', '--bug', '--owner', 'ana', '--json'], { env: offlineEnv });
  assert.equal(add1.code, 0, add1.stderr);
  const add2 = await fx1.run(['work', 'add', 'Repo 2 item', '--bug', '--owner', 'ana', '--json'], { cwd: repo2, env: offlineEnv });
  assert.equal(add2.code, 0, add2.stderr);

  const item1 = JSON.parse(add1.stdout).item;
  const item2 = JSON.parse(add2.stdout).item;
  assert.equal(item1.id, 'task-1');
  assert.equal(item2.id, 'task-1');
  assert.notEqual(item1.binding.worktreeRoot, item2.binding.worktreeRoot);

  const wt1 = item1.binding.worktreeRoot as string;
  writeFileSync(join(wt1, 'dirty.txt'), 'dirty\n');
  const outside = join(fx1.root, 'outside-cache');
  mkdirSync(outside, { recursive: true });
  const repoCacheWorktrees = join(dirname(fx1.stateDir()), 'worktrees');
  rmSync(repoCacheWorktrees, { recursive: true, force: true });
  const extWt = join(fx1.root, 'ext-wt-sec');
  fx1.git(fx1.repo, 'worktree', 'add', '-b', 'feat/sec', extWt, 'main');
  writeFileSync(join(extWt, 'dirty.txt'), 'dirty\n');
  const addExt = await fx1.run(
    ['work', 'add', 'Escape check', '--bug', '--owner', 'ana', '--worktree', extWt, '--json'],
    { env: offlineEnv },
  );
  assert.equal(addExt.code, 0, addExt.stderr);
  const extId = JSON.parse(addExt.stdout).item.id as string;
  symlinkSync(outside, repoCacheWorktrees);

  const escaped = await fx1.run(
    ['work', 'repro', extId, '--', process.execPath, '-e', 'process.exit(2)'],
    { env: offlineEnv },
  );
  assert.equal(escaped.code, 2, `expected exit 2, got ${escaped.code}: ${escaped.stdout} ${escaped.stderr}`);
  assert.match(`${escaped.stdout}\n${escaped.stderr}`, /outside the cache root/i);
});

test('canonical task lifecycle: add, reproduce, run-checks, record-review, check-merge --stacked, merge --stacked refusal, merge, and offline merge', async (t) => {
  const fx = makeFixture(t, { 'search.js': 'export const empty = null;\n' });
  const offlineEnv = envWithoutGh(fx.env, fx.root);

  const add = await fx.run([
    'task', 'add', 'Fix empty search results', '--bug', '--expected-result', 'returns empty state', '--owner', 'implementer',
  ], { env: offlineEnv });
  assert.equal(add.code, 0, add.stderr);
  assert.match(add.stdout, /Created task-1  Fix empty search results \(bug\)/);
  assert.match(add.stdout, /Branch  svega\/task-1/);

  const repro = await fx.run([
    'task', 'reproduce', 'task-1', '--', process.execPath, '-e',
    "const fs = require('node:fs'); process.exit(fs.readFileSync('search.js', 'utf8').includes('[]') ? 0 : 1);",
  ], { env: offlineEnv });
  assert.equal(repro.code, 0, repro.stderr);
  assert.match(repro.stdout, /task-1  Fix empty search results · Bug reproduced/);

  const store1 = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const wt = store1.items[0].binding.worktreeRoot as string;
  writeFileSync(join(wt, 'search.js'), 'export const empty = [];\n');
  fx.git(wt, 'add', '.');
  fx.git(wt, 'commit', '-m', 'fix empty search');
  const headSha = fx.git(wt, 'rev-parse', 'HEAD');
  const trunkSha = fx.git(fx.repo, 'rev-parse', 'main');

  const checks = await fx.run(['task', 'run-checks', 'task-1'], { env: offlineEnv });
  assert.equal(checks.code, 0, `${checks.stdout}\n${checks.stderr}`);
  assert.match(checks.stdout, /task-1  Fix empty search results · Checks passed/);

  const review = await fx.run([
    'task', 'record-review', 'task-1', '--pass-with-notes', '--by', 'reviewer',
    '--evidence', 'node check passed', '--summary', 'Verified empty array',
  ], { env: offlineEnv });
  assert.equal(review.code, 0, review.stderr);
  assert.match(review.stdout, /task-1  Fix empty search results · Independent review passed/);

  const mergedGhBin = makeFakeGhDir(fx.root, 'merged', 'svega/task-1', headSha, trunkSha);
  const ghEnv = { ...fx.env, PATH: `${mergedGhBin}:${fx.env.PATH ?? ''}` };

  const stackedPreview = await fx.run(['task', 'check-merge', 'task-1', '--stacked'], { env: ghEnv });
  assert.equal(stackedPreview.code, 0, `${stackedPreview.stdout}\n${stackedPreview.stderr}`);
  assert.match(stackedPreview.stdout, /Review valid for dependent PR/);
  assert.equal(existsSync(join(mergedGhBin, 'merged.flag')), false);

  const stackedMergeRefused = await fx.run(['task', 'merge', 'task-1', '--stacked'], { env: ghEnv });
  assert.equal(stackedMergeRefused.code, 1);
  assert.match(stackedMergeRefused.stderr, /svega task check-merge task-1 --stacked/);
  assert.equal(existsSync(join(mergedGhBin, 'merged.flag')), false);

  const fullPreview = await fx.run(['task', 'check-merge', 'task-1'], { env: ghEnv });
  assert.equal(fullPreview.code, 0, fullPreview.stdout);
  assert.match(lastNonEmptyLine(fullPreview.stdout), /^next: svega task merge task-1/);
  assert.equal(existsSync(join(mergedGhBin, 'merged.flag')), false);

  const merged = await fx.run(['task', 'merge', 'task-1'], { env: ghEnv });
  assert.equal(merged.code, 0, `${merged.stdout}\n${merged.stderr}`);
  assert.equal(existsSync(join(mergedGhBin, 'merged.flag')), true);

  const add2 = await fx.run(['task', 'add', 'Offline change', '--change', '--owner', 'implementer'], { env: offlineEnv });
  assert.equal(add2.code, 0, add2.stderr);
  const probe2 = await fx.run([
    'task', 'reproduce', 'task-2', '--accept-passing-base', '--', process.execPath, '-e',
    "require('node:test')('keeps the export', () => require('node:assert').ok(require('node:fs').readFileSync('search.js', 'utf8').includes('export const empty')));",
  ], { env: offlineEnv });
  assert.equal(probe2.code, 0, probe2.stderr);
  const store2 = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const wt2 = store2.items.find((i: { id: string }) => i.id === 'task-2').binding.worktreeRoot as string;
  writeFileSync(join(wt2, 'search.js'), 'export const empty = [];\nexport const ok = true;\n');
  fx.git(wt2, 'add', '.');
  fx.git(wt2, 'commit', '-m', 'offline change');
  assert.equal((await fx.run(['task', 'run-checks', 'task-2'], { env: offlineEnv })).code, 0);
  assert.equal((await fx.run(['task', 'record-review', 'task-2', '--pass', '--by', 'reviewer', '--evidence', 'ok'], { env: offlineEnv })).code, 0);

  fx.git(fx.repo, 'merge', '--ff-only', 'svega/task-2');
  const offlineMergeStatus = await fx.run(['task', 'status'], { env: offlineEnv });
  assert.equal(offlineMergeStatus.code, 0, offlineMergeStatus.stderr);
  assert.match(offlineMergeStatus.stdout, /task-2 Independent review passed → Commit included in target/);
  assert.equal(offlineMergeStatus.stdout.includes('PR #0'), false);
});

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

test('published v0.1 aliases keep working including land merge stack-handoff default without remote side effects', async (t) => {
  const fx = makeFixture(t, { 'app.js': 'export const value = 1;\n' });
  const branch = 'feat/stacked';
  fx.git(fx.repo, 'checkout', '-q', '-b', branch);
  writeFileSync(join(fx.repo, 'app.js'), 'export const value = 2;\n');
  fx.git(fx.repo, 'add', '.');
  fx.git(fx.repo, 'commit', '-q', '-m', 'change value');
  const headSha = fx.git(fx.repo, 'rev-parse', 'HEAD');
  const trunkSha = fx.git(fx.repo, 'rev-parse', 'main');

  const rec = await fx.run([
    'verdict', 'record', '--pr', '42', '--owner', 'ana', '--verifier', 'ben',
    '--decision', 'pass', '--summary', 'looks good', '--evidence', 'ran node', '--base', 'main', '--head', 'HEAD',
  ]);
  assert.equal(rec.code, 0, rec.stderr);

  const ghBin = makeFakeGhDir(fx.root, 'merged', branch, headSha, trunkSha);
  const ghEnv = { ...fx.env, PATH: `${ghBin}:${fx.env.PATH ?? ''}` };

  const legacyLandMerge = await fx.run(['land', 'merge', '--pr', '42', '--base', 'main', '--head', 'HEAD', '--trunk', 'main'], { env: ghEnv });
  assert.equal(legacyLandMerge.code, 0, `${legacyLandMerge.stdout}\n${legacyLandMerge.stderr}`);
  assert.equal(existsSync(join(ghBin, 'merged.flag')), false, 'legacy land merge without --mode must default to stack handoff and never call gh pr merge');

  const prStackedMerge = await fx.run(['pr', 'merge', '--pr', '42', '--stacked', '--base', 'main', '--head', 'HEAD', '--trunk', 'main'], { env: ghEnv });
  assert.equal(prStackedMerge.code, 1);
  assert.match(prStackedMerge.stderr, /svega pr check-merge --pr 42 --stacked/);
  assert.equal(existsSync(join(ghBin, 'merged.flag')), false);

  for (const aliasArgs of [
    ['pack', 'list'],
    ['rules', 'list'],
    ['fleet', 'summary'],
    ['parallel-tasks', 'summary'],
    ['verdict', 'list'],
    ['pr', 'list-reviews'],
    ['evolve', 'audit-prose'],
    ['pack', 'find-covered-instructions'],
    ['rules', 'find-covered-instructions'],
    ['scout', '--lens', 'tech-debt', '--dry-run'],
    ['suggest-tasks', '--source', 'maintenance', '--dry-run'],
    ['ticket-harvester', '--dry-run'],
    ['impact-scout', '--dry-run'],
    ['digest'],
    ['run-summary'],
    ['log'],
    ['check-history'],
    ['orchestrators', 'list'],
    ['worker-tools', 'list'],
    ['scope', 'show'],
    ['repositories', 'show'],
    ['extend', 'list'],
    ['extensions', 'list'],
  ]) {
    const res = await fx.run(aliasArgs);
    assert.equal(res.code, 0, `${aliasArgs.join(' ')} failed: ${res.stderr}`);
  }
});

test('task run-checks counts a base command as exercise only when it shows executed behavior', async (t) => {
  const fx = makeFixture(t, {
    'package.json': JSON.stringify({ name: 'repro-evidence-fixture', type: 'module' }),
    'app.js': 'export const score = (count) => count + 1;\n',
    'pass.test.mjs': `import test from 'node:test';
import './app.js';
test('GET /score answers', () => {});
`,
    'skip.test.mjs': `import test from 'node:test';
test('score', { skip: true }, () => {});
`,
    'empty.test.mjs': "import './app.js';\n",
    'fix.test.mjs': `import assert from 'node:assert/strict';
import test from 'node:test';
import { score } from './app.js';
test('score adds two', () => {
  assert.equal(score(3), 5);
});
`,
  });
  const offlineEnv = envWithoutGh(fx.env, fx.root);
  const node = process.execPath;

  const runScenario = async (kind: '--bug' | '--change', command: readonly string[]) => {
    const added = await fx.run(['task', 'add', command.join(' '), kind, '--owner', 'ana', '--json'], { env: offlineEnv });
    assert.equal(added.code, 0, added.stderr);
    const { item } = JSON.parse(added.stdout) as { item: { id: string; binding: { worktreeRoot: string } } };
    const accept = kind === '--change' ? ['--accept-passing-base'] : [];
    const reproduced = await fx.run(['task', 'reproduce', item.id, ...accept, '--', ...command], { env: offlineEnv });
    assert.equal(reproduced.code, 0, `${reproduced.stdout}\n${reproduced.stderr}`);
    writeFileSync(join(item.binding.worktreeRoot, 'app.js'), 'export const score = (count) => count + 2;\n');
    fx.git(item.binding.worktreeRoot, 'add', 'app.js');
    fx.git(item.binding.worktreeRoot, 'commit', '-m', 'adjust score');
    const checked = await fx.run(['task', 'run-checks', item.id, '--json'], { env: offlineEnv });
    const report = JSON.parse(checked.stdout) as { item: { stage: string }; outcome: { reason?: string } };
    return { code: checked.code, stage: report.item.stage, reason: report.outcome.reason ?? '' };
  };

  for (const command of [
    [node, '--check', 'app.js'],
    ['/bin/sh', '-c', `'${node}' --check app.js`],
    [node, '--test', 'skip.test.mjs'],
    [node, 'skip.test.mjs'],
    [node, '--test', 'empty.test.mjs'],
    [node, '--test', '--test-reporter=dot', 'pass.test.mjs'],
  ]) {
    const result = await runScenario('--change', command);
    assert.equal(result.code, 1, command.join(' '));
    assert.equal(result.stage, 'in-progress', command.join(' '));
    assert.match(result.reason, /Nothing exercised this change/, command.join(' '));
  }

  for (const [kind, command] of [
    ['--change', [node, '--test', 'pass.test.mjs']],
    ['--bug', [node, '--test', 'fix.test.mjs']],
  ] as const) {
    const result = await runScenario(kind, command);
    assert.equal(result.code, 0, `${command.join(' ')}: ${result.reason}`);
    assert.equal(result.stage, 'checks-passed');
  }
});

test('task run-checks needs a test report before a passing-base command can cover a code change', async (t) => {
  const fx = makeFixture(t, {
    'README.md': '# Fixture\n',
    'app.js': 'export const value = 1;\n',
  });
  const offlineEnv = envWithoutGh(fx.env, fx.root);
  const runScenario = async (kind: '--bug' | '--change', file: string, contents: string, script: string) => {
    const added = await fx.run(['task', 'add', `Update ${file} ${kind.slice(2)}`, kind, '--owner', 'ana', '--json'], { env: offlineEnv });
    assert.equal(added.code, 0, added.stderr);
    const { item } = JSON.parse(added.stdout) as { item: { id: string; binding: { worktreeRoot: string } } };
    const accept = kind === '--change' ? ['--accept-passing-base'] : [];
    const reproduced = await fx.run(['task', 'reproduce', item.id, ...accept, '--', process.execPath, '-e', script], { env: offlineEnv });
    assert.equal(reproduced.code, 0, `${reproduced.stdout}\n${reproduced.stderr}`);
    writeFileSync(join(item.binding.worktreeRoot, file), contents);
    fx.git(item.binding.worktreeRoot, 'add', file);
    fx.git(item.binding.worktreeRoot, 'commit', '-m', 'update');
    const checked = await fx.run(['task', 'run-checks', item.id, '--json'], { env: offlineEnv });
    const report = JSON.parse(checked.stdout) as { item: { stage: string }; outcome: { reason?: string } };
    return { stage: report.item.stage, reason: report.outcome.reason ?? '' };
  };

  const silent = await runScenario('--change', 'app.js', 'export const value = 2;\n', 'process.exit(0)');
  assert.equal(silent.stage, 'in-progress');
  assert.match(silent.reason, /Nothing exercised this change/);

  const docs = await runScenario('--change', 'README.md', '# Fixture guide\n',
    "process.exit(require('node:fs').readFileSync('README.md', 'utf8').startsWith('# ') ? 0 : 1)");
  assert.equal(docs.stage, 'checks-passed', docs.reason);

  const fixed = await runScenario('--bug', 'app.js', 'export const value = 3;\n',
    "process.exit(require('node:fs').readFileSync('app.js', 'utf8').includes('= 3') ? 0 : 1)");
  assert.equal(fixed.stage, 'checks-passed', fixed.reason);
});

test('task run-checks counts a declared static validator only for documentation-only changes', async (t) => {
  const fx = makeFixture(t, {
    'README.md': '# Fixture\n',
    'notes.txt': 'notes\n',
    'AGENTS.md': '# Rules\n',
    'app.js': '#!/usr/bin/env node\nexport const value = 1;\n',
  });
  const offlineEnv = envWithoutGh(fx.env, fx.root);
  const packDir = join(fx.root, 'docs-validator-pack');
  mkdirSync(packDir, { recursive: true });
  writeFileSync(join(packDir, 'heading.mjs'), `import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
assert.ok(readFileSync('README.md', 'utf8').startsWith('#'));
`);
  writeFileSync(join(packDir, 'svega-pack.json'), JSON.stringify({
    version: 1,
    id: 'docs-validator',
    name: 'docs-validator',
    scope: 'project',
    checks: [{ id: 'readme-heading', command: 'node "${packDir}/heading.mjs"', parser: 'exit-code', evidence: 'static' }],
  }));
  const registered = await fx.run(['pack', 'register', packDir, '--trust'], { env: offlineEnv });
  assert.equal(registered.code, 0, registered.stderr);

  const runScenario = async (title: string, change: (worktree: string) => void) => {
    const added = await fx.run(['task', 'add', title, '--change', '--owner', 'ana', '--json'], { env: offlineEnv });
    assert.equal(added.code, 0, added.stderr);
    const { item } = JSON.parse(added.stdout) as { item: { id: string; binding: { worktreeRoot: string } } };
    change(item.binding.worktreeRoot);
    fx.git(item.binding.worktreeRoot, 'add', '--all');
    fx.git(item.binding.worktreeRoot, 'commit', '--allow-empty', '-m', title);
    const checked = await fx.run(['task', 'run-checks', item.id, '--json'], { env: offlineEnv });
    const report = JSON.parse(checked.stdout) as { item: { stage: string }; outcome: { reason?: string } };
    return { stage: report.item.stage, reason: report.outcome.reason ?? '' };
  };
  const edit = (...files: readonly string[]) => (worktree: string) => {
    for (const file of files) {
      writeFileSync(join(worktree, file), file.endsWith('.js') ? 'export const value = 2;\n' : '# Updated\n');
    }
  };

  const readme = await runScenario('Readme only', edit('README.md'));
  assert.equal(readme.stage, 'checks-passed', readme.reason);

  for (const [title, change] of [
    ['Plain notes', edit('notes.txt')],
    ['Agent rules', edit('AGENTS.md')],
    ['Code only', edit('app.js')],
    ['Mixed paths', edit('README.md', 'app.js')],
    ['Code renamed to readme', (worktree: string) => { fx.git(worktree, 'mv', '-f', 'app.js', 'README.md'); }],
    ['Empty change', edit()],
  ] as const) {
    const result = await runScenario(title, change);
    assert.equal(result.stage, 'in-progress', title);
    assert.match(result.reason, /Nothing exercised this change/, title);
  }
});

test('task run-checks does not count a replayed empty Node entry as an executed test', async (t) => {
  const fx = makeFixture(t, {
    'package.json': JSON.stringify({ name: 'replayed-load-fixture', type: 'module' }),
    'app.js': 'export const value = 1;\n',
    'checks/load': 'export {};\n',
    'route.test.mjs': "import test from 'node:test';\nimport './app.js';\ntest('/health', () => {});\n",
  });
  const offlineEnv = envWithoutGh(fx.env, fx.root);

  const runScenario = async (reporter: string, entry: string, isolated: boolean) => {
    const title = `${reporter} ${entry} isolated=${isolated}`;
    const added = await fx.run(['task', 'add', title, '--change', '--owner', 'ana', '--json'], { env: offlineEnv });
    assert.equal(added.code, 0, added.stderr);
    const { item } = JSON.parse(added.stdout) as { item: { id: string; binding: { worktreeRoot: string } } };
    const worktree = item.binding.worktreeRoot;
    const commitChange = () => {
      writeFileSync(join(worktree, 'app.js'), 'export const value = 2;\n');
      fx.git(worktree, 'add', 'app.js');
      fx.git(worktree, 'commit', '-m', 'update value');
    };
    if (isolated) commitChange();
    const command = [process.execPath, '--test', `--test-reporter=${reporter}`, entry];
    const reproduced = await fx.run(['task', 'reproduce', item.id, '--accept-passing-base', '--json', '--', ...command], { env: offlineEnv });
    assert.equal(reproduced.code, 0, `${reproduced.stdout}\n${reproduced.stderr}`);
    const { item: based } = JSON.parse(reproduced.stdout) as { item: { repro: { isolated: boolean } } };
    assert.equal(based.repro.isolated, isolated, title);
    if (!isolated) commitChange();
    const worktrees = fx.git(fx.repo, 'worktree', 'list', '--porcelain');

    const checked = await fx.run(['task', 'run-checks', item.id, '--json'], { env: offlineEnv });

    assert.equal(fx.git(worktree, 'status', '--porcelain', '--untracked-files=all'), '', title);
    assert.equal(fx.git(fx.repo, 'worktree', 'list', '--porcelain'), worktrees, title);
    const report = JSON.parse(checked.stdout) as { item: { stage: string }; outcome: { reason?: string } };
    return { title, code: checked.code, stage: report.item.stage, reason: report.outcome.reason ?? '' };
  };

  for (const isolated of [false, true]) {
    for (const reporter of ['tap', 'spec']) {
      const empty = await runScenario(reporter, 'checks/load', isolated);
      assert.equal(empty.code, 1, empty.title);
      assert.equal(empty.stage, 'in-progress', empty.title);
      assert.match(empty.reason, /Nothing exercised this change/, empty.title);

      const route = await runScenario(reporter, 'route.test.mjs', isolated);
      assert.equal(route.code, 0, `${route.title}: ${route.reason}`);
      assert.equal(route.stage, 'checks-passed', route.title);
    }
  }
});
