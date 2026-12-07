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

test('checks 1 & 25: work has no --stage option, primary help lists work and hides plumbing, help --all lists plumbing', async (t) => {
  const fx = makeFixture(t);

  const workHelp = await fx.run(['work', '--help']);
  assert.equal(workHelp.code, 0, workHelp.stderr);
  assert.equal(workHelp.stdout.includes('--stage'), false);

  for (const sub of ['add', 'repro', 'gate', 'verdict', 'land', 'stop', 'status', 'next']) {
    const subHelp = await fx.run(['work', sub, '--help']);
    assert.equal(subHelp.code, 0, subHelp.stderr);
    assert.equal(subHelp.stdout.includes('--stage'), false, `work ${sub} --help must not contain --stage`);
  }

  const primaryHelp = await fx.run(['--help']);
  assert.equal(primaryHelp.code, 0);
  assert.match(primaryHelp.stdout, /\n  work\s+/);
  for (const plumbing of ['fleet', 'mission', 'verdict', 'land']) {
    assert.equal(new RegExp(`\\n  ${plumbing}\\s+`).test(primaryHelp.stdout), false, `primary help must omit ${plumbing}`);
  }

  const allHelp = await fx.run(['help', '--all']);
  assert.equal(allHelp.code, 0);
  const plumbingSection = allHelp.stdout.slice(allHelp.stdout.indexOf('\nPlumbing\n'));
  for (const plumbing of ['fleet', 'mission', 'verdict', 'land', 'hook']) {
    assert.match(plumbingSection, new RegExp(`\\n  ${plumbing}\\s+`), `Plumbing section missing ${plumbing}`);
  }

  for (const plumbing of ['fleet', 'mission', 'verdict', 'land']) {
    const helpRes = await fx.run([plumbing, '--help']);
    assert.equal(helpRes.code, 0);
    assert.match(helpRes.stdout, new RegExp(`^Usage: svega ${plumbing} `));
  }
});

