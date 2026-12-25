import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, delimiter, join, relative } from 'node:path';
import type test from 'node:test';
import { automationHoldDir } from './cli-feature-decision.js';
import { installFakeGh } from './cli-landing-install.test.fixture.js';
import { landingEnvironment, landingFeature } from './cli-landing.test.fixture.js';
import { runCliInProcess } from './cli-test-runner.test.fixture.js';
import { copyDirSync, resolveCacheRoot, resolveRepoStateDir } from './core/cache.js';
import { defaultVerdictLedgerPath } from './core/verdict-ledger.js';
import { tryCommitAllLooseSync, tryResolveLooseHeadSync } from './core/git.js';
import { defaultWorkStorePath, loadWorkStore } from './core/work.js';
import { envWithoutGh, makeFixture } from './work-cli.test.fixture.js';

export const pr = ['pr', 'merge', '--pr', '#42', '--risk-auto'];
export const land = ['land', 'merge', '--pr', '42', '--mode', 'full', '--merge-queue'];
export const task = ['task', 'check-merge', 'task-1', '--risk-auto'];
export const work = ['work', 'land', 'task-1', '--merge', '--auto-merge'];

interface AdmissionTemplate {
  readonly root: string;
  readonly relWorktree: string;
  readonly head: string;
  readonly trunk: string;
}

let admissionTemplatePromise: Promise<AdmissionTemplate> | undefined;

function sha256Prefix(input: string, len: number): string {
  return createHash('sha256').update(input).digest('hex').slice(0, len);
}

async function buildAdmissionTemplate(): Promise<AdmissionTemplate> {
  let keepRoot = '';
  const dummyContext = {
    after: () => {},
  } as unknown as test.TestContext;
  const verify = landingFeature(['app.test.js'], 'app.test.js');
  const fx = makeFixture(dummyContext, { '.svega.json': JSON.stringify({ verify }), 'app.js': 'export const app = 1;\n' });
  keepRoot = fx.root;
  process.once('exit', () => {
    try { rmSync(keepRoot, { recursive: true, force: true }); } catch {}
  });
  const bin = join(fx.root, 'bin');
  const log = join(fx.root, 'calls');
  const writes = join(fx.root, 'writes');
  const env: NodeJS.ProcessEnv = { ...fx.env, ...landingEnvironment(), PATH: `${bin}${delimiter}${fx.env.PATH}`, ADMISSION_LOG: writes };
  const succeed = async (args: string[], cwd = fx.repo) => {
    const result = await fx.run(args, { cwd, env });
    assert.equal(result.code, 0, args.join(' ') + result.stdout + result.stderr);
    return result.stdout;
  };
  await succeed(['task', 'add', 'Cover app', '--change', '--owner', 'builder']);
  const store = defaultWorkStorePath(fx.stateDir());
  const [item] = (await loadWorkStore(store)).items;
  assert.ok(item);
  const cwd = item.binding.worktreeRoot;
  const probe = "require('node:test')('app', () => require('node:assert').equal(require('./app.js').app, 1))";
  await succeed(['task', 'reproduce', 'task-1', '--accept-passing-base', '--', process.execPath, '-e', probe]);
  writeFileSync(join(cwd, 'app.test.js'), probe + '\n');
  if (tryCommitAllLooseSync(cwd, { message: 'cover app' }) === undefined) {
    fx.git(cwd, 'add', 'app.test.js');
    fx.git(cwd, 'commit', '-m', 'cover app');
  }
  const head = tryResolveLooseHeadSync(cwd) ?? fx.git(cwd, 'rev-parse', 'HEAD');
  const trunk = tryResolveLooseHeadSync(fx.repo) ?? fx.git(fx.repo, 'rev-parse', 'main');
  await succeed(['task', 'run-checks', 'task-1']);
  for (const path of [writes, log, join(bin, 'queued')]) rmSync(path, { force: true });
  return { root: keepRoot, relWorktree: relative(keepRoot, cwd), head, trunk };
}

