import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { resolvePackSource } from './core/pack-sources.js';
import { landingEnvironment, landingFeature } from './cli-landing.test.fixture.js';
import { dispatchAgentJobs } from './runners/agent-dispatch.js';
import { requiredCiFixture } from './core/required-ci.test.fixture.js';
import { fixture, recordArgs } from './inverted-pyramid.test.fixture.js';

const execFileAsync = promisify(execFile);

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
  const repoDir = join(root, 'repo');
  const ghOut = async (args: string[]) => (await execFileAsync('gh', args, { cwd: repoDir, env, encoding: 'utf8' })).stdout;
  const ghFail = (args: string[]) => assert.rejects(execFileAsync('gh', args, { cwd: repoDir, env, encoding: 'utf8' }));
  const requiredQuery = 'query($owner:String!, $repo:String!, $oid:GitObjectID!, $endCursor:String) { repository(owner:$owner,name:$repo) { object(oid:$oid) { ... on Commit { oid statusCheckRollup { contexts(first:100,after:$endCursor) { totalCount nodes { __typename ... on CheckRun { name status conclusion checkSuite { app { databaseId } } } ... on StatusContext { context state } } pageInfo { hasNextPage endCursor } } } } } } }';
  const queueQuery = 'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){state baseRefName headRefOid mergeQueueEntry{state headCommit{oid}}}}}';
  const mainOid = git('rev-parse', 'main');
  const [rawRepoView, rawPrRead, rawBranch, rawIdentity, rawQueueRead] = await Promise.all([
    ghOut(['repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url']),
    ghOut(['pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid,statusCheckRollup']),
    ghOut(['api', 'repos/example/repo/branches/main']),
    ghOut(['api', 'graphql', '--paginate', '--slurp', '-f', `query=${requiredQuery}`, '-f', 'owner=example', '-f', 'repo=repo', '-f', `oid=${head}`]),
    ghOut(['api', 'graphql', '-f', `query=${queueQuery}`, '-f', 'owner=example', '-f', 'name=repo', '-F', 'number=42']),
    ghFail(['repo', 'view', '--json', 'defaultBranchRef,nameWithOwner,url', '--repo', 'wrong/repo']),
    ghFail(['pr', 'view', '43', '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid,statusCheckRollup']),
    ghFail(['pr', 'view', '42', '--json', 'state,mergedAt,baseRefName,headRefOid,baseRefOid,statusCheckRollup', '-R', 'wrong/repo']),
    ghFail(['api', 'graphql', '-f', 'query={ viewer { login } }', '-f', 'owner=example', '-f', 'name=repo', '-F', 'number=42']),
    ghFail(['api', 'repos/example/repo/unexpected']),
    ghFail(['pr', 'merge', '42', '--squash', '--match-head-commit', head]),
  ]);
  assert.deepEqual(JSON.parse(rawRepoView), { nameWithOwner: 'example/repo', defaultBranchRef: { name: 'main', target: { oid: mainOid } } });
  const prRead = JSON.parse(rawPrRead) as { number: number; state: string; baseRefName: string; headRefOid: string; headRefName: string; baseRefOid: string };
  assert.equal(prRead.number, 42);
  assert.equal(prRead.state, 'OPEN');
  assert.equal(prRead.baseRefName, 'main');
  assert.equal(prRead.baseRefOid, mainOid);
  assert.equal(prRead.headRefName, 'topic');
  assert.equal(prRead.headRefOid, head);
  const branch = JSON.parse(rawBranch) as { commit: { sha: string } };
  assert.equal(branch.commit.sha, mainOid);
  assert.notEqual(branch.commit.sha, head);
  const identity = JSON.parse(rawIdentity) as Array<{ data: { repository: { object: { oid: string } } } }>;
  assert.equal(identity[0]?.data.repository.object.oid, head);
  const queueRead = JSON.parse(rawQueueRead) as { data: { repository: { pullRequest: { headRefOid: string; mergeQueueEntry: unknown } } } };
  assert.equal(queueRead.data.repository.pullRequest.headRefOid, head);
  assert.equal(queueRead.data.repository.pullRequest.mergeQueueEntry, null);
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