test('checks 4, 5, 6, 7, 8: repro execution, passing refusal + --allow-pass, exit 127, guard exit 2, signing key scrubbing', async (t) => {
  const fx = makeFixture(t);
  const baseSha = fx.git(fx.repo, 'rev-parse', 'HEAD');

  const add = await fx.run(['work', 'add', 'Fix crash', '--bug', '--owner', 'ana']);
  assert.equal(add.code, 0, add.stderr);
  assert.match(add.stdout, /^w1 framed \(bug\) on svega\/work-w1 at /);
  assert.match(lastNonEmptyLine(add.stdout), /^next: /);

  const blocked = await fx.run(['work', 'repro', 'w1', '--', 'git', 'push', '--force', 'origin', 'main']);
  assert.equal(blocked.code, 2);
  assert.match(blocked.stderr, /blocked/i);

  const missingCmd = await fx.run(['work', 'repro', 'w1', '--', 'definitely-not-a-command-xyz']);
  assert.equal(missingCmd.code, 1);
  assert.match(missingCmd.stdout, /exit 127/);
  assert.match(lastNonEmptyLine(missingCmd.stdout), /^next: /);

  const passingBug = await fx.run(['work', 'repro', 'w1', '--', process.execPath, '-e', 'process.exit(0)']);
  assert.equal(passingBug.code, 1);
  assert.match(lastNonEmptyLine(passingBug.stdout), /^next: /);
  const storeAfterPass = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  assert.equal(storeAfterPass.items[0].stage, 'framed');
  assert.equal(storeAfterPass.items[0].reproAttempts, 1);

  const leakCheck = await fx.run(
    ['work', 'repro', 'w1', '--', process.execPath, '-e', 'console.log(JSON.stringify(process.env)); process.exit(3)'],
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
  const envOut = readFileSync(join(workArtifactsDir(fx.stateDir(), 'w1'), 'repro-2.stdout'), 'utf8');
  assert.equal(envOut.includes('super-secret-1'), false);
  assert.equal(envOut.includes('super-secret-2'), false);
  assert.equal(envOut.includes('super-secret-3'), false);

  const add2 = await fx.run(['work', 'add', 'Boom bug', '--bug', '--owner', 'ana']);
  assert.equal(add2.code, 0);
  const boom = await fx.run(['work', 'repro', 'w2', '--', process.execPath, '-e', "console.log('boom'); process.exit(3)"]);
  assert.equal(boom.code, 0, boom.stderr);
  assert.match(lastNonEmptyLine(boom.stdout), /^next: /);

  const store = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const w2 = store.items.find((i: { id: string }) => i.id === 'w2');
  assert.equal(w2.stage, 'repro-verified');
  assert.equal(w2.repro.exitCode, 3);
  assert.equal(w2.repro.stdoutDigest, sha256('boom\n'));
  assert.equal(w2.repro.baseSha, baseSha);
  assert.equal(w2.repro.expectation, 'fail');
  const repro1Out = readFileSync(join(workArtifactsDir(fx.stateDir(), 'w2'), 'repro-1.stdout'), 'utf8');
  assert.equal(repro1Out.trim(), 'boom');

  const add3 = await fx.run(['work', 'add', 'Weak repro bug', '--bug', '--owner', 'ana']);
  assert.equal(add3.code, 0);
  const weak = await fx.run(['work', 'repro', 'w3', '--allow-pass', '--', process.execPath, '-e', 'process.exit(0)']);
  assert.equal(weak.code, 0, weak.stderr);
  const store3 = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const w3 = store3.items.find((i: { id: string }) => i.id === 'w3');
  assert.equal(w3.stage, 'repro-verified');
  assert.equal(w3.repro.expectation, 'pass');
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

  const gateBlocked = await fx.run(['work', 'gate', 'w1'], { env: offlineEnv });
  assert.notEqual(gateBlocked.code, 0);
  const statusSkipped = await fx.run(['work', 'status'], { env: offlineEnv });
  assert.equal(statusSkipped.code, 0);
  assert.match(statusSkipped.stdout, /commits before repro proof/);
  assert.match(statusSkipped.stdout, /Remote: unavailable/);
  assert.match(lastNonEmptyLine(statusSkipped.stdout), /^next: /);

  const stopSkipped = await fx.run(['work', 'stop', 'w1', '--reason', 'not-reproduced']);
  assert.equal(stopSkipped.code, 0);
  assert.match(lastNonEmptyLine(stopSkipped.stdout), /^next: /);

  const addBug = await fx.run(['work', 'add', 'Real bug', '--bug', '--owner', 'ana', '--contract', 'ok is true']);
  assert.equal(addBug.code, 0);
  const repro = await fx.run([
    'work', 'repro', 'w2', '--', process.execPath, '-e',
    "const fs = require('node:fs'); process.exit(fs.readFileSync('buggy.js', 'utf8').includes('true') ? 0 : 2);",
  ]);
  assert.equal(repro.code, 0, repro.stderr);

  const store2 = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const wt2 = store2.items.find((i: { id: string }) => i.id === 'w2').binding.worktreeRoot;

  writeFileSync(join(wt2, 'note.txt'), 'still broken\n');
  fx.git(wt2, 'add', '.');
  fx.git(wt2, 'commit', '-m', 'wip without fix');

  const offlineStatus = await fx.run(['work', 'status'], { env: offlineEnv });
  assert.equal(offlineStatus.code, 0);
  assert.match(offlineStatus.stdout, /w2 repro-verified → building/);
  assert.match(offlineStatus.stdout, /Remote: unavailable/);

  const gateStillFails = await fx.run(['work', 'gate', 'w2'], { env: offlineEnv });
  assert.equal(gateStillFails.code, 1);
  assert.match(lastNonEmptyLine(gateStillFails.stdout), /^next: /);
  const storeAfterFailGate = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  assert.equal(storeAfterFailGate.items.find((i: { id: string }) => i.id === 'w2').stage, 'building');

  writeFileSync(join(wt2, 'buggy.js'), 'export const ok = true;\n');
  fx.git(wt2, 'add', '.');
  fx.git(wt2, 'commit', '-m', 'fix buggy');
  const headSha = fx.git(wt2, 'rev-parse', 'HEAD');
  const treeSha = fx.git(wt2, 'rev-parse', 'HEAD^{tree}');

  const gatePass = await fx.run(['work', 'gate', 'w2'], { env: offlineEnv });
  assert.equal(gatePass.code, 0, `${gatePass.stdout}\n${gatePass.stderr}`);
  assert.match(gatePass.stdout, /Verifier kickoff — paste into a fresh agent that is not ana:\n\nRead .+skills\/svega\/worker\.md before anything else\./);
  assert.ok(gatePass.stdout.includes('w2'));
  assert.ok(gatePass.stdout.includes(headSha));
  assert.ok(gatePass.stdout.includes('svega work verdict w2 --pass '));
  assert.ok(gatePass.stdout.includes('svega work verdict w2 --pass-notes '));
  assert.ok(gatePass.stdout.includes('svega work verdict w2 --fail '));
  assert.match(lastNonEmptyLine(gatePass.stdout), /^next: /);

  const storeGated = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const w2Gated = storeGated.items.find((i: { id: string }) => i.id === 'w2');
  assert.equal(w2Gated.stage, 'gated');
  assert.equal(w2Gated.gate.treeSha, treeSha);
  assert.equal(w2Gated.gate.reproRerun.exitCode, 0);

  const nextJsonRes = await fx.run(['work', 'next', '--json'], { env: offlineEnv });
  assert.equal(nextJsonRes.code, 0);
  const nextItems = JSON.parse(nextJsonRes.stdout) as { id: string; actor: string; action: string; kickoff?: string }[];
  assert.equal(nextItems.length, 1);
  assert.equal(nextItems[0]?.id, 'w2');
  assert.equal(nextItems[0]?.actor, 'verifier');
  assert.ok((nextItems[0]?.action ?? '').length > 0);
  assert.ok((nextItems[0]?.kickoff ?? '').startsWith('Read '));

  const nextTextRes = await fx.run(['work', 'next'], { env: offlineEnv });
  assert.equal(nextTextRes.code, 0);
  assert.match(lastNonEmptyLine(nextTextRes.stdout), /^next: /);

  const landOnGated = await fx.run(['work', 'land', 'w2'], { env: offlineEnv });
  assert.notEqual(landOnGated.code, 0);
  assert.match(landOnGated.stderr, /svega work verdict/);

  const workJsonBeforeOwner = readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8');
  const ledgerPath = join(fx.stateDir(), 'verdicts.json');
  const ledgerBeforeOwner = existsSync(ledgerPath) ? readFileSync(ledgerPath, 'utf8') : null;
  const selfVerify = await fx.run(['work', 'verdict', 'w2', '--pass', '--by', 'ana', '--evidence', 'ran it'], { env: offlineEnv });
  assert.notEqual(selfVerify.code, 0);
  assert.match(selfVerify.stderr, /Verifier must differ from the owner/);
  assert.equal(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'), workJsonBeforeOwner);
  assert.equal(existsSync(ledgerPath) ? readFileSync(ledgerPath, 'utf8') : null, ledgerBeforeOwner);

  writeFileSync(join(wt2, 'extra.txt'), 'moved head\n');
  fx.git(wt2, 'add', '.');
  fx.git(wt2, 'commit', '-m', 'move head');
  const staleStatus = await fx.run(['work', 'status'], { env: offlineEnv });
  assert.equal(staleStatus.code, 0);
  assert.match(staleStatus.stdout, /w2 gated → building \(gate stale\)/);

  const reGate = await fx.run(['work', 'gate', 'w2'], { env: offlineEnv });
  assert.equal(reGate.code, 0, reGate.stdout);
  const finalHeadSha = fx.git(wt2, 'rev-parse', 'HEAD');
  const trunkSha = fx.git(fx.repo, 'rev-parse', 'main');

  const verifyPass = await fx.run(['work', 'verdict', 'w2', '--pass', '--by', 'ben', '--evidence', 'ran repro -> exit 0'], { env: offlineEnv });
  assert.equal(verifyPass.code, 0, verifyPass.stderr);
  assert.match(lastNonEmptyLine(verifyPass.stdout), /^next: /);

  const storeVerified = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const w2Verified = storeVerified.items.find((i: { id: string }) => i.id === 'w2');
  assert.equal(w2Verified.stage, 'verified');

  const plumbingCheck = await fx.run(['verdict', 'check', '--pr', 'work:w2', '--json'], { cwd: wt2, env: offlineEnv });
  assert.equal(plumbingCheck.code, 0, plumbingCheck.stderr);
  assert.equal(JSON.parse(plumbingCheck.stdout).valid, true);
  const ledgerRecords = JSON.parse(readFileSync(ledgerPath, 'utf8')) as { prRef: string; patchId: string }[];
  assert.equal(ledgerRecords.find((r) => r.prRef === 'work:w2')?.patchId, w2Verified.verdict.patchId);

  const openGhBin = makeFakeGhDir(fx.root, 'open-after-merge', 'svega/work-w2', finalHeadSha, trunkSha);
  const openEnv = { ...fx.env, PATH: `${openGhBin}:${fx.env.PATH ?? ''}` };
  const landUnconfirmed = await fx.run(['work', 'land', 'w2', '--merge'], { env: openEnv });
  assert.equal(landUnconfirmed.code, 1);
  assert.match(lastNonEmptyLine(landUnconfirmed.stdout), /^next: /);
  const storeStillVerified = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  assert.equal(storeStillVerified.items.find((i: { id: string }) => i.id === 'w2').stage, 'verified');

  const mergedGhBin = makeFakeGhDir(fx.root, 'merged', 'svega/work-w2', finalHeadSha, trunkSha);
  const mergedEnv = { ...fx.env, PATH: `${mergedGhBin}:${fx.env.PATH ?? ''}` };
  const landCheck = await fx.run(['work', 'land', 'w2'], { env: mergedEnv });
  assert.equal(landCheck.code, 0, landCheck.stdout);
  assert.match(lastNonEmptyLine(landCheck.stdout), /^next: svega work land w2 --merge/);

  const landMerge = await fx.run(['work', 'land', 'w2', '--merge'], { env: mergedEnv });
  assert.equal(landMerge.code, 0, `${landMerge.stdout}\n${landMerge.stderr}`);
  assert.match(lastNonEmptyLine(landMerge.stdout), /^next: /);

  const storeMerged = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const w2Merged = storeMerged.items.find((i: { id: string }) => i.id === 'w2');
  assert.equal(w2Merged.stage, 'merged');
  assert.equal(w2Merged.landing.prNumber, 42);
  assert.equal(w2Merged.landing.mergeCommitSha, '9'.repeat(40));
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

  const vacuousGate = await fx.run(['work', 'gate', 'w1'], { env: offlineEnv });
  assert.equal(vacuousGate.code, 1);
  assert.match(vacuousGate.stdout, /Nothing exercised this change\./);

  await fx.run(['work', 'add', 'Weaken CI', '--change', '--owner', 'ana']);
  const s2 = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const wt2 = s2.items.find((i: { id: string }) => i.id === 'w2').binding.worktreeRoot;
  writeFileSync(join(wt2, 'app.js'), 'export const value = 2;\n');
  writeFileSync(join(wt2, '.github/workflows/ci.yml'), 'name: ci\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo skipped\n');
  fx.git(wt2, 'add', '.');
  fx.git(wt2, 'commit', '-m', 'weaken ci');

  const g2 = await fx.run(['work', 'gate', 'w2'], { env: offlineEnv });
  assert.equal(g2.code, 0, g2.stdout);

  const looseVerdict = await fx.run(['work', 'verdict', 'w2', '--pass', '--by', 'ben', '--evidence', 'checked'], { env: offlineEnv });
  assert.notEqual(looseVerdict.code, 0);
  assert.match(looseVerdict.stderr, /svega verdict countersign/);

  await fx.run(['work', 'add', 'Three strikes', '--change', '--owner', 'ana']);
  const s3 = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const wt3 = s3.items.find((i: { id: string }) => i.id === 'w3').binding.worktreeRoot;
  writeFileSync(join(wt3, 'app.js'), 'export const value = 3;\n');
  fx.git(wt3, 'add', '.');
  fx.git(wt3, 'commit', '-m', 'attempt');

  for (let attempt = 1; attempt <= 3; attempt++) {
    const g = await fx.run(['work', 'gate', 'w3'], { env: offlineEnv });
    assert.equal(g.code, 0, g.stdout);
    const v = await fx.run(
      ['work', 'verdict', 'w3', '--fail', '--by', 'ben', '--evidence', `fail ${attempt}`, '--summary', `issue ${attempt}`],
      { env: offlineEnv },
    );
    assert.equal(v.code, 0, v.stderr);
  }
  const sAfter3 = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const w3 = sAfter3.items.find((i: { id: string }) => i.id === 'w3');
  assert.equal(w3.stage, 'stopped');
  assert.equal(w3.stop.reason, 'max-retries');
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
  assert.equal(peerData.items.some((i) => i.id === 'w1' && i.title === 'Shared item'), true);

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
  assert.match(addedExt.stdout, /w1 framed \(change\) on feat\/ext at /);

  const dupBranch = await fx.run(['work', 'add', 'Dup branch', '--change', '--branch', 'feat/ext', '--owner', 'ana'], { env: offlineEnv });
  assert.notEqual(dupBranch.code, 0);
  assert.match(dupBranch.stderr, /Branch feat\/ext is bound to w1\./);

  const customBranch = await fx.run(['work', 'add', 'Custom branch', '--change', '--branch', 'feat/custom', '--owner', 'ana'], { env: offlineEnv });
  assert.equal(customBranch.code, 0, customBranch.stderr);
  assert.match(customBranch.stdout, /w2 framed \(change\) on feat\/custom at /);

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
  assert.match(outsideRes.stderr, /Run svega work inside a Git repository\./);

  await fx.run(['work', 'add', 'Dirty repro', '--bug', '--owner', 'ana'], { env: offlineEnv });
  const dirtyRepro = await fx.run([
    'work', 'repro', 'w1', '--', process.execPath, '-e',
    "require('node:fs').writeFileSync('tracked.txt', 'mutated\\n'); process.exit(2);",
  ], { env: offlineEnv });
  assert.equal(dirtyRepro.code, 1);
  assert.match(dirtyRepro.stdout, /The repro command modified tracked files: tracked\.txt/);
  assert.match(lastNonEmptyLine(dirtyRepro.stdout), /^next: /);

  const store = JSON.parse(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'));
  const wt = store.items[0].binding.worktreeRoot;
  assert.equal(store.items[0].stage, 'framed');
  assert.equal(readFileSync(join(wt, 'tracked.txt'), 'utf8'), 'mutated\n');

  const statusRes = await fx.run(['status'], { env: offlineEnv });
  assert.equal(statusRes.code, 0, statusRes.stderr);
  assert.match(statusRes.stdout, /Open   1 item: w1 \(framed\)/);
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
  assert.equal(item1.id, 'w1');
  assert.equal(item2.id, 'w1');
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
