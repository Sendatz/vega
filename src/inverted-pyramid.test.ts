import { missionTestBinary } from './mission-exercise.test.fixture.js';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveCachePaths, resolveRepoStateDir } from './core/cache.js';
import { tryCommitAllLooseSync, tryExecGitSyncInProcess, tryResolveLooseHeadSync } from './core/git.js';
import { defaultFleetStorePath, loadFleetStore, saveFleetStore } from './core/fleet.js';
import { resolveOutcomeDir } from './core/outcome-trail.js';
import { resolvePackSource } from './core/pack-sources.js';
import { landingEnvironment, landingFeature } from './cli-landing.test.fixture.js';
import { mergePolicyPacks } from './core/policy-pack.js';
import { computeWorktreeId } from './core/stack-detector.js';
import { computeConfigHash } from './core/trust.js';
import { computeDeltaFingerprint, computeGitPatchId, defaultVerdictLedgerPath, loadVerdictLedger, recordVerdict } from './core/verdict-ledger.js';
import { dispatchAgentJobs } from './runners/agent-dispatch.js';
import { requiredCiFixture } from './core/required-ci.test.fixture.js';

const cliPath = fileURLToPath(new URL('./cli.js', import.meta.url));

test('Windows dispatch preserves literal prompts through npm-installed agent shims', async (t) => {
  const { cwd, root } = fixture(t);
  const bin = join(root, 'agent tools');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gemini.cjs'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
  writeFileSync(join(bin, 'gemini.CMD'), [
    '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', ')', '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%" "%dp0%\\gemini.cjs" %*',
  ].join('\r\n'));
  const platform = process.platform;
  const previousPath = process.env.PATH;
  const previousPathExt = process.env.PATHEXT;
  t.after(() => {
    Object.defineProperty(process, 'platform', { value: platform });
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousPathExt === undefined) delete process.env.PATHEXT;
    else process.env.PATHEXT = previousPathExt;
  });
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const shimPath = platform === 'win32' ? bin : bin + ';';
  process.env.PATH = [shimPath, previousPath ?? ''].join(delimiter);
  process.env.PATHEXT = '.CMD';
  const prompt = 'Review "this" & preserve %PATH%, !, ^, and \\path\nsecond line';
  const result = await dispatchAgentJobs({
    repoRoot: cwd, jobs: [{ id: 'review', role: 'review', prompt }], isolateWorktrees: false,
    routing: { version: 1, targets: [{ id: 'gemini', harness: 'gemini' }], strategy: { kind: 'fixed' } },
    gateVerifier: async () => ({ passed: true }),
  });
  assert.equal(result.status, 'pass', JSON.stringify(result.jobs));
  assert.equal(result.jobs[0]?.attempts[0]?.execution.stdout, JSON.stringify([
    '--approval-mode', 'auto_edit', `--prompt=${prompt}`,
  ]));
});

test('Windows npm packs use the installed JavaScript CLI and keep the pack spec literal', async (t) => {
  const { cwd, root, cache } = fixture(t);
  const bin = join(root, 'npm tools');
  const npm = join(bin, 'node_modules', 'npm', 'bin');
  const content = join(root, 'content');
  const archive = join(root, 'fixture.tgz');
  mkdirSync(npm, { recursive: true });
  mkdirSync(content);
  writeFileSync(join(content, 'svega-pack.json'), '{"version":1,"id":"fixture","name":"Fixture","scope":"project"}');
  execFileSync('tar', ['-czf', archive, '-C', content, 'svega-pack.json']);
  writeFileSync(join(bin, 'npm.CMD'), '@echo off\r\nexit /b 9\r\n');
  writeFileSync(join(npm, 'npm-cli.js'), `
    const assert = require('node:assert/strict');
    const { copyFileSync } = require('node:fs');
    const { join } = require('node:path');
    assert.deepEqual(process.argv.slice(2), [
      'pack', '--ignore-scripts', '--pack-destination', process.cwd(), '--', '@example/fixture@^1.0.0',
    ]);
    copyFileSync(process.env.SVEGA_TEST_ARCHIVE, join(process.cwd(), 'fixture.tgz'));
  `);
  const platform = process.platform;
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const registration = { id: 'fixture', source: 'npm:@example/fixture@^1.0.0', addedAt: new Date().toISOString() };
  const resolved = await resolvePackSource(registration, {
    cachePacksDir: cache, worktreeRoot: cwd,
    env: { ...process.env, PATH: bin, PATHEXT: '.CMD', SVEGA_TEST_ARCHIVE: archive },
  });
  assert.equal(resolved.manifest.id, 'fixture');
});

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'svega-pyramid-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const cache = join(root, 'cache');
  const gitConfig = join(root, 'gitconfig');
  writeFileSync(gitConfig, '');
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: join(root, 'home'), SVEGA_CACHE_DIR: cache,
    XDG_CONFIG_HOME: join(root, 'config'), GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: '1' };
  mkdirSync(cwd);
  initCommittedGitRepo(cwd, {}, 'Initial commit');
  const main = checkout(cwd);

  function checkout(cwd: string, processEnv = env) {
    const git = (...args: string[]) => {
      const fast = tryExecGitSyncInProcess(cwd, args, processEnv);
      if (fast !== undefined) return fast.trim();
      return execFileSync('git', args, { cwd, env: processEnv, encoding: 'utf8', stdio: 'pipe' }).trim();
    };

    async function cli(...args: string[]) {
      return runCliInProcess(['--cwd', cwd, ...args], { cwd, env: processEnv });
    }

    async function json(args: readonly string[], code = 0): Promise<unknown> {
      const result = await cli(...args, '--json');
      assert.equal(result.status, code, result.stderr || result.stdout);
      return JSON.parse(result.stdout);
    }

    function commit(file: string, contents: string, message: string) {
      writeFileSync(join(cwd, file), contents);
      const fast = tryCommitAllLooseSync(cwd, { message });
      if (fast !== undefined) return fast;
      git('add', '--', file);
      git('commit', '-qm', message);
      return git('rev-parse', 'HEAD');
    }

    return { cwd, git, cli, json, commit };
  }

  return { root, cache, env, checkout, ...main };
}

let sharedPreviewGhShimPath: string | undefined;