export async function reviewed(t: test.TestContext) {
  admissionTemplatePromise ??= buildAdmissionTemplate();
  const tpl = await admissionTemplatePromise;
  const cacheRoot = resolveCacheRoot();
  mkdirSync(cacheRoot, { recursive: true });
  const root = realpathSync(mkdtempSync(join(cacheRoot, 'svega-admission-clone-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  copyDirSync(tpl.root, root);

  const hashMap = new Map<string, string>();
  const oldCandidates = [
    join(tpl.root, 'repo'),
    join(tpl.root, 'repo', '.git'),
    join(tpl.root, tpl.relWorktree),
    join(tpl.root, 'repo', '.git', 'worktrees', basename(tpl.relWorktree)),
  ];
  for (const oldPath of oldCandidates) {
    const newPath = join(root, relative(tpl.root, oldPath));
    for (const len of [12, 16]) {
      const oldH = sha256Prefix(oldPath, len);
      const newH = sha256Prefix(newPath, len);
      if (oldH !== newH) hashMap.set(oldH, newH);
    }
  }
  const renameDirsBottomUp = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = join(dir, entry.name);
      renameDirsBottomUp(full);
      const mapped = hashMap.get(entry.name);
      if (mapped !== undefined) renameSync(full, join(dir, mapped));
    }
  };
  renameDirsBottomUp(join(root, 'cache'));
  let relWt = tpl.relWorktree;
  for (const [oldH, newH] of hashMap) relWt = relWt.replaceAll(oldH, newH);
  const spell = [
    (path: string) => path,
    (path: string) => path.replaceAll('\\', '\\\\'),
    (path: string) => path.replaceAll('\\', '/'),
  ];
  const rootSpellings = spell.map((as) => [as(tpl.root), as(root)] as const);
  const rewriteFiles = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'objects' || entry.name === 'index') continue;
      const full = join(dir, entry.name);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (st === undefined || st.isSymbolicLink()) continue;
      if (st.isDirectory()) rewriteFiles(full);
      else if (st.isFile() && st.size > 0 && st.size < 262_144) {
        const buf = readFileSync(full);
        if (buf.includes(0)) continue;
        let text = buf.toString('utf8');
        let changed = false;
        for (const [from, to] of rootSpellings) {
          if (text.includes(from)) { text = text.replaceAll(from, to); changed = true; }
        }
        for (const [oldH, newH] of hashMap) {
          if (text.includes(oldH)) { text = text.replaceAll(oldH, newH); changed = true; }
        }
        if (changed) writeFileSync(full, text);
      }
    }
  };
  rewriteFiles(root);

  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const cacheDir = join(root, 'cache');
  const cwd = join(root, relWt);
  const bin = join(root, 'bin');
  const log = join(root, 'calls');
  const writes = join(root, 'writes');
  const nodeBin = join(root, 'node-bin');
  if (!lstatSync(join(nodeBin, 'node'), { throwIfNoEntry: false })) {
    mkdirSync(nodeBin, { recursive: true });
    symlinkSync(process.execPath, join(nodeBin, 'node'));
  }
  const { head, trunk } = tpl;
  installFakeGh(bin, log, head, trunk);
  writeFileSync(join(bin, 'gh-queue-absence'), '');
  const offlineEnv = envWithoutGh({
    HOME: home,
    TMPDIR: root,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    SVEGA_CACHE_DIR: cacheDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    GIT_ATTR_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  }, root);
  const env: NodeJS.ProcessEnv = {
    ...offlineEnv,
    ...landingEnvironment(),
    PATH: `${bin}${delimiter}${nodeBin}${delimiter}${offlineEnv.PATH}`,
    ADMISSION_LOG: writes,
    SVEGA_PR_HEAD_SHA: head,
    SVEGA_MERGE_GROUP_SHA: head,
    SVEGA_MERGE_GROUP_BASE_SHA: trunk,
  };
  const stateDir = resolveRepoStateDir(join(repo, '.git'), env);
  const store = defaultWorkStorePath(stateDir);
  const fxRun = (args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => runCliInProcess(
    ['--cwd', opts.cwd ?? repo, '--home', home, ...args],
    { cwd: opts.cwd ?? repo, env: opts.env ?? env, timeoutMs: 60_000 },
  );
  const succeed = async (args: string[], runCwd = repo) => {
    const result = await fxRun(args, { cwd: runCwd, env });
    assert.equal(result.code, 0, args.join(' ') + result.stdout + result.stderr);
    return result.stdout;
  };
  await succeed(['task', 'record-review', 'task-1', '--pass', '--by', 'reviewer', '--evidence', 'checked the patch']);
  await succeed(['task', 'status']);
  await succeed(['trust', 'approve'], cwd);
  const issue = async () => {
    const issued = await succeed(['pr', 'verify-features', '--pr', '42', '--by', 'reviewer', '--json'], cwd);
    const { receiptPath } = JSON.parse(issued) as { receiptPath: string };
    assert.ok(existsSync(receiptPath));
    return receiptPath;
  };
  const run = (args: string[], change: NodeJS.ProcessEnv = {}) => fxRun(args, {
    cwd: args[0] === 'pr' || args[0] === 'land' ? cwd : repo, env: { ...env, ...change },
  });
  const refused = async (args: string[], change?: NodeJS.ProcessEnv) => {
    const result = await run([...args, '--json'], change);
    assert.equal(result.code, 1, args.join(' ') + result.stdout + result.stderr);
    assert.equal(existsSync(writes), false, args.join(' '));
    const report = JSON.parse(result.stdout) as {
      action?: string; impact?: { action: string }; next: string; result?: { status: string; reason: string };
    };
    const expected = change?.ADMISSION_CI === undefined ? 'blocked-no-verdict'
      : args.includes('check-merge') ? 'hold-required-ci' : 'merge';
    assert.equal(report.impact?.action ?? report.action, expected, result.stdout);
    assert.ok(report.next);
    assert.doesNotMatch(report.next, /svega (task|work|pr|land) (merge|land)\b/u);
    if (!args.includes('check-merge')) assert.equal(report.result?.status, 'blocked');
    return report;
  };
  const landed = async (args: string[], queue: boolean) => {
    const result = await run([...args, '--json']);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.equal(JSON.parse(result.stdout).result.status, queue ? 'queued' : 'merged');
    assert.equal(readFileSync(writes, 'utf8'), `pr merge 42 --squash ${queue ? '--auto ' : ''}--match-head-commit ${head}\n`);
    rmSync(join(stateDir, 'landing-attempts'), { recursive: true });
    for (const path of [writes, log, join(bin, 'queued')]) rmSync(path, { force: true });
  };
  const sampled = async () => {
    const audit = { SVEGA_AUDIT_PERCENT: '100' };
    const issued = await run(['pr', 'verify-features', '--pr', '42', '--by', 'reviewer', '--json'], audit);
    assert.equal(issued.code, 0);
    const shadow = await run(['pr', 'check-features', '--pr', '42', '--mode', 'shadow', '--json'], audit);
    const { valid, reasons } = JSON.parse(shadow.stdout) as { valid: boolean; reasons: string[] };
    assert.deepEqual({ valid, reasons }, { valid: true, reasons: ['sampled-for-review'] });
    for (const args of [pr, land, task, work, ['task', 'merge', 'task-1', '--risk-auto'], ['pr', 'check-merge', '--pr', '42', '--merge-queue']]) {
      await refused(args, audit);
    }
    await issue();
    const before = readFileSync(store);
    for (const [args, queue] of [[pr, false], [land, true], [['task', 'merge', 'task-1', '--auto-merge'], true], [work, true]] as const) {
      await landed([...args], queue);
      writeFileSync(store, before);
    }
  };
  const driverRuns = () => readdirSync(join(cacheDir, 'runs')).filter((name) => name.startsWith('feature-driver-')).length;
  return {
    run, refused, sampled, landed, issue, head, trunk, driverRuns, store,
    holdDir: automationHoldDir(stateDir), ledger: defaultVerdictLedgerPath({ evidenceDir: stateDir }),
  };
}
