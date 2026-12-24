import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { deflateSync } from 'node:zlib';
import { ambientEnv, withAmbientEnv } from '../core/signing-env.js';
import { detectInstallMethod, gitReadOnlyEnv } from './remote-version.js';

const body = 'tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\n\nfixture\n';
const commit = `commit ${body.length}\0${body}`;
const sha = createHash('sha1').update(commit).digest('hex');

async function detect(t: TestContext, globalConfig: string, originAnswer: string | undefined) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'svega-install-origin-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, 'repo');
  mkdirSync(join(repo, '.git', 'objects', sha.slice(0, 2)), { recursive: true });
  writeFileSync(join(repo, '.git', 'objects', sha.slice(0, 2), sha.slice(2)), deflateSync(commit));
  mkdirSync(join(repo, '.git', 'refs', 'heads'), { recursive: true });
  writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(repo, '.git', 'refs', 'heads', 'main'), `${sha}\n`);
  writeFileSync(join(repo, '.git', 'config'), '[core]\n\tbare = false\n');
  writeFileSync(join(repo, 'package.json'), '{"name":"@sendatz/vega"}\n');
  writeFileSync(join(home, '.gitconfig'), globalConfig);
  const env: NodeJS.ProcessEnv = { HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
  const originQueries: boolean[] = [];
  const info = await withAmbientEnv(env, () => detectInstallMethod(repo, async (_cwd, args) => {
    if (args[0] === 'config') {
      originQueries.push(ambientEnv() === env);
      return originAnswer;
    }
    if (args[0] === 'status') return '';
    return args.includes('--abbrev-ref') ? 'main' : sha;
  }));
  assert.equal(info.installMethod, 'checkout');
  return { flagged: info.hasNonOfficialRemote ?? false, originQueries };
}

const include = '[include]\n\tpath = shared\n';

test('a nonofficial origin inherited through a global include is flagged', async (t) => {
  assert.deepEqual(await detect(t, include, 'https://example.invalid/mirror/vega.git'), {
    flagged: true,
    originQueries: [true],
  });
});

test('an official origin inherited through a global include is not flagged', async (t) => {
  assert.deepEqual(await detect(t, include, 'https://github.com/Sendatz/vega.git'), {
    flagged: false,
    originQueries: [true],
  });
});

test('an origin Git cannot report is not flagged', async (t) => {
  assert.deepEqual(await detect(t, include, undefined), { flagged: false, originQueries: [true] });
});

test('a benign configuration without a remote does not query Git for the origin', async (t) => {
  assert.deepEqual(await detect(t, '[user]\n\tname = Fixture\n', undefined), {
    flagged: false,
    originQueries: [],
  });
});

test('the Git fallback environment is the scoped one without receipt signing keys', () => {
  const env = withAmbientEnv({ HOME: '/synthetic', SVEGA_SIGNING_KEY: 'synthetic' }, gitReadOnlyEnv);
  assert.equal(Object.keys(env).sort().join() === 'GIT_OPTIONAL_LOCKS,GIT_TERMINAL_PROMPT,HOME', true);
  assert.equal(env.HOME === '/synthetic', true);
});
