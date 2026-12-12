import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { runGenericTest } from './generic.js';
import { issueVerifiedCandidate } from './verified-candidate.js';

const withheld = [
  'SVEGA_SIGNING_KEY', 'SVEGA_VERIFIER_SIGNING_KEY', 'SVEGA_ROOT_SIGNING_KEY',
  'SVEGA_EXPECTED_JSON', 'SVEGA_BEFORE_JSON',
];

test('O4 Git children inherit no signing key or observation oracle', { skip: process.platform === 'win32' }, async (t) => {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'svega-signing-env-'));
  const saved = { ...process.env };
  t.after(async () => {
    process.env = saved;
    await rm(parent, { recursive: true, force: true });
  });
  const root = join(parent, 'repo');
  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(parent, 'init', '-q', '-b', 'main', root);
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test');
  const commit = async (content: string): Promise<string> => {
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src', 'app.txt'), content);
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'change');
    return git(root, 'rev-parse', 'HEAD');
  };
  const baseSha = await commit('broken\n');
  const headSha = await commit('fixed\n');

  const bin = join(parent, 'bin');
  const inherited = join(parent, 'inherited.log');
  const calls = join(parent, 'calls.log');
  const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  await mkdir(bin);
  await writeFile(join(bin, 'git'), `#!/bin/sh
env | grep '^SVEGA_' >> '${inherited}'
echo "$*" >> '${calls}'
exec '${realGit}' "$@"
`);
  await chmod(join(bin, 'git'), 0o700);
  process.env['PATH'] = `${bin}${delimiter}${process.env['PATH'] ?? ''}`;
  for (const name of withheld) process.env[name] = `fake-${name}`;
  process.env['SVEGA_FIXTURE_MARKER'] = 'kept';

  const origin = { packId: 'trusted', scope: 'repo' } as const;
  const observe = 'require("fs").writeFileSync(process.env.SVEGA_OBSERVED_JSON, "1")';
  const result = await issueVerifiedCandidate({
    repoRoot: root, cacheRoot: join(parent, 'cache'), baseSha, headSha, trunkSha: baseSha,
    ownerId: 'builder', verifierId: 'reviewer', signingKey: 'fixture-key', policyDigest: 'e'.repeat(64),
    featureMap: [{ id: 'app', coveredFiles: ['src'], driverId: 'cli', required: true, origin }],
    drivers: [{
      id: 'cli', kind: 'cli', exercise: `${JSON.stringify(process.execPath)} -e '${observe}'`,
      envTemplate: { SVEGA_EXPECTED_JSON: '1' }, origin,
    }],
    isTrusted: () => true, bug: false,
  });
  assert.deepEqual(result.reasons, []);
  const shell = await runGenericTest({
    worktreeRoot: root, mode: 'unit', cacheRoot: join(parent, 'cache'), trustStatus: 'trusted',
    spec: { command: 'git rev-parse HEAD' },
  });
  assert.equal(shell.status, 'pass', shell.stderr);
  const seen = await readFile(calls, 'utf8');
  for (const call of [/merge-base/, /diff --name-status/, /worktree add/, /^rev-parse HEAD$/m]) assert.match(seen, call);
  const variables = await readFile(inherited, 'utf8');
  assert.match(variables, /^SVEGA_FIXTURE_MARKER=kept$/m);
  for (const name of withheld) assert.equal(variables.includes(`${name}=`), false, name);
});