function getSharedPreviewGhShim(): string {
  if (sharedPreviewGhShimPath !== undefined) return sharedPreviewGhShimPath;
  const dir = mkdtempSync(join(tmpdir(), 'svega-pyramid-gh-'));
  process.once('exit', () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const shim = join(dir, 'gh');
  writeFileSync(shim, `#!/bin/sh
set -eu
bin_dir="\${0%/*}"
read -r expected_pr < "$bin_dir/expected-pr" || [ -n "$expected_pr" ]
if [ -d .git ]; then gd=.git; cd=.git
elif [ -f .git ]; then
  IFS=' ' read -r _ rawgd < .git || [ -n "$rawgd" ]
  gd="$rawgd"
  if [ -f "$rawgd/commondir" ]; then read -r c < "$rawgd/commondir" || [ -n "$c" ]; cd="$rawgd/$c"; else cd="$rawgd"; fi
else gd=''; cd=''; fi
head=''
if [ -n "$gd" ] && [ -f "$gd/HEAD" ]; then
  read -r h < "$gd/HEAD" || [ -n "$h" ]
  case "$h" in
    'ref: '*) r="\${h#ref: }"; if [ -f "$cd/$r" ]; then read -r head < "$cd/$r" || [ -n "$head" ]; fi ;;
    *) head="$h" ;;
  esac
fi
[ -n "$head" ] || head="$(git rev-parse HEAD)"
if [ -n "$cd" ] && [ -f "$cd/refs/heads/main" ]; then read -r trunk < "$cd/refs/heads/main" || [ -n "$trunk" ]; else trunk="$(git rev-parse refs/heads/main)"; fi
if [ "$#" -eq 4 ] && [ "$1" = repo ] && [ "$2" = view ] && [ "$3" = --json ] && [ "$4" = 'defaultBranchRef,nameWithOwner,url' ]; then
  printf '{"defaultBranchRef":{"name":"main","target":{"oid":"%s"}},"nameWithOwner":"example/repo"}\\n' "$trunk"
  exit 0
fi
if [ "$#" -eq 5 ] && [ "$1" = pr ] && [ "$2" = view ] && [ "$3" = "$expected_pr" ] && [ "$4" = --json ] && [ "$5" = 'state,mergedAt,baseRefName,headRefOid,baseRefOid' ]; then
  printf '{"state":"OPEN","mergedAt":null,"baseRefName":"main","headRefOid":"%s","baseRefOid":"%s"}\\n' "$head" "$trunk"
  exit 0
fi
if [ "$#" -ge 2 ] && [ "$1" = api ]; then
  for a in "$@"; do case "$a" in --hostname|--hostname=*) echo "Unexpected gh invocation: $*" >&2; exit 1 ;; esac; done
  if [ "$#" -eq 2 ] && [ "$2" = 'repos/example/repo/branches/main' ]; then
    printf '{"name":"main","commit":{"sha":"%s"},"protection":{"required_status_checks":{"contexts":["unit"],"checks":[{"context":"unit","app_id":15368}]}}}\\n' "$trunk"
    exit 0
  fi
  if [ "$#" -eq 4 ] && [ "$2" = 'repos/example/repo/rules/branches/main?per_page=100' ] && [ "$3" = --paginate ] && [ "$4" = --slurp ]; then
    printf '[[]]\\n'
    exit 0
  fi
  if [ "$#" -eq 12 ] && [ "$2" = graphql ] && [ "$3" = --paginate ] && [ "$4" = --slurp ] && [ "$5" = -f ] && [ "$7" = -f ] && [ "$8" = 'owner=example' ] && [ "$9" = -f ] && [ "\${10}" = 'repo=repo' ] && [ "\${11}" = -f ] && [ "\${12}" = "oid=$head" ]; then
    case "$6" in
      query=*)
        set -f
        old_ifs="$IFS"
        IFS=' \t\r\n'
        norm_q=''
        for w in \${6#query=}; do norm_q="\${norm_q:+$norm_q }$w"; done
        IFS="$old_ifs"
        set +f
        if [ "$norm_q" = 'query($owner:String!, $repo:String!, $oid:GitObjectID!, $endCursor:String) { repository(owner:$owner,name:$repo) { object(oid:$oid) { ... on Commit { oid statusCheckRollup { contexts(first:100,after:$endCursor) { totalCount nodes { __typename ... on CheckRun { name status conclusion checkSuite { app { databaseId } } } ... on StatusContext { context state } } pageInfo { hasNextPage endCursor } } } } } } }' ]; then
          printf '[{"data":{"repository":{"object":{"oid":"%s","statusCheckRollup":{"contexts":{"nodes":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS","checkSuite":{"app":{"databaseId":15368}}}],"totalCount":1,"pageInfo":{"hasNextPage":false}}}}}}}]\\n' "$head"
          exit 0
        fi
        ;;
    esac
  fi
fi
echo "Unexpected gh invocation: $*" >&2
exit 1
`, { mode: 0o755 });
  sharedPreviewGhShimPath = shim;
  return shim;
}

async function previewLanding(main: ReturnType<typeof fixture>, worktree: { readonly cwd: string }, pr: '41' | '42') {
  const bin = join(main.root, 'preview-gh');
  mkdirSync(bin, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...main.env, PATH: [bin, main.env.PATH ?? main.env.Path ?? ''].join(delimiter) };
  if (process.platform === 'win32') {
    const gh = `
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { writeSync } = require('node:fs');
const { basename } = require('node:path');
const requiredCiFixture = ${requiredCiFixture.toString()};

function runGh(args) {
  const rev = (ref) => execFileSync('git', ['rev-parse', ref], { cwd: process.cwd(), encoding: 'utf8' }).trim();
  const head = rev('HEAD');
  const trunk = rev('refs/heads/main');
  const respond = (value) => writeSync(1, JSON.stringify(value) + '\\n');
  const command = JSON.stringify(args);
  if (command === JSON.stringify(['repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url'])) {
    respond({ defaultBranchRef: { name: 'main', target: { oid: trunk } }, nameWithOwner: 'example/repo' });
    return;
  }
  if (command === JSON.stringify(['pr', 'view', '${pr}', '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid'])) {
    respond({ state: 'OPEN', mergedAt: null, baseRefName: 'main', headRefOid: head, baseRefOid: trunk });
    return;
  }
  const requiredCi = args[0] === 'api' && !args.includes('--hostname')
    ? requiredCiFixture(args, { repo: 'example/repo', branch: 'main', trunk, head })
    : undefined;
  assert.notEqual(requiredCi, undefined, 'Unexpected gh invocation: ' + args.join(' '));
  respond(requiredCi);
}
`;
    copyFileSync(process.execPath, join(bin, 'gh.exe'));
    const preload = join(bin, 'gh.cjs');
    writeFileSync(preload, gh + `
if (basename(process.execPath).toLowerCase() === 'gh.exe') {
  runGh(process.argv.slice(1));
  process.exit(0);
}
`);
    env.NODE_OPTIONS = [env.NODE_OPTIONS, '--require ' + JSON.stringify(preload)].filter(Boolean).join(' ');
  } else {
    writeFileSync(join(bin, 'expected-pr'), `${pr}\n`);
    const ghTarget = join(bin, 'gh');
    rmSync(ghTarget, { force: true });
    symlinkSync(getSharedPreviewGhShim(), ghTarget);
  }
  const preview = main.checkout(worktree.cwd, env);
  const read = (number: string, ...extra: string[]) => execFileSync('gh',
    ['pr', 'view', number, '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid', ...extra],
    { cwd: preview.cwd, env, encoding: 'utf8', stdio: 'pipe' });
  assert.partialDeepStrictEqual(JSON.parse(read(pr)), {
    headRefOid: tryResolveLooseHeadSync(preview.cwd) ?? preview.git('rev-parse', 'HEAD'),
    baseRefOid: preview.git('rev-parse', 'refs/heads/main'),
  });
  assert.throws(() => read(pr === '41' ? '42' : '41'), /Unexpected gh invocation/);
  assert.throws(() => read(pr, '--repo', 'wrong/repo'), /Unexpected gh invocation/);
  return preview.json(['land', 'check', '--pr', pr]);
}

function recordArgs(pr: string) {
  return ['verdict', 'record', '--pr', pr, '--owner', 'builder', '--verifier', 'reviewer',
    '--decision', 'pass', '--summary', 'Independent review', '--evidence', 'test run'];
}

test('linked worktrees share fleet items and verdicts while enforcing checkout policy', async (t) => {
  const main = fixture(t);
  const a = main.checkout(join(main.root, 'worktree-a'));
  const b = main.checkout(join(main.root, 'worktree-b'));
  main.git('worktree', 'add', '-qb', 'branch-a', a.cwd);
  main.git('worktree', 'add', '-qb', 'branch-b', b.cwd);
  const headA = a.commit('a.txt', 'A\n', 'Change A');
  const headB = b.commit('b.txt', 'B\n', 'Change B');

  for (const [worktree, branch, pr] of [[a, 'branch-a', '41'], [b, 'branch-b', '42']] as const) {
    await worktree.json(['fleet', 'add', '--id', branch, '--title', branch, '--branch', branch, '--owner', 'builder']);
    await worktree.json(recordArgs(pr));
    assert.partialDeepStrictEqual(await worktree.json(['verdict', 'check', '--pr', pr]), { valid: true });
    assert.partialDeepStrictEqual(await previewLanding(main, worktree, pr), { action: 'merge' });
  }
  const fleet = await a.json(['fleet', 'list']);
  const verdicts = await a.json(['verdict', 'list']);
  assert.partialDeepStrictEqual(fleet, [{ id: 'branch-a' }, { id: 'branch-b' }]);
  assert.partialDeepStrictEqual(verdicts, [{ prRef: '41', headSha: headA }, { prRef: '42', headSha: headB }]);
  const alias = join(main.root, 'repo-alias');
  symlinkSync(main.cwd, alias, process.platform === 'win32' ? 'junction' : 'dir');
  for (const worktree of [b, main, main.checkout(alias)]) {
    assert.deepEqual(await worktree.json(['fleet', 'list']), fleet);
    assert.deepEqual(await worktree.json(['verdict', 'list']), verdicts);
  }

  for (const command of [recordArgs('43'), ['verdict', 'check', '--pr', '42'], ['land', 'check', '--pr', '42']]) {
    const mismatch = await a.cli(...command, '--head', headB);
    assert.equal(mismatch.status, 1, mismatch.stdout);
    assert.match(mismatch.stderr, /Checked-out worktree differs/);
  }
  const other = fixture(t);
  other.env.SVEGA_CACHE_DIR = main.cache;
  assert.deepEqual(await other.json(['fleet', 'list']), []);
  assert.deepEqual(await other.json(['verdict', 'list']), []);

  main.env.SVEGA_CACHE_DIR = join(b.cwd, 'nested-cache');
  const unsafeCache = await a.cli('fleet', 'list');
  assert.equal(unsafeCache.status, 1, unsafeCache.stdout);
  assert.match(unsafeCache.stderr, /must be outside the target repository worktrees/);
});

test('linked checkouts of the same policy and patch verify a shared verdict', async (t) => {
  const main = fixture(t);
  main.commit('.svega.json', JSON.stringify({
    tests: { unit: { command: 'cat "${packDir}/result.txt"' } },
    conventions: [{ id: 'result', path: 'result.txt', stage: 'any' }],
  }), 'Configure repository policy');
  main.git('switch', '-qc', 'topic');
  main.commit('result.txt', 'Verified result\n', 'Add result');
  const linked = main.checkout(join(main.root, 'linked-candidate'));
  main.git('worktree', 'add', '-q', '--detach', linked.cwd, 'HEAD');

  const record = await main.json(recordArgs('41'));
  assert.partialDeepStrictEqual(await linked.json(['verdict', 'check', '--pr', '41']), { valid: true });
  assert.partialDeepStrictEqual(await previewLanding(main, linked, '41'), { action: 'merge' });
  assert.ok(record && typeof record === 'object' && 'policyHash' in record && typeof record.policyHash === 'string');
  assert.partialDeepStrictEqual(await linked.json(recordArgs('42')), { policyHash: record.policyHash });
});

test('the shared stores import legacy records from each linked checkout and preserve signed verdicts', async (t) => {
  const main = fixture(t);
  const policy = { policyPreset: 'strict' } as const;
  const baseSha = main.commit('.svega.json', JSON.stringify(policy), 'Configure repository policy');
  const a = main.checkout(join(main.root, 'legacy-a'));
  const b = main.checkout(join(main.root, 'legacy-b'));
  main.git('worktree', 'add', '-qb', 'legacy-a', a.cwd);
  main.git('worktree', 'add', '-qb', 'legacy-b', b.cwd);
  const key = 'legacy-verifier-key';
  main.env.SVEGA_VERIFIER_SIGNING_KEY = key;
  await main.json(['fleet', 'add', '--id', 'existing', '--title', 'Existing shared item', '--branch', 'main', '--owner', 'builder']);
  main.git('switch', '-qc', 'shared-topic');
  main.commit('shared.txt', 'Shared\n', 'Shared change');
  const sharedVerdict = await main.json(recordArgs('#43'));
  const records = new Map<string, unknown>([['#43', sharedVerdict]]);
  for (const [checkout, id, prRef] of [[a, 'legacy-a', '41'], [b, 'legacy-b', '42']] as const) {
    const headSha = checkout.commit(`${id}.txt`, `${id}\n`, `Change ${id}`);
    const root = realpathSync(checkout.cwd);
    const cache = resolveCachePaths('generic', computeWorktreeId(root), main.env);
    const path = defaultFleetStorePath(cache);
    const store = await loadFleetStore(path, root);
    const item = {
      id, title: id, branch: id, prNumber: Number(prRef), ownerId: 'builder', stage: 'verify',
      startedAt: store.updatedAt, stuckAfterMs: 1000, attempts: 1, rebasedCount: 0,
    } as const;
    await saveFleetStore(path, { ...store, items: [item, { ...item, id: 'existing', title: 'Legacy duplicate' }] });
    const policyHash = computeConfigHash(mergePolicyPacks([{
      manifest: { ...policy, version: 1, id: 'repo', name: 'Repository overlay', scope: 'project' },
      source: 'repo:overlay', layer: 'repo', packDir: root,
    }]));
    const verdict = await recordVerdict(defaultVerdictLedgerPath(cache), {
      prRef, baseSha, headSha, policyHash, patchId: await computeGitPatchId(root, baseSha, headSha),
      deltaFingerprint: await computeDeltaFingerprint(root, baseSha, headSha), ownerId: 'builder', verifierId: 'reviewer',
      decision: 'pass', summary: `Reviewed ${id}`, liveEvidence: ['test run'], gateSummary: 'Passed', gateLoosening: [],
    }, { verifierSigningKey: key });
    records.set(prRef, verdict);
    const { receiptDigest: _digest, signature: _signature, ...input } = verdict;
    await recordVerdict(defaultVerdictLedgerPath(cache), { ...input, prRef: '43' }, { verifierSigningKey: key });
  }

  assert.partialDeepStrictEqual(await main.json(['fleet', 'list']), [
    { id: 'existing', title: 'Existing shared item' }, { id: 'legacy-a' }, { id: 'legacy-b' },
  ]);
  const listing = await main.json(['verdict', 'list']);
  assert.ok(Array.isArray(listing));
  assert.deepEqual(new Map(listing.map((record) => [record.prRef, record])), records);
  assert.partialDeepStrictEqual(await a.json(['verdict', 'check', '--pr', '41']), { valid: true });
  assert.partialDeepStrictEqual(await previewLanding(main, b, '42'), { action: 'merge' });
  main.git('switch', '-q', '--detach', 'legacy-a');
  assert.partialDeepStrictEqual(await main.json(['verdict', 'check', '--pr', '41']), { valid: true });
  await a.json(['fleet', 'update', '--id', 'legacy-a', '--stage', 'land']);
  assert.partialDeepStrictEqual(await main.json(['fleet', 'list']), [{ id: 'existing' }, { id: 'legacy-a', stage: 'land' }, { id: 'legacy-b' }]);
  main.git('worktree', 'remove', a.cwd);
  assert.deepEqual(await main.json(['verdict', 'list']), listing);
  assert.partialDeepStrictEqual(await main.json(['verdict', 'check', '--pr', '41']), { valid: true });
  assert.partialDeepStrictEqual(await previewLanding(main, main, '41'), { action: 'merge' });
});

test('verdict record imports an approved mission without re-entering its evidence', async (t) => {
  const main = fixture(t);
  mkdirSync(join(main.root, 'home', '.claude'), { recursive: true });
  mkdirSync(join(main.root, 'home', '.codex'), { recursive: true });
  main.git('switch', '-qc', 'stack-parent');
  const baseSha = main.commit('parent.txt', 'Parent\n', 'Stack parent');
  const jobId = 'mission-proof';
  const prepared = await main.json(['mission', 'prepare', '--prompt', 'Add the result', '--job-id', jobId,
    '--test-mode', 'unit', '--builder', 'claude', '--verifier', 'codex']);
  assert.ok(prepared && typeof prepared === 'object' && 'runId' in prepared && typeof prepared.runId === 'string'
    && 'jobs' in prepared && Array.isArray(prepared.jobs));
  const { runId } = prepared;
  const job: unknown = prepared.jobs[0];
  assert.ok(job && typeof job === 'object' && 'worktreePath' in job && typeof job.worktreePath === 'string'
    && 'branchName' in job && typeof job.branchName === 'string');

  writeFileSync(join(job.worktreePath, 'result.txt'), 'Verified result\n');
  const gate = await main.json(['mission', 'gate', runId, jobId,
    '--svega-bin', missionTestBinary(main.root, 'result.txt', 'Verified result\n')]);
  assert.partialDeepStrictEqual(gate, { status: 'pass', checks: [{ id: 'check', status: 'pass' }, { id: 'test', status: 'pass' }] });
  assert.ok(gate && typeof gate === 'object' && 'treeSha' in gate && typeof gate.treeSha === 'string');
  const importVerdict = ['verdict', 'record', '--from-mission', runId, '--job-id', jobId, '--pr', '77'];
  const unfinalized = await main.cli(...importVerdict);
  assert.equal(unfinalized.status, 1, unfinalized.stdout);
  assert.match(unfinalized.stderr, /Mission job is not finalized/);
  const summary = 'Read the result file and confirmed its contents.';
  const finalize = ['mission', 'finalize', runId, jobId, '--verdict', 'approve', '--summary', summary, '--owner', 'alice'];
  const selfApproval = await main.cli(...finalize, '--verifier', 'alice');
  assert.equal(selfApproval.status, 1, selfApproval.stdout);
  assert.match(selfApproval.stderr, /Mission approval requires an independent verifier distinct from the builder/);
  assert.partialDeepStrictEqual(await main.json([...finalize, '--verifier', 'bob']), { verdict: 'approve' });

  const candidate = main.checkout(join(main.root, 'candidate'));
  main.git('worktree', 'add', '-q', candidate.cwd, job.branchName);
  const headSha = candidate.git('rev-parse', 'HEAD');
  candidate.git('commit', '--allow-empty', '-qm', 'Same candidate tree');
  await candidate.json([...importVerdict, '--model', 'reviewer']);
  assert.partialDeepStrictEqual(await main.json(['fleet', 'metrics']), { totalEstimatedCostUsd: 0, measuredVerdictCount: 0 });
  const measuredImport = [...importVerdict, '--model', 'reviewer', '--cost', '1.5'];
  await candidate.json([...importVerdict, '--cost', '1.5']);
  assert.partialDeepStrictEqual(await main.json(['fleet', 'metrics']), {
    totalEstimatedCostUsd: 1.5, measuredVerdictCount: 1, byModel: { reviewer: { runs: 1, totalCostUsd: 1.5 } },
  });
  await candidate.json([...importVerdict, '--model', 'reviewer', '--cost', '0']);
  assert.partialDeepStrictEqual(await main.json(['fleet', 'metrics']), { totalEstimatedCostUsd: 0, measuredVerdictCount: 1 });
  const record = await candidate.json(measuredImport);
  assert.partialDeepStrictEqual(await main.json(['fleet', 'metrics']), { totalEstimatedCostUsd: 1.5, measuredVerdictCount: 1 });
  assert.partialDeepStrictEqual(record, {
    prRef: '77', ownerId: 'claude', verifierId: 'codex', baseSha, headSha, decision: 'pass', summary,
    runId: `mission:${runId}:${jobId}`,
    gateSummary: 'Passed checks: check, test', liveEvidence: [`mission:${runId}/${jobId}`, `tree:${gate.treeSha}`, 'gate:check', 'gate:test'],
  });
  assert.deepEqual(await main.json(['verdict', 'list']), [record]);

  const reject = async (reason: RegExp, ...options: string[]) => {
    const result = await candidate.cli(...importVerdict, ...options);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, reason);
  };
  await reject(/does not match the gated mission base/, '--base', 'main');
  await reject(/does not match the finalized mission commit/, '--head', 'HEAD');
  const overridden = await candidate.json([...importVerdict, '--head', 'HEAD^', '--base', 'stack-parent', '--owner', 'builder-override',
    '--verifier', 'reviewer-override', '--decision', 'pass-notes', '--summary', 'Verified the update',
    '--gate-summary', 'Reran the checks', '--evidence', 'Read the updated result', '--run-id', 'manual-review']);
  assert.partialDeepStrictEqual(overridden, {
    baseSha, headSha, ownerId: 'builder-override', verifierId: 'reviewer-override', runId: 'manual-review',
    decision: 'pass-notes', summary: 'Verified the update', gateSummary: 'Reran the checks', liveEvidence: ['Read the updated result'],
  });
  const movedImport = importVerdict.slice(0, -1).concat('78');
  const moved = await candidate.json([...movedImport, '--run-id', 'new-pr-review', '--evidence', 'Verified the result on the replacement PR',
    '--cost', '2.5']);
  assert.partialDeepStrictEqual(moved, { prRef: '78', runId: 'new-pr-review' });
  const measured = await main.json(['fleet', 'metrics']);
  assert.partialDeepStrictEqual(measured, {
    totalEstimatedCostUsd: 2.5, measuredVerdictCount: 1, byModel: { reviewer: { runs: 1, totalCostUsd: 2.5 } },
  });
  const replayed = await candidate.json(importVerdict);
  assert.deepEqual(await main.json(['fleet', 'metrics']), measured);
  const gatePath = join(main.cache, 'runs', runId, 'job-1', 'gate.json');
  writeFileSync(gatePath, JSON.stringify({ ...gate, treeSha: candidate.git('rev-parse', `${baseSha}^{tree}`) }));
  await reject(/does not match the gated mission tree/, '--evidence', 'Read the verified result');
  writeFileSync(gatePath, JSON.stringify(gate));
  const newHead = candidate.commit('result.txt', 'Updated result\n', 'Update the candidate after approval');
  await reject(/Checked-out worktree differs/);
  await reject(/does not match the finalized mission commit/, '--head', newHead, '--evidence', 'Read the updated result');
  assert.deepEqual(await main.json(['verdict', 'list']), [moved, replayed]);
});

