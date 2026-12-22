import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli } from './cli-main.js';
import { fixture } from './cli-ext.test.fixture.js';
import { initCommittedGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';

const cleanEnv: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
};

function invokePure(...args: string[]) {
  return runCliInProcess(args, { env: cleanEnv });
}

test('check blocks unapproved overlay checks and reports newly added suppressions', async (t) => {
  const { cwd, home } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  writeFileSync(join(cwd, '.svega.json'), JSON.stringify({ checks: [{ id: 'fixture', command: 'printf "fixture ran"' }] }));
  const blocked = await invokePure('check', ...options);
  assert.equal(blocked.code, 1, blocked.stderr);
  assert.doesNotMatch(blocked.stdout, /"stdout": "fixture ran"/);
  assert.match(blocked.stdout, /require.*trust/i);
  assert.equal((await invokePure('trust', 'approve', ...options)).code, 0);
  const passed = await invokePure('check', ...options);
  assert.equal(passed.code, 0, passed.stderr);
  assert.match(passed.stdout, /"tool": "custom"/);
  writeFileSync(join(cwd, 'added.ts'), '// @ts-ignore\nexport {};\n');
  const rejected = await invokePure('check', '--files', 'added.ts', ...options);
  assert.equal(rejected.code, 1, rejected.stderr);
  assert.match(rejected.stdout, /"tool": "suppression"/);
  assert.match(rejected.stdout, /"file": "added.ts"/);
});

test('an external pack check requires both a registered digest and a trusted source', async (t) => {
  const { cwd, home, root } = fixture(t);
  const options = ['--cwd', cwd, '--home', home, '--json'];
  const source = join(root, 'checks.json');
  writeFileSync(source, JSON.stringify({
    version: 1, id: 'team-checks', name: 'Team checks', scope: 'team', checks: [{ id: 'smoke', command: 'exit 0' }],
  }));
  assert.equal((await invokePure('pack', 'add', source, ...options)).code, 0);
  const blocked = await invokePure('check', ...options);
  assert.equal(blocked.code, 1);
  assert.match(blocked.stdout, /requires trust approval for team-checks/);
  assert.equal((await invokePure('trust', 'add-source', source, ...options)).code, 0);
  const accepted = await invokePure('check', ...options);
  assert.equal(accepted.code, 0, accepted.stderr || accepted.stdout);
  writeFileSync(source, JSON.stringify({ version: 1, id: 'team-checks', name: 'Changed', scope: 'team' }));
  const changed = await invokePure('check', ...options);
  assert.equal(changed.code, 1);
  assert.match(changed.stderr, /SHA-256 mismatch/);
});

test('check rejects a cache path inside another linked worktree', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  const linked = join(root, 'linked');
  git('worktree', 'add', '--detach', linked, 'HEAD');
  const cache = join(linked, 'cache');
  let out = '';
  let err = '';
  const status = await runCli(['check', '--cwd', cwd, '--home', home], {
    cwd, env: { ...process.env, SVEGA_CACHE_DIR: cache },
    stdout: (d) => { out += d; }, stderr: (d) => { err += d; },
  });
  assert.equal(status, 1, out);
  assert.match(err, /outside.*worktree/);
  assert.deepEqual(readdirSync(linked), ['.git']);
});

test('pack init defaults to packs/, requires and infers project match.repos, and pack add --trust trusts immediately', async (t) => {
  const { cwd, home, root, git } = fixture(t);
  appendFileSync(join(cwd, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:acme/widget.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n');
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    name: 'widget',
    devDependencies: { typescript: '^5.8.0' },
    scripts: { lint: 'echo ok', test: 'echo ok' },
  }));
  writeFileSync(join(cwd, 'tsconfig.json'), JSON.stringify({ compilerOptions: { lib: ['es5'], types: [] }, files: ['index.ts'] }));
  writeFileSync(join(cwd, 'index.ts'), 'export const n = 1;\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'init');

  const outside = join(root, 'outside');
  mkdirSync(outside);
  const missingRepo = await invokePure('pack', 'init', 'proj', '--scope', 'project', '--cwd', outside, '--home', home);
  assert.equal(missingRepo.code, 1);
  assert.match(missingRepo.stderr, /--match-repo/);

  const teamInit = await invokePure('pack', 'init', 'shared', '--scope', 'team', '--cwd', outside, '--home', home, '--json');
  assert.equal(teamInit.code, 0, teamInit.stderr);
  assert.equal(JSON.parse(teamInit.stdout).path, join(home, '.config', 'svega', 'packs', 'shared', 'svega-pack.json'));

  const projInit = await invokePure('pack', 'init', 'acme-widget', '--scope', 'project', '--cwd', cwd, '--home', home);
  assert.equal(projInit.code, 0, projInit.stderr);
  assert.match(projInit.stdout, /Applies to: acme\/widget/);
  const packDir = join(home, '.config', 'svega', 'packs', 'acme-widget');
  const packPath = join(packDir, 'svega-pack.json');
  const manifest = JSON.parse(readFileSync(packPath, 'utf8'));
  assert.deepEqual(manifest.match, { repos: ['acme/widget'] });
  writeFileSync(packPath, JSON.stringify({
    ...manifest,
    checks: [{ id: 'lint', command: 'npm run lint' }],
    tests: { unit: { command: 'npm run test' } },
  }, null, 2));

  const added = await invokePure('pack', 'add', packDir, '--trust', '--cwd', cwd, '--home', home);
  assert.equal(added.code, 0, added.stderr);
  assert.match(added.stdout, /and trusted source/);

  const gated = await invokePure('check', '--cwd', cwd, '--home', home);
  assert.equal(gated.code, 0, gated.stderr);
  assert.match(gated.stdout, /Check setup\s+Custom checks, tests or workflows configured/);
  assert.doesNotMatch(gated.stdout, /Not gated:/);
  assert.doesNotMatch(gated.stdout, /Next:/);

  const otherRepo = join(root, 'other-repo');
  initCommittedGitRepo(otherRepo, { 'README.md': 'hi\n' }, 'init');
  const otherExplain = await invokePure('pack', 'explain', '--cwd', otherRepo, '--home', home);
  assert.equal(otherExplain.code, 0, otherExplain.stderr);
  assert.doesNotMatch(otherExplain.stdout, /acme-widget/);
});

