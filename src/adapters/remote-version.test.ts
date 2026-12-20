import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { tryExecGitSyncInProcess } from '../core/git.js';
import { withAmbientEnv } from '../core/signing-env.js';
import {
  checkRemoteVersion,
  compareSemver,
  detectInstallMethod,
  formatRemoteVersionText,
  REMOTE_ENDPOINTS,
} from './remote-version.js';

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'svega-remote-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function stubFetch(handler: (url: string, init?: RequestInit) => Promise<Response> | Response): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  }) as typeof fetch;
}

test('compareSemver orders major, minor, patch, and prerelease versions', () => {
  assert.equal(compareSemver('0.3.0', '0.3.0'), 0);
  assert.ok((compareSemver('0.3.0', '0.4.0') ?? 0) < 0);
  assert.ok((compareSemver('0.3.1', '0.3.0') ?? 0) > 0);
  assert.ok((compareSemver('0.3.0-beta.1', '0.3.0') ?? 0) < 0);
  assert.equal(compareSemver('not-a-version', '0.3.0'), undefined);
});

test('detectInstallMethod identifies git checkout, npm-git, npm-registry, and unknown roots', async (t) => {
  const checkoutDir = await tempDir(t);
  await writeFile(join(checkoutDir, 'package.json'), JSON.stringify({ name: '@sendatz/vega', version: '0.3.0' }));
  const gitEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
  };
  const runFixtureGit = (args: readonly string[]) => {
    if (tryExecGitSyncInProcess(checkoutDir, args, gitEnv) === undefined) {
      execFileSync('git', args, { cwd: checkoutDir, env: gitEnv });
    }
  };
  runFixtureGit(['init', '-q', '-b', 'main']);
  runFixtureGit(['config', 'user.email', 'test@example.invalid']);
  runFixtureGit(['config', 'user.name', 'Test']);
  runFixtureGit(['remote', 'add', 'origin', 'https://github.com/Sendatz/vega.git']);
  runFixtureGit(['add', 'package.json']);
  runFixtureGit(['commit', '-qm', 'init']);

  const checkoutInfo = await withAmbientEnv(gitEnv, () => detectInstallMethod(checkoutDir));
  assert.equal(checkoutInfo.installMethod, 'checkout');
  assert.match(checkoutInfo.installedCommit ?? '', /^[0-9a-f]{40}$/);
  assert.equal(checkoutInfo.dirtyCheckout, false);

  const npmGitDir = await tempDir(t);
  const sha = 'a'.repeat(40);
  await writeFile(join(npmGitDir, 'package.json'), JSON.stringify({
    name: '@sendatz/vega',
    version: '0.3.0',
    _from: 'github:Sendatz/vega',
    _resolved: `git+ssh://git@github.com/Sendatz/vega.git#${sha}`,
  }));
  const npmGitInfo = await detectInstallMethod(npmGitDir);
  assert.equal(npmGitInfo.installMethod, 'npm-git');
  assert.equal(npmGitInfo.installedCommit, sha);

  const npmRegistryDir = await tempDir(t);
  await writeFile(join(npmRegistryDir, 'package.json'), JSON.stringify({
    name: '@sendatz/vega',
    version: '0.3.0',
    _resolved: 'https://registry.npmjs.org/@sendatz/vega/-/vega-0.3.0.tgz',
  }));
  const npmRegistryInfo = await detectInstallMethod(npmRegistryDir);
  assert.equal(npmRegistryInfo.installMethod, 'npm-registry');

  const unknownDir = await tempDir(t);
  await mkdir(unknownDir, { recursive: true });
  const unknownInfo = await detectInstallMethod(unknownDir);
  assert.equal(unknownInfo.installMethod, 'unknown');
});

test('checkRemoteVersion compares github-main equal and different SHAs with allowlisted endpoint and no credentials', async (t) => {
  const root = await tempDir(t);
  const localSha = '1'.repeat(40);
  const upstreamSha = '2'.repeat(40);
  const seenUrls: string[] = [];
  const seenHeaders: Headers[] = [];

  const equalRes = await checkRemoteVersion({
    svegaRoot: root,
    installedVersion: '0.3.0',
    installInfo: { installMethod: 'checkout', installedCommit: localSha, dirtyCheckout: false },
    fetchImpl: stubFetch((url, init) => {
      seenUrls.push(url);
      seenHeaders.push(new Headers(init?.headers));
      return new Response(JSON.stringify({ sha: localSha }), { status: 200 });
    }),
  });
  assert.equal(equalRes.exitCode, 0);
  assert.equal(equalRes.result.comparison, 'equal');
  assert.equal(seenUrls[0], REMOTE_ENDPOINTS['github-main']);
  assert.equal(seenHeaders[0]?.get('authorization'), null);
  assert.equal(seenHeaders[0]?.get('cookie'), null);

  const diffRes = await checkRemoteVersion({
    svegaRoot: root,
    installedVersion: '0.3.0',
    installInfo: { installMethod: 'checkout', installedCommit: localSha, dirtyCheckout: true },
    fetchImpl: stubFetch(() => new Response(JSON.stringify({ sha: upstreamSha }), { status: 200 })),
  });
  assert.equal(diffRes.exitCode, 0);
  assert.equal(diffRes.result.comparison, 'different');
  assert.equal(diffRes.result.observedUpstream, upstreamSha);
  assert.ok(diffRes.result.instructions.some((line) => line.includes('git -C')));
  assert.match(formatRemoteVersionText(diffRes.result), /dirty checkout/);
});