test('verdict record links only the explicitly selected fleet item', async (t) => {
  const { git, commit, cli, json } = fixture(t);
  git('switch', '-qc', 'topic');
  commit('topic.txt', 'Topic change\n', 'Topic change');
  for (const id of ['selected', 'unrelated']) {
    await json(['fleet', 'add', '--id', id, '--title', id, '--branch', 'topic', '--owner', 'builder', '--stage', 'build']);
  }
  await json(recordArgs('77'));
  const before = await json(['fleet', 'list']);
  assert.partialDeepStrictEqual(before, [{ id: 'selected', stage: 'build' }, { id: 'unrelated', stage: 'build' }]);
  await json([...recordArgs('#77'), '--fleet-id', 'selected']);
  const after = await json(['fleet', 'list']);
  assert.partialDeepStrictEqual(after, [{ id: 'selected', stage: 'verify', prNumber: 77 }, { id: 'unrelated', stage: 'build' }]);
  assert.ok(Array.isArray(before) && Array.isArray(after));
  assert.deepEqual(after[1], before[1]);
  const conflict = await cli(...recordArgs('78'), '--fleet-id', 'selected');
  assert.equal(conflict.status, 1, conflict.stdout);
  assert.match(conflict.stderr, /already tracks PR #77/);
  assert.partialDeepStrictEqual(await json(['verdict', 'list']), [{ prRef: '77' }]);
});

test('verdict check rejects a retargeted PR and rejects explicit heads with mismatched checkout policy', async (t) => {
  const { cwd, git, cli, json, commit } = fixture(t);
  const trunk = git('rev-parse', 'HEAD');
  git('switch', '-qc', 'topic');
  const parent = commit('parent.txt', 'Parent change\n', 'Stack parent');
  const head = commit('topic.txt', 'Topic change\n', 'Stack child');
  await json([...recordArgs('12'), '--base', parent]);
  assert.partialDeepStrictEqual(await json(['verdict', 'check', '--pr', '12', '--base', parent]), { valid: true });
  assert.partialDeepStrictEqual(await json(['verdict', 'check', '--pr', '12', '--base', trunk, '--head', head], 1), { valid: false });

  git('switch', '-qc', 'alt-policy', trunk);
  const altHead = commit('.svega.json', JSON.stringify({ policyPreset: 'strict' }), 'Add strict policy');
  git('switch', '-q', 'main');
  const mismatched = await cli(...recordArgs('13'), '--base', trunk, '--head', altHead);
  assert.equal(mismatched.status, 1, mismatched.stdout);
  assert.match(mismatched.stderr, /Checked-out worktree differs/i);

  writeFileSync(join(cwd, 'custom-pack.json'), '{"version":1,"id":"dirty","name":"Dirty","scope":"repo"}');
  const dirty = await cli(...recordArgs('14'), '--base', trunk, '--head', trunk);
  assert.equal(dirty.status, 1, dirty.stdout);
  assert.match(dirty.stderr, /Uncommitted or untracked changes/i);
  rmSync(join(cwd, 'custom-pack.json'));
});

test('signed verdicts and countersigns enforce separate keys and reject tampering in the ledger', async (t) => {
  const { env, git, cli, json, commit } = fixture(t);
  env.SVEGA_VERIFIER_SIGNING_KEY = 'verifier-secret';
  env.SVEGA_AUTHORIZED_VERIFIERS = ' review-bot, reviewer ';
  env.SVEGA_AUTHORIZED_ROOTS = ' release-bot, root ';
  env.SVEGA_REQUIRE_SIGNED_RECEIPTS = 'true';
  commit('unit.test.js', 'test("regression", () => {});\n', 'Add regression coverage');
  git('switch', '-qc', 'topic');
  git('rm', '-q', 'unit.test.js');
  git('commit', '-qm', 'Remove obsolete test');
  const record = [...recordArgs('12'), '--run-id', 'review-12'];

  const sign = ['verdict', 'countersign', '--current', '--pr', '12', '--owner', 'builder', '--reason', 'Obsolete behavior', '--proof', 'review/12'];
  const missingRootKey = await cli(...sign, '--by', 'root');
  assert.equal(missingRootKey.status, 1, missingRootKey.stdout);
  assert.match(missingRootKey.stderr, /root signing key/i);

  env.SVEGA_ROOT_SIGNING_KEY = 'root-secret';
  const unauthorized = await cli(...sign, '--by', 'stranger');
  assert.equal(unauthorized.status, 1, unauthorized.stdout);
  assert.match(unauthorized.stderr, /authorized Root/i);
  const selfSigned = await cli(...sign, '--by', 'builder');
  assert.equal(selfSigned.status, 1, selfSigned.stdout);
  assert.deepEqual(await json(['verdict', 'list']), []);
  await json([...sign, '--by', 'root']);
  assert.partialDeepStrictEqual(await json(record), { decision: 'pass', runId: 'review-12', countersign: { signedBy: 'root' } });
  const check = ['verdict', 'check', '--pr', '12'];
  assert.partialDeepStrictEqual(await json(check), { valid: true });

  const repoCommonDir = realpathSync(git('rev-parse', '--path-format=absolute', '--git-common-dir'));
  const ledger = defaultVerdictLedgerPath({ evidenceDir: resolveRepoStateDir(repoCommonDir, env) });
  const [receipt] = await loadVerdictLedger(ledger);
  assert.ok(receipt?.signature && receipt.countersign?.signature);
  const invalid = '0'.repeat(64);
  writeFileSync(ledger, JSON.stringify([{ ...receipt, summary: 'Tampered claim' }]));
  assert.partialDeepStrictEqual(await json(check, 1), { valid: false });
  writeFileSync(ledger, JSON.stringify([{ ...receipt, signature: invalid }]));
  assert.partialDeepStrictEqual(await json(check, 1), { valid: false, reason: 'Verdict: Receipt signature is missing or invalid.' });
  writeFileSync(ledger, JSON.stringify([{ ...receipt, countersign: { ...receipt.countersign, signature: invalid } }]));
  assert.partialDeepStrictEqual(await json(check, 1), { valid: false, reason: 'Countersign: Receipt signature is missing or invalid.' });

  const rejectedRecord = recordArgs('13');
  await json([...rejectedRecord, '--decision', 'fail']);
  await json(['verdict', 'countersign', '--current', '--pr', '13', '--owner', 'builder', '--by', 'root', '--reason', 'Obsolete behavior', '--proof', 'review/13']);
  const repeated = await cli(...rejectedRecord);
  assert.equal(repeated.status, 1, repeated.stdout);
  assert.match(repeated.stderr, /already rejected/i);
});

test('verdict rejects invalid records, requires a patch-bound countersign, and carries across a rebase', async (t) => {
  const { git, cli, json, commit } = fixture(t);
  const base = commit('unit.test.js', "test('regression', () => {});\n", 'Add regression coverage');
  git('switch', '-qc', 'topic');
  git('rm', '-q', 'unit.test.js');
  git('commit', '-qm', 'Remove obsolete test');
  const originalHead = git('rev-parse', 'HEAD');
  const options = ['--base', base, '--head', 'topic'];
  const args = [...recordArgs('42'), ...options];
  const rejected = async (reason: RegExp, ...flags: string[]) => {
    const result = await cli(...args, ...flags);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, reason);
  };
  await rejected(/independent verifier/i, '--verifier', 'builder');
  const empty = await cli('verdict', 'record', '--pr', '42', '--owner', 'builder', '--verifier', 'reviewer',
    '--decision', 'pass', '--summary', 'No proof', '--evidence', '   ', ...options);
  assert.equal(empty.status, 1, empty.stdout);
  assert.match(empty.stderr, /live evidence/i);
  await rejected(/countersign/i);
  assert.deepEqual(await json(['verdict', 'list']), []);
  assert.partialDeepStrictEqual(await json(['verdict', 'check', '--pr', '42', ...options], 1), { valid: false });
  const signerArgs = ['verdict', 'countersign', '--current', '--pr', '42', '--owner', 'builder', ...options,
    '--reason', 'Obsolete behavior', '--proof', 'review/42'];
  const selfSign = await cli(...signerArgs, '--by', 'builder');
  assert.equal(selfSign.status, 1, selfSign.stdout);
  assert.match(selfSign.stderr, /other than the author/i);
  await json([...signerArgs, '--by', 'root']);
  assert.deepEqual(await json(['verdict', 'list']), []);
  assert.partialDeepStrictEqual(await json(['verdict', 'check', '--pr', '42', ...options], 1), { valid: false });
  assert.partialDeepStrictEqual(await json([...args, '--evidence', 'manual reproduction', '--gate-summary', 'Checks passed',
    '--model', 'review-model', '--cost', '0.25', '--attempts', '1', '--duration-ms', '450']), {
    decision: 'pass', headSha: originalHead, gateSummary: 'Checks passed', liveEvidence: ['test run', 'manual reproduction'],
    metrics: { model: 'review-model', attempts: 1, durationMs: 450, estimatedCostUsd: 0.25 },
  });

  git('switch', '-q', 'main');
  const trunk = commit('unrelated.txt', 'New trunk commit\n', 'Move trunk');
  git('switch', '-q', 'topic');
  git('rebase', 'main');
  assert.notEqual(git('rev-parse', 'HEAD'), originalHead);
  assert.partialDeepStrictEqual(await json(['verdict', 'check', '--pr', '42']), { valid: true, carriedByPatchId: true });
  assert.partialDeepStrictEqual(await json(['verdict', 'list']), [{ headSha: originalHead, baseSha: base }]);
  commit('additional.txt', 'Changed patch\n', 'Change verified patch');
  assert.partialDeepStrictEqual(await json(['verdict', 'check', '--pr', '42', '--base', trunk], 1), { valid: false });
  assert.equal(git('status', '--porcelain'), '');

  const rejectedArgs = [...recordArgs('44'), ...options];
  assert.partialDeepStrictEqual(await json([...rejectedArgs, '--decision', 'fail']), { decision: 'fail' });
  await json(['verdict', 'countersign', '--current', '--pr', '44', '--owner', 'builder', ...options,
    '--by', 'root', '--reason', 'Obsolete behavior', '--proof', 'review/44']);
  const repeated = await cli(...rejectedArgs);
  assert.equal(repeated.status, 1, repeated.stdout);
  assert.match(repeated.stderr, /already rejected/i);
});

