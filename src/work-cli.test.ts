import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { requiredCiFixture } from './core/required-ci.test.fixture.js';
import { defaultWorkStorePath, workArtifactsDir } from './core/work.js';
import { envWithoutGh, makeFixture } from './work-cli.test.fixture.js';

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function lastNonEmptyLine(stdout: string): string {
  return stdout.trimEnd().split('\n').filter((line) => line.trim().length > 0).at(-1) ?? '';
}

let sharedWorkCliGhShim: string | undefined;

function getSharedWorkCliGhShim(): string {
  if (sharedWorkCliGhShim !== undefined) return sharedWorkCliGhShim;
  const dir = mkdtempSync(join(tmpdir(), 'svega-work-cli-gh-'));
  process.once('exit', () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const shim = join(dir, 'gh');
  writeFileSync(shim, `#!/bin/sh
set -eu
PATH="/usr/bin:/bin:\${PATH-}"
bin_dir="\${0%/*}"
flag_file="$bin_dir/merged.flag"
api_helper="$bin_dir/gh-api.cjs"
{
  read -r mode || [ -n "$mode" ]
  read -r branch || [ -n "$branch" ]
  read -r head || [ -n "$head" ]
  read -r trunk || [ -n "$trunk" ]
} < "$bin_dir/gh-state"
if [ "$#" -ge 2 ] && [ "$1" = api ]; then
  for a in "$@"; do
    case "$a" in --hostname|--hostname=*) exec '${process.execPath}' "$api_helper" "$@" ;; esac
  done
  if [ "$#" -eq 2 ] && [ "$2" = 'repos/org/repo/branches/main' ]; then
    printf '{"name":"main","commit":{"sha":"%s"},"protection":{"required_status_checks":{"contexts":["unit"],"checks":[{"context":"unit","app_id":15368}]}}}' "$trunk"
    exit 0
  fi
  if [ "$#" -eq 4 ] && [ "$2" = 'repos/org/repo/rules/branches/main?per_page=100' ] && [ "$3" = --paginate ] && [ "$4" = --slurp ]; then
    printf '[[]]'
    exit 0
  fi
  if [ "$#" -eq 12 ] && [ "$2" = graphql ] && [ "$3" = --paginate ] && [ "$4" = --slurp ] && [ "$5" = -f ] && [ "$7" = -f ] && [ "$8" = 'owner=org' ] && [ "$9" = -f ] && [ "\${10}" = 'repo=repo' ] && [ "\${11}" = -f ] && [ "\${12}" = "oid=$head" ]; then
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
          printf '[{"data":{"repository":{"object":{"oid":"%s","statusCheckRollup":{"contexts":{"nodes":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS","checkSuite":{"app":{"databaseId":15368}}}],"totalCount":1,"pageInfo":{"hasNextPage":false}}}}}}}]' "$head"
          exit 0
        fi
        ;;
    esac
  fi
  printf 'unexpected gh args: %s' "$*" >&2
  exit 1
fi
if [ "$#" -ge 2 ] && [ "$1" = repo ] && [ "$2" = view ]; then
  printf '{"defaultBranchRef":{"name":"main","target":{"oid":"%s"}},"nameWithOwner":"org/repo","url":"https://github.com/org/repo"}' "$trunk"
  exit 0
fi
if [ "$#" -ge 2 ] && [ "$1" = pr ] && [ "$2" = merge ]; then
  printf '1' > "$flag_file"
  exit 0
fi
if [ "$#" -ge 2 ] && [ "$1" = pr ] && [ "$2" = view ]; then
  target="\${3-}"
  if [ "$target" != 42 ] && [ "$target" != "$branch" ]; then
    printf 'no pull requests found' >&2
    exit 1
  fi
  if [ -f "$flag_file" ] && [ "$mode" = merged ]; then
    printf '{"number":42,"state":"MERGED","baseRefName":"main","baseRefOid":"%s","headRefOid":"%s","mergedAt":"2026-01-01T06:00:00.000Z","mergeCommit":{"oid":"${'9'.repeat(40)}"},"statusCheckRollup":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS"}]}' "$trunk" "$head"
  else
    printf '{"number":42,"state":"OPEN","baseRefName":"main","baseRefOid":"%s","headRefOid":"%s","mergedAt":null,"mergeCommit":null,"statusCheckRollup":[{"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS"}]}' "$trunk" "$head"
  fi
  exit 0
fi
printf 'unexpected gh args: %s' "$*" >&2
exit 1
`, { mode: 0o755 });
  sharedWorkCliGhShim = shim;
  return shim;
}

function makeFakeGhDir(root: string, behavior: 'merged' | 'open-after-merge', branch: string, headSha: string, trunkSha: string): string {
  const binDir = join(root, `fake-bin-${behavior}`);
  mkdirSync(binDir, { recursive: true });
  const apiHelper = join(binDir, 'gh-api.cjs');
  const scriptPath = join(binDir, 'gh');
  writeFileSync(apiHelper, `const args = process.argv.slice(2);
const requiredCiFixture = (${requiredCiFixture.toString()});
const res = requiredCiFixture(args, { repo: 'org/repo', branch: 'main', head: ${JSON.stringify(headSha)}, trunk: ${JSON.stringify(trunkSha)} });
if (res !== undefined) { process.stdout.write(JSON.stringify(res)); process.exit(0); }
process.stderr.write('unexpected gh args: ' + args.join(' '));
process.exit(1);
`);
  writeFileSync(join(binDir, 'gh-state'), `${behavior}\n${branch}\n${headSha}\n${trunkSha}\n`);
  rmSync(scriptPath, { force: true });
  symlinkSync(getSharedWorkCliGhShim(), scriptPath);
  return binDir;
}

test('fake gh returns required CI reads only for matching fixture arguments', (t) => {
  const fx = makeFixture(t);
  const branch = 'topic/fixture';
  const head = 'a'.repeat(40);
  const trunk = 'b'.repeat(40);
  const binDir = makeFakeGhDir(fx.root, 'merged', branch, head, trunk);
  const gh = join(binDir, 'gh');
  const runGh = (...args: string[]) => spawnSync(gh, args, { encoding: 'utf8' });

  const repoRead = runGh('repo', 'view');
  assert.equal(repoRead.status, 0, repoRead.stderr);
  assert.equal(JSON.parse(repoRead.stdout).nameWithOwner, 'org/repo');
  assert.equal(JSON.parse(repoRead.stdout).defaultBranchRef.target.oid, trunk);

  const branchRead = runGh('api', 'repos/org/repo/branches/main');
  assert.equal(branchRead.status, 0, branchRead.stderr);
  assert.equal(JSON.parse(branchRead.stdout).name, 'main');
  assert.equal(JSON.parse(branchRead.stdout).commit.sha, trunk);
  assert.deepEqual(JSON.parse(branchRead.stdout).protection.required_status_checks.contexts, ['unit']);

  const rulesRead = runGh('api', 'repos/org/repo/rules/branches/main?per_page=100', '--paginate', '--slurp');
  assert.equal(rulesRead.status, 0, rulesRead.stderr);
  assert.deepEqual(JSON.parse(rulesRead.stdout), [[]]);

  const query = 'query($owner:String!, $repo:String!, $oid:GitObjectID!, $endCursor:String) { repository(owner:$owner,name:$repo) { object(oid:$oid) { ... on Commit { oid statusCheckRollup { contexts(first:100,after:$endCursor) { totalCount nodes { __typename ... on CheckRun { name status conclusion checkSuite { app { databaseId } } } ... on StatusContext { context state } } pageInfo { hasNextPage endCursor } } } } } } }';
  const graphRead = runGh('api', 'graphql', '--paginate', '--slurp', '-f', `query=${query}`, '-f', 'owner=org', '-f', 'repo=repo', '-f', `oid=${head}`);
  assert.equal(graphRead.status, 0, graphRead.stderr);
  const graphFixture = JSON.parse(graphRead.stdout)[0].data.repository.object;
  assert.equal(graphFixture.oid, head);
  assert.deepEqual(graphFixture.statusCheckRollup.contexts.nodes[0], {
    __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { app: { databaseId: 15368 } },
  });

  const sourceBranchRead = runGh('api', 'repos/org/repo/branches/topic%2Ffixture');
  assert.notEqual(sourceBranchRead.status, 0);

  const unrelatedQuery = runGh('api', 'graphql', '--paginate', '--slurp', '-f', 'query=query { viewer { login } }', '-f', 'owner=org', '-f', 'repo=repo', '-f', `oid=${head}`);
  assert.notEqual(unrelatedQuery.status, 0);

  const prRead = runGh('pr', 'view', branch);
  assert.equal(prRead.status, 0, prRead.stderr);
  assert.deepEqual(JSON.parse(prRead.stdout).statusCheckRollup[0], {
    __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS',
  });

  const unrelated = runGh('api', 'repos/org/repo/commits/main/status');
  assert.notEqual(unrelated.status, 0);
});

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
  const appProbe = `require('node:test')('value is a positive integer', async () => {
    const { value } = await import('./app.js');
    require('node:assert/strict').ok(Number.isInteger(value) && value > 0);
  });`;
  const probe2 = await fx.run([
    'work', 'repro', 'task-2', '--accept-passing-base', '--', process.execPath, '-e', appProbe,
  ], { env: offlineEnv });
  assert.equal(probe2.code, 0, `${probe2.stdout}\n${probe2.stderr}`);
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
    'work', 'repro', 'task-3', '--accept-passing-base', '--', process.execPath, '-e', appProbe,
  ], { env: offlineEnv });
  assert.equal(probe3.code, 0, `${probe3.stdout}\n${probe3.stderr}`);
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
  const git2 = (...args: string[]) => fx1.git(repo2, ...args);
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
    `require('node:test')('empty is null or an empty array', async () => {
      const { empty } = await import('./search.js');
      require('node:assert/strict').ok(empty === null || (Array.isArray(empty) && empty.length === 0));
    });`,
  ], { env: offlineEnv });
  assert.equal(probe2.code, 0, `${probe2.stdout}\n${probe2.stderr}`);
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