test('checkRemoteVersion handles npm-latest newer, equal, and 404 unpublished gracefully', async (t) => {
  const root = await tempDir(t);

  const newer = await checkRemoteVersion({
    svegaRoot: root,
    installedVersion: '0.3.0',
    channel: 'npm-latest',
    installInfo: { installMethod: 'npm-registry' },
    fetchImpl: stubFetch((url) => {
      assert.equal(url, REMOTE_ENDPOINTS['npm-latest']);
      return new Response(JSON.stringify({ version: '0.4.0' }), { status: 200 });
    }),
  });
  assert.equal(newer.exitCode, 0);
  assert.equal(newer.result.comparison, 'newer-available');
  assert.ok(newer.result.instructions.some((line) => line.includes('npm install -g @sendatz/vega@latest')));

  const equal = await checkRemoteVersion({
    svegaRoot: root,
    installedVersion: '0.3.0',
    channel: 'npm-latest',
    installInfo: { installMethod: 'npm-registry' },
    fetchImpl: stubFetch(() => new Response(JSON.stringify({ version: '0.3.0' }), { status: 200 })),
  });
  assert.equal(equal.exitCode, 0);
  assert.equal(equal.result.comparison, 'equal');

  const unpublished = await checkRemoteVersion({
    svegaRoot: root,
    installedVersion: '0.3.0',
    channel: 'npm-latest',
    installInfo: { installMethod: 'unknown' },
    fetchImpl: stubFetch(() => new Response('Not Found', { status: 404 })),
  });
  assert.equal(unpublished.exitCode, 1);
  assert.equal(unpublished.result.comparison, 'unknown');
  assert.match(unpublished.result.message, /not published/i);
});

test('checkRemoteVersion handles rate limits, timeouts, malformed JSON, oversized replies, and unknown channel', async (t) => {
  const root = await tempDir(t);

  const unknownChannel = await checkRemoteVersion({
    svegaRoot: root,
    installedVersion: '0.3.0',
    installInfo: { installMethod: 'unknown' },
    fetchImpl: stubFetch(() => { throw new Error('Should not be called'); }),
  });
  assert.equal(unknownChannel.exitCode, 1);
  assert.equal(unknownChannel.result.channel, 'unknown');

  const rateLimited = await checkRemoteVersion({
    svegaRoot: root,
    installedVersion: '0.3.0',
    channel: 'github-main',
    installInfo: { installMethod: 'unknown' },
    fetchImpl: stubFetch(() => new Response('rate limit', { status: 403 })),
  });
  assert.equal(rateLimited.exitCode, 1);
  assert.equal(rateLimited.result.comparison, 'unknown');
  assert.match(rateLimited.result.error ?? '', /Rate limit/i);

  const timedOut = await checkRemoteVersion({
    svegaRoot: root,
    installedVersion: '0.3.0',
    channel: 'github-main',
    timeoutMs: 20,
    scheduleTimeout: (onTimeout) => {
      queueMicrotask(onTimeout);
      return () => {};
    },
    installInfo: { installMethod: 'unknown' },
    fetchImpl: stubFetch((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      });
    })),
  });
  assert.equal(timedOut.exitCode, 1);
  assert.equal(timedOut.result.comparison, 'unknown');
  assert.match(timedOut.result.error ?? '', /timed out/i);

  const malformed = await checkRemoteVersion({
    svegaRoot: root,
    installedVersion: '0.3.0',
    channel: 'github-main',
    installInfo: { installMethod: 'unknown' },
    fetchImpl: stubFetch(() => new Response('{not json', { status: 200 })),
  });
  assert.equal(malformed.exitCode, 1);
  assert.equal(malformed.result.comparison, 'unknown');

  const oversized = await checkRemoteVersion({
    svegaRoot: root,
    installedVersion: '0.3.0',
    channel: 'github-main',
    installInfo: { installMethod: 'unknown' },
    fetchImpl: stubFetch(() => new Response('x'.repeat(300 * 1024), { status: 200 })),
  });
  assert.equal(oversized.exitCode, 1);
  assert.equal(oversized.result.comparison, 'unknown');
  assert.match(oversized.result.error ?? '', /byte limit/i);
});