test('stack landing checks the child delta against changes on trunk', async (t) => {
  const { git, json, commit } = fixture(t);
  git('switch', '-qc', 'parent');
  const parent = commit('shared.txt', 'Parent change\n', 'Stack parent');
  git('switch', '-qc', 'child');
  commit('shared.txt', 'Child change\n', 'Stack child');
  git('switch', '-q', 'main');
  commit('unrelated.txt', 'Trunk change\n', 'Advance trunk');
  git('switch', '-q', 'child');
  await json([...recordArgs('12'), '--base', parent]);
  assert.partialDeepStrictEqual(await json(['land', 'check', '--mode', 'stack', '--pr', '12', '--base', parent]), {
    action: 'merge', overlappingFiles: [],
  });
});

test('land checks trunk overlap and requires a confirmed read-back for a full merge', async (t) => {
  const { root, env, git, cli, json, commit } = fixture(t);
  Object.assign(env, landingEnvironment());
  commit('.svega.json', JSON.stringify({ verify: landingFeature(['shared.txt', 'shared.test.js'], 'shared.test.js') }), 'Configure verification');
  await json(['trust', 'approve']);
  const base = commit('shared.txt', 'Original\n', 'Add shared file');
  git('switch', '-qc', 'topic');
  commit('shared.test.js', 'import "node:test";\n', 'Test shared file');
  const head = commit('shared.txt', 'Topic\n', 'Update shared file on topic');
  await json([...recordArgs('#42'), '--base', base]);
  git('switch', '-q', 'main');
  commit('disjoint.txt', 'Trunk\n', 'Update disjoint file');
  git('switch', '-q', 'topic');
  const check = ['land', 'check', '--pr', '42'];
  const merge = ['land', 'merge', '--pr', '42'];
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const requiredCi = requiredCiFixture.toString();
  const merged = join(root, 'merged');
  const gh = `
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync, writeFileSync, writeSync } = require('node:fs');
const { basename } = require('node:path');
const requiredCiFixture = ${requiredCi};

function runGh(args) {
  const merged = ${JSON.stringify(merged)};
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: process.cwd(), encoding: 'utf8' }).trim();
  const trunk = execFileSync('git', ['rev-parse', 'main'], { cwd: process.cwd(), encoding: 'utf8' }).trim();
  const ref = { baseRefName: 'main', headRefOid: head, statusCheckRollup: [{ __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' }] };
  const mode = process.env.CONFIRM_MERGE;
  const respond = (value) => writeSync(1, JSON.stringify(value) + '\\n');
  const [group, action] = args;
  if (group === 'api') {
    const fixture = requiredCiFixture(args, { repo: 'example/repo', branch: 'main', trunk, head });
    if (fixture !== undefined) { respond(fixture); return; }
    const queueQuery = 'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){state baseRefName headRefOid mergeQueueEntry{state headCommit{oid}}}}}';
    if (args.length === 10 && args[1] === 'graphql' && args[2] === '-f' && args[3] === 'query=' + queueQuery &&
        args[4] === '-f' && args[5] === 'owner=example' && args[6] === '-f' && args[7] === 'name=repo' &&
        args[8] === '-F' && args[9] === 'number=42') {
      respond({ data: { repository: { pullRequest: {
        ...ref, state: 'OPEN', mergeQueueEntry: mode === 'graphql-queue' ? { state: 'QUEUED', headCommit: { oid: head } } : null,
      } } } });
      return;
    }
    if (args[1] === 'graphql') assert.fail('Unexpected GraphQL query: ' + args.join(' '));
    throw new Error('Unexpected gh invocation: ' + args.join(' '));
  }
  if (group === 'repo' && action === 'view' && args.length === 4 && args[2] === '--json' &&
      args[3] === 'defaultBranchRef,nameWithOwner,url') {
      respond({ defaultBranchRef: { name: 'main', target: { oid: trunk } }, nameWithOwner: 'example/repo' });
      return;
  }
  if (group === 'pr' && action === 'view' && args.length === 5 && args[2] === '42' && args[3] === '--json' &&
      ['state,mergedAt,baseRefName,headRefOid,baseRefOid',
        'state,mergedAt,baseRefName,headRefOid,baseRefOid,statusCheckRollup',
        'state,mergedAt,baseRefName,headRefOid,mergeCommit',
        'state,mergedAt,baseRefName,headRefOid,mergeCommit,autoMergeRequest'].includes(args[4])) {
      const fields = args[4];
      const queueRead = fields === 'state,mergedAt,baseRefName,headRefOid,mergeCommit,autoMergeRequest';
      const mergeRead = fields !== 'state,mergedAt,baseRefName,headRefOid,baseRefOid' &&
        fields !== 'state,mergedAt,baseRefName,headRefOid,baseRefOid,statusCheckRollup';
      if (existsSync(merged) && mode === 'queue' && queueRead) {
        respond({ number: 42, ...ref, headRefName: 'topic', state: 'OPEN', baseRefOid: trunk, autoMergeRequest: {} });
      } else if (existsSync(merged) && mode === 'yes' && mergeRead && !queueRead) {
        respond({ number: 42, ...ref, headRefName: 'topic', state: 'MERGED', baseRefOid: trunk, mergedAt: '2026-12-05T00:00:00Z', mergeCommit: { oid: head } });
      } else {
        respond({ number: 42, ...ref, headRefName: 'topic', state: 'OPEN', baseRefOid: trunk });
      }
      return;
  }
  if (group === 'pr' && action === 'merge') {
      assert.ok(mode === 'no' || mode === 'yes' || mode === 'queue' || mode === 'graphql-queue', 'Preview-only fake refuses pr merge');
      assert.deepEqual(args.slice(1), ['merge', '42', '--squash',
        ...(mode === 'queue' || mode === 'graphql-queue' ? ['--auto'] : []), '--match-head-commit', head]);
      writeFileSync(merged, '');
      return;
  }
  assert.fail('Unexpected gh invocation: ' + args.join(' '));
}
`;
  if (process.platform === 'win32') {
    // execFile needs a native executable on Windows. Only the copy named gh.exe runs the fixture.
    copyFileSync(process.execPath, join(bin, 'gh.exe'));
    const preload = join(bin, 'gh.cjs');
    writeFileSync(preload, gh + `
if (basename(process.execPath).toLowerCase() === 'gh.exe') {
  runGh(process.argv.slice(1));
  process.exit(0);
}
`);
    env.NODE_OPTIONS = [env.NODE_OPTIONS, '--require ' + JSON.stringify(preload)].filter(Boolean).join(' ');
  } else {
    const fallbackNode = join(bin, 'gh-fallback.cjs');
    writeFileSync(fallbackNode, gh + 'runGh(process.argv.slice(2));\n');
    writeFileSync(join(bin, 'gh'), `#!/bin/sh
set -eu
PATH="/usr/bin:/bin:\${PATH-}"
merged_file='${merged}'
mode="\${CONFIRM_MERGE-}"
fast_ref() {
  if [ -d .git ]; then gd=.git; cd=.git
  elif [ -f .git ]; then
    IFS=' ' read -r _ rawgd < .git || [ -n "$rawgd" ]
    gd="$rawgd"
    if [ -f "$rawgd/commondir" ]; then read -r c < "$rawgd/commondir" || [ -n "$c" ]; cd="$rawgd/$c"; else cd="$rawgd"; fi
  else gd=''; cd=''; fi
  if [ "$1" = HEAD ] && [ -n "$gd" ] && [ -f "$gd/HEAD" ]; then
    read -r h < "$gd/HEAD" || [ -n "$h" ]
    case "$h" in
      'ref: '*) r="\${h#ref: }"; [ -f "$cd/$r" ] && { tr -d '\\r\\n' < "$cd/$r"; return; } ;;
      *) printf '%s' "$h"; return ;;
    esac
  elif [ -n "$cd" ] && [ -f "$cd/$1" ]; then tr -d '\\r\\n' < "$cd/$1"; return; fi
  git rev-parse "$1"
}
head="$(fast_ref HEAD)"
trunk="$(fast_ref refs/heads/main)"
if [ "$#" -eq 4 ] && [ "$1" = repo ] && [ "$2" = view ] && [ "$3" = --json ] && [ "$4" = 'defaultBranchRef,nameWithOwner,url' ]; then
  printf '{"defaultBranchRef":{"name":"main","target":{"oid":"%s"}},"nameWithOwner":"example/repo"}\\n' "$trunk"
  exit 0
fi
if [ "$#" -eq 5 ] && [ "$1" = pr ] && [ "$2" = view ] && [ "$3" = 42 ] && [ "$4" = --json ]; then
  fields="$5"
  case "$fields" in
    'state,mergedAt,baseRefName,headRefOid,baseRefOid'|'state,mergedAt,baseRefName,headRefOid,baseRefOid,statusCheckRollup'|'state,mergedAt,baseRefName,headRefOid,mergeCommit'|'state,mergedAt,baseRefName,headRefOid,mergeCommit,autoMergeRequest')
      if [ -f "$merged_file" ] && [ "$mode" = queue ] && [ "$fields" = 'state,mergedAt,baseRefName,headRefOid,mergeCommit,autoMergeRequest' ]; then
        printf '{"number":42,"baseRefName":"main","headRefOid":"%s","statusCheckRollup":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS"}],"headRefName":"topic","state":"OPEN","baseRefOid":"%s","autoMergeRequest":{}}\\n' "$head" "$trunk"
        exit 0
      fi
      if [ -f "$merged_file" ] && [ "$mode" = yes ] && [ "$fields" = 'state,mergedAt,baseRefName,headRefOid,mergeCommit' ]; then
        printf '{"number":42,"baseRefName":"main","headRefOid":"%s","statusCheckRollup":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS"}],"headRefName":"topic","state":"MERGED","baseRefOid":"%s","mergedAt":"2026-12-05T00:00:00Z","mergeCommit":{"oid":"%s"}}\\n' "$head" "$trunk" "$head"
        exit 0
      fi
      printf '{"number":42,"baseRefName":"main","headRefOid":"%s","statusCheckRollup":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS"}],"headRefName":"topic","state":"OPEN","baseRefOid":"%s"}\\n' "$head" "$trunk"
      exit 0
      ;;
  esac
  exit 1
fi
if [ "$1" = pr ] && [ "$2" = merge ]; then
  case "$mode" in
    no|yes)
      if [ "$#" -eq 6 ] && [ "$3" = 42 ] && [ "$4" = --squash ] && [ "$5" = --match-head-commit ] && [ "$6" = "$head" ]; then
        : > "$merged_file"
        exit 0
      fi
      ;;
    queue|graphql-queue)
      if [ "$#" -eq 7 ] && [ "$3" = 42 ] && [ "$4" = --squash ] && [ "$5" = --auto ] && [ "$6" = --match-head-commit ] && [ "$7" = "$head" ]; then
        : > "$merged_file"
        exit 0
      fi
      ;;
  esac
  exit 1
fi
if [ "$1" = api ]; then
  if [ "$#" -eq 2 ] && [ "$2" = 'repos/example/repo/branches/main' ]; then
    printf '{"name":"main","commit":{"sha":"%s"},"protection":{"required_status_checks":{"contexts":["unit"],"checks":[{"context":"unit","app_id":15368}]}}}\\n' "$trunk"
    exit 0
  fi
  if [ "$#" -eq 4 ] && [ "$2" = 'repos/example/repo/rules/branches/main?per_page=100' ] && [ "$3" = --paginate ] && [ "$4" = --slurp ]; then
    printf '[[]]\\n'
    exit 0
  fi
  if [ "$#" -eq 12 ] && [ "$2" = graphql ] && [ "$3" = --paginate ] && [ "$4" = --slurp ] && [ "$5" = -f ] && [ "$7" = -f ] && [ "$8" = 'owner=example' ] && [ "$9" = -f ] && [ "\${10}" = 'repo=repo' ] && [ "\${11}" = -f ] && [ "\${12}" = "oid=$head" ]; then
    case "$6" in
      query=*)
        set -f; old_ifs="$IFS"; IFS=' 	
'; norm_q=''
        for w in \${6#query=}; do norm_q="\${norm_q:+$norm_q }$w"; done
        IFS="$old_ifs"; set +f
        if [ "$norm_q" = 'query($owner:String!, $repo:String!, $oid:GitObjectID!, $endCursor:String) { repository(owner:$owner,name:$repo) { object(oid:$oid) { ... on Commit { oid statusCheckRollup { contexts(first:100,after:$endCursor) { totalCount nodes { __typename ... on CheckRun { name status conclusion checkSuite { app { databaseId } } } ... on StatusContext { context state } } pageInfo { hasNextPage endCursor } } } } } } }' ]; then
          printf '[{"data":{"repository":{"object":{"oid":"%s","statusCheckRollup":{"contexts":{"nodes":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS","checkSuite":{"app":{"databaseId":15368}}}],"totalCount":1,"pageInfo":{"hasNextPage":false}}}}}}}]\\n' "$head"
          exit 0
        fi
        ;;
    esac
    exit 1
  fi
  if [ "$#" -eq 10 ] && [ "$2" = graphql ] && [ "$3" = -f ] && [ "$4" = 'query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){state baseRefName headRefOid mergeQueueEntry{state headCommit{oid}}}}}' ] && [ "$5" = -f ] && [ "$6" = 'owner=example' ] && [ "$7" = -f ] && [ "$8" = 'name=repo' ] && [ "$9" = -F ] && [ "\${10}" = 'number=42' ]; then
    if [ "$mode" = 'graphql-queue' ]; then
      printf '{"data":{"repository":{"pullRequest":{"baseRefName":"main","headRefOid":"%s","statusCheckRollup":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS"}],"state":"OPEN","mergeQueueEntry":{"state":"QUEUED","headCommit":{"oid":"%s"}}}}}}\\n' "$head" "$head"
    else
      printf '{"data":{"repository":{"pullRequest":{"baseRefName":"main","headRefOid":"%s","statusCheckRollup":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS"}],"state":"OPEN","mergeQueueEntry":null}}}}\\n' "$head"
    fi
    exit 0
  fi
  exit 1
fi
exit 1
`, { mode: 0o700 });
  }
  env.PATH = [bin, env.PATH ?? env.Path ?? ''].join(delimiter);
  const repoView = JSON.parse(execFileSync('gh', ['repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url'], {
    cwd: join(root, 'repo'), env, encoding: 'utf8',
  })) as { nameWithOwner: string; defaultBranchRef: { name: string; target: { oid: string } } };
  assert.deepEqual(repoView, { nameWithOwner: 'example/repo', defaultBranchRef: { name: 'main', target: { oid: git('rev-parse', 'main') } } });
  assert.throws(() => execFileSync('gh', ['repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url', '--repo', 'wrong/repo'], {
    cwd: join(root, 'repo'), env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }));
  const prRead = JSON.parse(execFileSync('gh', ['pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid,statusCheckRollup'], {
    cwd: join(root, 'repo'), env, encoding: 'utf8',
  })) as { number: number; state: string; baseRefName: string; headRefOid: string; headRefName: string; baseRefOid: string };
  assert.equal(prRead.number, 42);
  assert.equal(prRead.state, 'OPEN');
  assert.equal(prRead.baseRefName, 'main');
  assert.equal(prRead.baseRefOid, git('rev-parse', 'main'));
  assert.equal(prRead.headRefName, 'topic');
  assert.equal(prRead.headRefOid, head);
  assert.throws(() => execFileSync('gh', ['pr', 'view', '43', '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid,statusCheckRollup'], {
    cwd: join(root, 'repo'), env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }));
  assert.throws(() => execFileSync('gh', ['pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid,statusCheckRollup', '-R', 'wrong/repo'], {
    cwd: join(root, 'repo'), env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }));
  const branch = JSON.parse(execFileSync('gh', ['api', 'repos/example/repo/branches/main'], {
    cwd: join(root, 'repo'), env, encoding: 'utf8',
  })) as { commit: { sha: string } };
  assert.equal(branch.commit.sha, git('rev-parse', 'main'));
  assert.notEqual(branch.commit.sha, head);
  const requiredQuery = 'query($owner:String!, $repo:String!, $oid:GitObjectID!, $endCursor:String) { repository(owner:$owner,name:$repo) { object(oid:$oid) { ... on Commit { oid statusCheckRollup { contexts(first:100,after:$endCursor) { totalCount nodes { __typename ... on CheckRun { name status conclusion checkSuite { app { databaseId } } } ... on StatusContext { context state } } pageInfo { hasNextPage endCursor } } } } } } }';
  const identity = JSON.parse(execFileSync('gh', ['api', 'graphql', '--paginate', '--slurp', '-f', `query=${requiredQuery}`,
    '-f', 'owner=example', '-f', 'repo=repo', '-f', `oid=${head}`], { cwd: join(root, 'repo'), env, encoding: 'utf8' })) as
    Array<{ data: { repository: { object: { oid: string } } } }>;
  assert.equal(identity[0]?.data.repository.object.oid, head);
  const queueQuery = 'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){state baseRefName headRefOid mergeQueueEntry{state headCommit{oid}}}}}';
  const queueRead = JSON.parse(execFileSync('gh', ['api', 'graphql', '-f', `query=${queueQuery}`, '-f', 'owner=example',
    '-f', 'name=repo', '-F', 'number=42'], { cwd: join(root, 'repo'), env, encoding: 'utf8' })) as
    { data: { repository: { pullRequest: { headRefOid: string; mergeQueueEntry: unknown } } } };
  assert.equal(queueRead.data.repository.pullRequest.headRefOid, head);
  assert.equal(queueRead.data.repository.pullRequest.mergeQueueEntry, null);
  assert.throws(() => execFileSync('gh', ['api', 'graphql', '-f', 'query={ viewer { login } }', '-f', 'owner=example',
    '-f', 'name=repo', '-F', 'number=42'], { cwd: join(root, 'repo'), env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  assert.throws(() => execFileSync('gh', ['api', 'repos/example/repo/unexpected'], {
    cwd: join(root, 'repo'), env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }));
  assert.throws(() => execFileSync('gh', ['pr', 'merge', '42', '--squash', '--match-head-commit', head], {
    cwd: join(root, 'repo'), env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }));
  env.CONFIRM_MERGE = 'no';
  execFileSync('gh', ['pr', 'merge', '42', '--squash', '--match-head-commit', head], {
    cwd: join(root, 'repo'), env, encoding: 'utf8',
  });
  assert.equal(existsSync(merged), true);
  rmSync(merged);
  delete env.CONFIRM_MERGE;
  env.CONFIRM_MERGE = 'yes';
  execFileSync('gh', ['pr', 'merge', '42', '--squash', '--match-head-commit', head], {
    cwd: join(root, 'repo'), env, encoding: 'utf8',
  });
  const confirmedPr = JSON.parse(execFileSync('gh', ['pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,mergeCommit'], {
    cwd: join(root, 'repo'), env, encoding: 'utf8',
  })) as { state: string; baseRefName: string; headRefOid: string; mergeCommit: { oid: string } };
  assert.equal(confirmedPr.state, 'MERGED');
  assert.equal(confirmedPr.baseRefName, 'main');
  assert.equal(confirmedPr.headRefOid, head);
  assert.equal(confirmedPr.mergeCommit.oid, head);
  rmSync(merged);
  delete env.CONFIRM_MERGE;
  assert.partialDeepStrictEqual(await json(check), { action: 'merge', overlappingFiles: [] });
  assert.partialDeepStrictEqual(await json(merge), { result: { status: 'verified' } });
  assert.partialDeepStrictEqual(await json([...merge, '--mode', 'full', '--dry-run'], 1), { result: { status: 'dry-run' } });
  assert.partialDeepStrictEqual(await json(['land', 'check', '--pr', '43'], 1), { action: 'blocked-no-verdict' });
  env.CONFIRM_MERGE = 'no';
  assert.partialDeepStrictEqual(await json([...merge, '--mode', 'full'], 1), { result: { status: 'unconfirmed' } });
  env.CONFIRM_MERGE = 'yes';
  rmSync(merged);
  assert.partialDeepStrictEqual(await json([...merge, '--mode', 'full']), {
    result: { status: 'merged', baseRefName: 'main', mergedAt: '2026-12-05T00:00:00Z' },
  });
  env.CONFIRM_MERGE = 'queue';
  rmSync(merged);
  env.SVEGA_PR_HEAD_SHA = head;
  const trunk = git('rev-parse', 'main');
  env.SVEGA_MERGE_GROUP_BASE_SHA = trunk;
  env.SVEGA_MERGE_GROUP_SHA = git('commit-tree', git('merge-tree', '--write-tree', trunk, head), '-p', trunk, '-p', head, '-m', 'queue');
  assert.partialDeepStrictEqual(await json([...merge, '--mode', 'full', '--merge-queue'], 1), { result: { status: 'blocked' } });
  assert.equal(existsSync(merged), false);
  assert.partialDeepStrictEqual(await json(['pr', 'verify-features', '--pr', '42', '--by', 'reviewer']), { valid: true });
  assert.partialDeepStrictEqual(await json([...merge, '--mode', 'full', '--merge-queue']), {
    result: { status: 'pending-auto-merge', baseRefName: 'main', headRefOid: head },
  });
  env.CONFIRM_MERGE = 'graphql-queue';
  rmSync(merged);
  assert.partialDeepStrictEqual(await json([...merge, '--mode', 'full', '--merge-queue']), {
    result: { status: 'queued', baseRefName: 'main', headRefOid: head },
  });

  git('switch', '-q', 'main');
  commit('shared.txt', 'Trunk overlap\n', 'Update shared file on trunk');
  git('switch', '-q', 'topic');
  assert.partialDeepStrictEqual(await json(check, 1), { action: 'rebase-required', overlappingFiles: ['shared.txt'] });
  assert.partialDeepStrictEqual(await json([...check, '--base', base, '--head', 'topic', '--trunk', 'main', '--rebased', '2'], 1), {
    action: 'hold-third-rebase',
  });
  const divergentBase = await cli(...check, '--base', 'main');
  assert.equal(divergentBase.status, 1, divergentBase.stdout);
  assert.match(divergentBase.stderr, /merge base of the PR head and trunk/i);
  assert.equal(git('status', '--porcelain'), '');
});

test('fleet audits live side effects, suppresses quiet ticks, and reports yield, cost, and reverts', async (t) => {
  const { root, git, cli, json, commit } = fixture(t);
  const add = (id: string, ...flags: string[]) => json([
    'fleet', 'add', '--id', id, '--title', id, '--branch', id, '--owner', 'builder', ...flags,
  ]);
  const update = (id: string, ...flags: string[]) => json(['fleet', 'update', '--id', id, ...flags]);
  await add('stalled', '--stage', 'build', '--stuck-after-ms', '1');
  await add('waiting', '--stage', 'verify', '--stuck-after-ms', '1');
  await add('moving', '--stage', 'repro', '--model', 'builder-model');
  await add('shipped', '--model', 'builder-model');
  await add('reverted', '--model', 'builder-model');
  await update('moving', '--stage', 'build', '--repro', 'Verified the bug', '--rebased', '1');
  await update('shipped', '--stage', 'verify', '--pr', '7');
  await update('shipped', '--stage', 'merged', '--attempts', '1', '--cost', '1.5', '--duration-ms', '300');
  await update('reverted', '--stage', 'land', '--pr', '8');
  await update('reverted', '--stage', 'merged', '--attempts', '2', '--cost', '2', '--duration-ms', '600', '--reverted');
  const head = commit('change.txt', 'Test fixture\n', 'Add verified change');
  await json([...recordArgs('7'), '--base', 'HEAD^', '--model', 'review-model', '--cost', '0.5']);

  const now = '2099-01-01T00:00:00.000Z';
  const later = '2099-01-01T00:00:01.000Z';
  const path = join(root, 'observations.json');
  const observe = (trailAt: string) => writeFileSync(path, JSON.stringify({
    waiting: { waitingOnHuman: true }, moving: { pushedSha: head, trailAt, ciState: 'pending' },
  }));
  observe(now);
  const options = ['--observations', '../observations.json'];
  assert.partialDeepStrictEqual(await json(['fleet', 'audit', ...options, '--now', now]), {
    changedSinceLastTick: true, replaceIds: [], waitingIds: ['waiting'],
  });
  const audit = ['fleet', 'audit', ...options, '--now', later];
  assert.partialDeepStrictEqual(await json(audit), { changedSinceLastTick: true, replaceIds: ['stalled'], waitingIds: ['waiting'] });
  observe('2098-12-31T23:59:00.000Z');
  assert.partialDeepStrictEqual(await json(audit), { changedSinceLastTick: false, replaceIds: ['stalled'], waitingIds: ['waiting'] });
  const quiet = await cli(...audit);
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.match(quiet.stdout, /no liveness changes/i);
  const items = await json(['fleet', 'list']);
  assert.ok(Array.isArray(items));
  assert.partialDeepStrictEqual(items.find((item: unknown) => typeof item === 'object' && item !== null
    && 'id' in item && item.id === 'moving'), {
    stage: 'build', lastPushedSha: head, lastTrailAt: now, reproEvidence: 'Verified the bug', rebasedCount: 1,
  });
  assert.partialDeepStrictEqual(await json(['fleet', 'metrics']), {
    totalItems: 5, mergedCount: 2, revertedCount: 1, revertRate: 0.5, firstPassYield: 0.2,
    totalEstimatedCostUsd: 4, avgCostPerMergedUsd: 2, avgDurationMs: 450,
    byModel: { 'builder-model': { runs: 3, passes: 2, firstPassCount: 1, totalCostUsd: 3.5 },
      'review-model': { runs: 1, passes: 1, firstPassRate: 1, totalCostUsd: 0.5 } },
  });
  const summary = await cli('fleet', 'summary', ...options);
  assert.equal(summary.status, 0, summary.stderr);
  assert.match(summary.stdout, /^# Fleet brief/);
  assert.match(summary.stdout, /Revert rate 50\.0%/);
  assert.match(summary.stdout, /First-pass yield 20\.0%/);
  assert.match(summary.stdout, /## Waiting for an operator decision[\s\S]*waiting/);
  assert.partialDeepStrictEqual(await json(['fleet', 'summary', ...options]), {
    audit: { waitingIds: ['waiting'] }, metrics: { mergedCount: 2 },
  });
  const removedAlias = await cli('fleet', 'ketchup', ...options);
  assert.equal(removedAlias.status, 1);
  assert.match(removedAlias.stderr, /Parallel-tasks action/);
  assert.equal(git('status', '--porcelain'), '');
});

test('fleet audit gives new items a first observation window and preserves fresh pushes across ticks', async (t) => {
  const { root, git, json } = fixture(t);
  await json(['fleet', 'add', '--id', 'fresh', '--title', 'New task', '--branch', 'fresh', '--owner', 'builder',
    '--stuck-after-ms', '1000']);
  await json(['fleet', 'add', '--id', 'moving', '--title', 'Active task', '--branch', 'moving', '--owner', 'builder',
    '--stuck-after-ms', '1000']);
  const head = git('rev-parse', 'HEAD');
  const observation = join(root, 'observations.json');
  writeFileSync(observation, JSON.stringify({ moving: { pushedSha: head } }));
  const now = Date.now() + 10_000;
  const audit = (at: number) => json(['fleet', 'audit', '--observations', observation, '--now', new Date(at).toISOString()]);
  assert.partialDeepStrictEqual(await audit(now), {
    replaceIds: [], items: [{ id: 'fresh', health: 'healthy' }, { id: 'moving', health: 'healthy' }],
  });
  assert.partialDeepStrictEqual(await audit(now + 1), {
    replaceIds: [], items: [{ id: 'fresh', health: 'healthy' }, { id: 'moving', health: 'healthy' }],
  });
  assert.partialDeepStrictEqual(await audit(now + 1001), {
    replaceIds: ['fresh', 'moving'], items: [{ id: 'fresh', health: 'stuck' }, { id: 'moving', health: 'stuck' }],
  });
  const directUpdated = await json(['fleet', 'update', '--id', 'fresh', '--pushed-sha', head]);
  assert.ok(typeof directUpdated === 'object' && directUpdated !== null && 'lastPushedAt' in directUpdated
    && typeof directUpdated.lastPushedAt === 'string');
  const pushedAtMs = Date.parse(directUpdated.lastPushedAt);
  writeFileSync(observation, JSON.stringify({}));
  assert.partialDeepStrictEqual(await audit(pushedAtMs + 500), {
    items: [{ id: 'fresh', health: 'healthy' }, { id: 'moving', health: 'healthy' }],
  });
  assert.partialDeepStrictEqual(await audit(now + 2000), {
    items: [{ id: 'fresh', health: 'stuck' }, { id: 'moving', health: 'stuck' }],
  });
});

test('fleet rejects adding merged items directly, replaces owners, and requires verification before merge', async (t) => {
  const { cli, json } = fixture(t);
  const directMerged = await cli('fleet', 'add', '--id', 'bad', '--title', 'Bad', '--branch', 'bad', '--owner', 'builder', '--stage', 'merged');
  assert.equal(directMerged.status, 1, directMerged.stdout);
  assert.match(directMerged.stderr, /merged stage/i);
  await json(['fleet', 'add', '--id', 'task', '--title', 'Task', '--branch', 'topic', '--owner', 'original',
    '--model', 'original-model', '--stage', 'repro']);
  const update = ['fleet', 'update', '--id', 'task'];
  assert.partialDeepStrictEqual(await json([...update, '--owner', 'replacement', '--model', 'replacement-model']), {
    ownerId: 'replacement', ownerModel: 'replacement-model', stage: 'repro',
  });
  assert.partialDeepStrictEqual(await json([...update, '--stage', 'build', '--non-bug']), { stage: 'build' });
  const merge = await cli(...update, '--stage', 'merged', '--pr', '12');
  assert.equal(merge.status, 1, merge.stdout);
  assert.match(merge.stderr, /cannot merge from build/);
  assert.partialDeepStrictEqual(await json(['fleet', 'list']), [{ ownerId: 'replacement', ownerModel: 'replacement-model', stage: 'build' }]);
});

test('evolve apply rejects an unknown rule ID without changing the pack', async (t) => {
  const { root, cli } = fixture(t);
  const pack = join(root, 'svega-pack.json');
  const manifest = JSON.stringify({ version: 1, id: 'evolved-policy', name: 'Evolved policy', scope: 'team' });
  writeFileSync(pack, manifest);
  const result = await cli('evolve', 'apply', '--pack', pack, '--ids', 'unknown-id');
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /unknown evolved rule IDs: unknown-id/i);
  assert.equal(readFileSync(pack, 'utf8'), manifest);
});

test('evolve mines mistakes and turns them into active pack rules without editing the target repo', async (t) => {
  const { root, cwd, env, git, cli, json, commit } = fixture(t);
  mkdirSync(join(cwd, 'migrations'));
  commit('migrations/schema.sql', 'SELECT 1;\n', 'Add schema');
  commit('migrations/schema.sql', 'SELECT 2;\n', 'Try first schema change');
  git('revert', '--no-edit', 'HEAD');
  commit('migrations/schema.sql', 'SELECT 3;\n', 'Try second schema change');
  git('revert', '--no-edit', 'HEAD');
  commit('migrations/schema.sql', 'SELECT 4;\n', 'fix: correct schema');
  commit('AGENTS.md', '- Do not edit `migrations/schema.sql`.\n- Do not add `@ts-nocheck`.\n', 'Document guard rules');
  const trail = resolveOutcomeDir(resolveCachePaths('generic', computeWorktreeId(realpathSync(cwd)), env));
  mkdirSync(trail, { recursive: true });
  writeFileSync(join(trail, 'trail.jsonl'), JSON.stringify({
    jobId: 'rejected-schema-change', status: 'rejected', summary: 'Rejected an unsafe schema edit', files: ['migrations/schema.sql'],
  }) + '\n');

  const id = 'evolve/protect/migrations';
  const mine = ['evolve', 'mine', '--lookback', '20', '--min-occurrences', '2'];
  assert.partialDeepStrictEqual(await json(mine), {
    scannedTrailEntries: 1,
    mistakeClasses: [{ id, count: 4, evidence: [
      { source: 'git-fix' }, { source: 'git-revert' }, { source: 'git-revert' }, { source: 'trail-reject' },
    ] }],
    proseAudit: [{ file: 'AGENTS.md', line: 2, alreadyEnforcedBy: 'svega suppression audit' }],
  });
  const markdown = await cli(...mine, '--format', 'markdown');
  assert.equal(markdown.status, 0, markdown.stderr);
  assert.match(markdown.stdout, /^# Evolve report/m);
  assert.match(markdown.stdout, /## Mistake classes/);

  const packDir = join(root, 'policy');
  const packPath = join(packDir, 'svega-pack.json');
  const manifest = JSON.stringify({ version: 1, id: 'evolved-policy', name: 'Evolved policy', scope: 'team' });
  mkdirSync(packDir);
  writeFileSync(packPath, manifest);
  await json(['pack', 'add', packDir]);
  const apply = ['evolve', 'apply', '--pack', '../policy', '--ids', id, '--lookback', '20', '--min-occurrences', '2'];
  const preview = await json([...apply, '--dry-run']);
  assert.partialDeepStrictEqual(preview, { dryRun: true, addedRuleIds: [id] });
  assert.doesNotMatch(JSON.stringify(preview), /repinRequired/);
  assert.equal(readFileSync(packPath, 'utf8'), manifest);
  assert.partialDeepStrictEqual(await json(apply), { dryRun: false, addedRuleIds: [id], repinRequired: true });
  const written = readFileSync(packPath, 'utf8');
  assert.partialDeepStrictEqual(JSON.parse(written), {
    guard: { protectedPaths: [{ id, pattern: 'migrations', enforce: 'locked' }] },
  });
  const reapplied = await json([...apply, '--pack', packPath]);
  assert.partialDeepStrictEqual(reapplied, { addedRuleIds: [] });
  assert.doesNotMatch(JSON.stringify(reapplied), /repinRequired/);
  assert.equal(readFileSync(packPath, 'utf8'), written);

  await json(['pack', 'sync', '--force']);
  assert.deepEqual(await json(['evolve', 'audit-prose']), [{
    file: 'AGENTS.md', line: 1, text: '- Do not edit `migrations/schema.sql`.', alreadyEnforcedBy: id,
  }, {
    file: 'AGENTS.md', line: 2, text: '- Do not add `@ts-nocheck`.', alreadyEnforcedBy: 'svega suppression audit',
  }]);
  const filePath = realpathSync(join(cwd, 'migrations/schema.sql'));
  const hook = spawnSync(process.execPath, [cliPath, '--cwd', cwd, 'hook', 'claude', '--json'], {
    env, encoding: 'utf8', input: JSON.stringify({ cwd, tool_name: 'Write', tool_input: { file_path: filePath } }),
  });
  assert.ifError(hook.error);
  assert.equal(hook.status, 2, hook.stderr || hook.stdout);
  assert.partialDeepStrictEqual(JSON.parse(hook.stdout), { allow: false, verdict: { action: 'block', ruleId: id, locked: true } });
  assert.equal(git('status', '--porcelain'), '');
});