test('untrusted pack check prints actionable Run: fix and trust status reports blocked packs', async (t) => {
  const { cwd, home, root } = fixture(t);
  const packDir = join(root, 'untrusted-pack');
  mkdirSync(packDir);
  writeFileSync(join(packDir, 'svega-pack.json'), JSON.stringify({
    version: 1, id: 'team-gate', name: 'Team Gate', scope: 'team',
    checks: [{ id: 'smoke', command: 'exit 0' }],
  }));
  assert.equal((await invokePure('pack', 'add', packDir, '--cwd', cwd, '--home', home)).code, 0);

  const blocked = await invokePure('check', '--cwd', cwd, '--home', home);
  assert.equal(blocked.code, 1);
  assert.match(blocked.stdout, /Run: svega trust add-source '/);

  const statusBefore = await invokePure('trust', 'status', '--cwd', cwd, '--home', home);
  assert.equal(statusBefore.code, 0, statusBefore.stderr);
  assert.match(statusBefore.stdout, /Pack trust — 1 pack blocked/);
  assert.match(statusBefore.stdout, /Run: svega trust add-source '/);

  const trustAdded = await invokePure('trust', 'add-source', packDir, '--cwd', cwd, '--home', home);
  assert.equal(trustAdded.code, 0, trustAdded.stderr);
  assert.match(trustAdded.stdout, /Pack trust — 1 applied pack trusted/);

  const unblocked = await invokePure('check', '--cwd', cwd, '--home', home);
  assert.equal(unblocked.code, 0, unblocked.stderr);
});

test('upgrade --check-remote queries stubbed upstream, enforces mutual exclusion, and handles errors cleanly', async (t) => {
  const { cwd, home } = fixture(t);

  async function runWithFetch(argv: readonly string[], remoteFetch?: typeof fetch) {
    let stdout = '';
    let stderr = '';
    const code = await runCli(argv, {
      cwd,
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache') },
      stdout: (chunk) => { stdout += chunk; },
      stderr: (chunk) => { stderr += chunk; },
      remoteInstallInfo: { installMethod: 'checkout', installedCommit: '0'.repeat(40), dirtyCheckout: false, branch: 'main' },
      ...(remoteFetch === undefined ? {} : { remoteFetch }),
    });
    return { code, stdout, stderr };
  }

  const conflictApply = await runWithFetch(['upgrade', '--check-remote', '--apply']);
  assert.equal(conflictApply.code, 1);
  assert.match(conflictApply.stderr, /cannot be combined/);

  const conflictAllPacks = await runWithFetch(['upgrade', '--check-remote', '--all-packs']);
  assert.equal(conflictAllPacks.code, 1);
  assert.match(conflictAllPacks.stderr, /cannot be combined/);

  const orphanChannel = await runWithFetch(['upgrade', '--channel', 'github-main']);
  assert.equal(orphanChannel.code, 1);
  assert.match(orphanChannel.stderr, /requires --check-remote/);

  const upstreamSha = 'f'.repeat(40);
  const ghRes = await runWithFetch(
    ['upgrade', '--check-remote', '--channel', 'github-main', '--json'],
    (async () => new Response(JSON.stringify({ sha: upstreamSha }), { status: 200 })) as typeof fetch,
  );
  assert.equal(ghRes.code, 0);
  const ghJson = JSON.parse(ghRes.stdout);
  assert.equal(ghJson.channel, 'github-main');
  assert.equal(ghJson.observedUpstream, upstreamSha);
  assert.ok(ghJson.comparison === 'equal' || ghJson.comparison === 'different' || ghJson.comparison === 'unknown');

  const npmNewer = await runWithFetch(
    ['upgrade', '--check-remote', '--channel', 'npm-latest', '--json'],
    (async () => new Response(JSON.stringify({ version: '99.0.0' }), { status: 200 })) as typeof fetch,
  );
  assert.equal(npmNewer.code, 0);
  const npmNewerJson = JSON.parse(npmNewer.stdout);
  assert.equal(npmNewerJson.comparison, 'newer-available');
  assert.equal(npmNewerJson.observedUpstream, '99.0.0');

  const npm404 = await runWithFetch(
    ['upgrade', '--check-remote', '--channel', 'npm-latest', '--json'],
    (async () => new Response('Not Found', { status: 404 })) as typeof fetch,
  );
  assert.equal(npm404.code, 1);
  assert.equal(JSON.parse(npm404.stdout).comparison, 'unknown');

  const rateLimit = await runWithFetch(
    ['upgrade', '--check-remote', '--channel', 'github-main', '--json'],
    (async () => new Response('Too Many Requests', { status: 429 })) as typeof fetch,
  );
  assert.equal(rateLimit.code, 1);
  assert.equal(JSON.parse(rateLimit.stdout).comparison, 'unknown');
});
