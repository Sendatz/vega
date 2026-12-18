import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { initEmptyMainGitRepo, runCliInProcess } from './cli-test-runner.test.fixture.js';
import { ensureDir, resolveCacheRoot } from './core/cache.js';

type ProducerRunner = (input: {
  readonly argv: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}) => Promise<{ readonly status: number; readonly stdout: string; readonly stderr: string }>;

let cachedProducerRunner: Promise<ProducerRunner> | undefined;

function loadProducerRunner(): Promise<ProducerRunner> {
  cachedProducerRunner ??= import(pathToFileURL(producerScript).href).then((m: unknown) => {
    const fn = isRecord(m) ? m.runCiApprovalProducer : undefined;
    if (typeof fn !== 'function') throw new Error('runCiApprovalProducer export missing');
    return fn as ProducerRunner;
  });
  return cachedProducerRunner;
}

const project = fileURLToPath(new URL('..', import.meta.url));
const producerScript = join(project, 'scripts', 'ci-approval-producer.mjs');
const approvalSchema = 'svega/executable-config-approval/v1';
const approvalVariable = 'SVEGA_APPROVED_CONFIG_SHA256';
const approvalWorkflowPath = '.github/workflows/ci-approval.yml';
const fixtureDigest = '35640d5a1a5ca519142214d7dfaf923b62458a1e5931ace1593b7606af692da7';
const prNumber = 42;
const baseSha = '1'.repeat(40);
const headSha = '2'.repeat(40);
const mergeSha = '3'.repeat(40);
const testedBaseSha = '5'.repeat(40);
const workflowSha = '6'.repeat(40);
const configFiles = new Map([
  ['.svega.json', '{"tests":{"unit":{"command":"npm test"}}}\n'],
  ['.dependency-cruiser.cjs', 'module.exports = { forbidden: [] };\n'],
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} is not an object`);
  return value;
}

function pullRequestEvent(fork: boolean): Record<string, unknown> {
  return {
    number: prNumber,
    pull_request: {
      number: prNumber,
      base: { ref: 'main', sha: baseSha },
      head: {
        ref: fork ? 'contributor-branch' : 'maintainer-branch',
        sha: headSha,
        repo: {
          full_name: fork ? 'contributor/vega' : 'upstream/vega',
          id: fork ? 222 : 111,
          fork,
        },
      },
    },
    repository: { full_name: 'upstream/vega', id: 111, default_branch: 'main' },
  };
}

interface ApiFixtureOptions {
  readonly files?: ReadonlyMap<string, string>;
  readonly parents?: readonly [string, string];
  readonly includeMergeRef?: boolean;
}

interface ApiRequest {
  readonly method: string | undefined;
  readonly path: string;
}

async function gitHubApiFixture(t: TestContext, options: ApiFixtureOptions = {}) {
  const files = options.files ?? configFiles;
  const parents: readonly [string, string] = options.parents ?? [testedBaseSha, headSha];
  const includeMergeRef = options.includeMergeRef ?? true;
  const requests: ApiRequest[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://fixture.local');
    requests.push({ method: request.method, path: `${url.pathname}${url.search}` });
    const send = (status: number, value: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    const prefix = '/repos/upstream/vega';
    if (url.pathname === `${prefix}/git/matching-refs/pull/${prNumber}/merge`) {
      send(200, includeMergeRef ? [{ ref: `refs/pull/${prNumber}/merge`, object: { type: 'commit', sha: mergeSha } }] : []);
      return;
    }
    if (url.pathname === `${prefix}/commits/${mergeSha}`) {
      send(200, { sha: mergeSha, parents: parents.map((sha) => ({ sha })) });
      return;
    }
    if (url.pathname.startsWith(`${prefix}/contents/`)) {
      const path = decodeURIComponent(url.pathname.slice(`${prefix}/contents/`.length));
      const content = files.get(path);
      if (content === undefined || url.searchParams.get('ref') !== mergeSha) {
        send(404, { message: 'Not Found' });
        return;
      }
      send(200, {
        type: 'file',
        size: Buffer.byteLength(content, 'utf8'),
        encoding: 'base64',
        content: Buffer.from(content, 'utf8').toString('base64'),
      });
      return;
    }
    send(404, { message: 'Not Found' });
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  server.unref();
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('fixture server has no port');
  return { apiUrl: `http://127.0.0.1:${address.port}`, requests };
}

interface ProducerRun {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly record: Record<string, unknown>;
  readonly githubOutput: string;
  readonly requests: readonly ApiRequest[];
}

interface ProducerOptions {
  readonly fork?: boolean;
  readonly authorization?: string;
  readonly files?: ReadonlyMap<string, string>;
  readonly parents?: readonly [string, string];
  readonly includeMergeRef?: boolean;
  readonly subprocess?: boolean;
}

async function fixtureDirectory(t: TestContext, prefix: string): Promise<string> {
  const cacheRoot = resolveCacheRoot();
  await ensureDir(cacheRoot);
  const root = mkdtempSync(join(resolve(cacheRoot), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function runProducer(t: TestContext, options: ProducerOptions = {}): Promise<ProducerRun> {
  const outer = await fixtureDirectory(t, 'svega-approval-producer-');
  const eventPath = join(outer, 'event.json');
  const outPath = join(outer, 'approval-record.json');
  const outputPath = join(outer, 'github-output.txt');
  mkdirSync(join(outer, 'work'), { recursive: true });
  writeFileSync(eventPath, JSON.stringify(pullRequestEvent(options.fork ?? true)));
  const api = await gitHubApiFixture(t, {
    ...(options.files !== undefined ? { files: options.files } : {}),
    ...(options.parents !== undefined ? { parents: options.parents } : {}),
    ...(options.includeMergeRef !== undefined ? { includeMergeRef: options.includeMergeRef } : {}),
  });
  const env: NodeJS.ProcessEnv = {
    GITHUB_EVENT_NAME: 'pull_request_target',
    GITHUB_REPOSITORY: 'upstream/vega',
    GITHUB_API_URL: api.apiUrl,
    GITHUB_SERVER_URL: 'https://github.test',
    GITHUB_TOKEN: 'fixture-token',
    GITHUB_RUN_ID: '123456',
    GITHUB_RUN_ATTEMPT: '2',
    GITHUB_JOB: 'produce',
    GITHUB_WORKFLOW_REF: `upstream/vega/${approvalWorkflowPath}@refs/heads/main`,
    GITHUB_WORKFLOW_SHA: workflowSha,
  };
  if (options.authorization !== undefined) env[approvalVariable] = options.authorization;
  const cliArgs = ['--event-path', eventPath, '--out', outPath, '--github-output', outputPath];
  let status: number;
  let stdout = '';
  let stderr = '';
  if (options.subprocess === true) {
    const child = spawn(process.execPath, [producerScript, ...cliArgs], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    status = await new Promise<number>((resolveExit, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolveExit(code ?? 1));
    });
  } else {
    const runProducerInProcess = await loadProducerRunner();
    const res = await runProducerInProcess({ argv: cliArgs, env });
    status = res.status;
    stdout = res.stdout;
    stderr = res.stderr;
  }
  assert.equal(existsSync(outPath), true, stderr);
  const parsed: unknown = JSON.parse(readFileSync(outPath, 'utf8'));
  return {
    status,
    stdout,
    stderr,
    record: requireRecord(parsed, 'approval record'),
    githubOutput: readFileSync(outputPath, 'utf8'),
    requests: api.requests,
  };
}

function nested(record: Record<string, unknown>, key: string): Record<string, unknown> {
  return requireRecord(record[key], key);
}

async function vegaConfigDigest(t: TestContext, files: ReadonlyMap<string, string>): Promise<string> {
  const root = await fixtureDirectory(t, 'svega-approval-vega-');
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(cwd);
  mkdirSync(home);
  const env = {
    PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, TMPDIR: root,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
  };
  initEmptyMainGitRepo(cwd);
  for (const [path, content] of files) writeFileSync(join(cwd, path), content);
  const result = await runCliInProcess(['trust', 'status', '--cwd', cwd, '--home', home, '--json'], { cwd, env });
  assert.equal(result.status, 0, result.stderr);
  const status = requireRecord(JSON.parse(result.stdout), 'trust status');
  const currentHash = status.currentHash;
  if (typeof currentHash !== 'string') throw new Error('trust status did not report currentHash');
  return currentHash;
}

test('producer writes a positively authorized same-repository approval record', async (t) => {
  const result = await runProducer(t, { fork: false, authorization: fixtureDigest, subprocess: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.record.schema, approvalSchema);
  assert.equal(result.record.decision, 'approved');
  assert.equal(result.record.reason, 'digest-match');

  const pullRequest = nested(result.record, 'pullRequest');
  assert.equal(pullRequest.number, prNumber);
  assert.equal(pullRequest.mergeSha, mergeSha);
  const base = nested(pullRequest, 'base');
  assert.equal(base.ref, 'main');
  assert.equal(base.sha, baseSha);
  assert.equal(base.testedSha, testedBaseSha);
  const head = nested(pullRequest, 'head');
  assert.equal(head.sha, headSha);
  const headRepository = nested(head, 'repository');
  assert.equal(headRepository.fullName, 'upstream/vega');
  assert.equal(headRepository.fork, false);

  const executable = nested(result.record, 'executableConfig');
  assert.equal(executable.configHash, fixtureDigest);
  assert.equal(executable.hasExecutableConfig, true);
  assert.deepEqual(executable.unsupported, []);
  const authorization = nested(result.record, 'authorization');
  assert.equal(authorization.variable, approvalVariable);
  assert.equal(authorization.digest, fixtureDigest);

  const producer = nested(result.record, 'producer');
  assert.equal(producer.trustedActor, 'github-actions-workflow-run');
  assert.equal(producer.evidenceChannel, 'github-actions-workflow-run-artifact');
  assert.equal(producer.eventName, 'pull_request_target');
  assert.equal(producer.workflowPath, approvalWorkflowPath);
  assert.equal(producer.workflowSha, workflowSha);
  assert.equal(producer.runId, '123456');
  assert.equal(producer.runAttempt, '2');
  const artifactName = `svega-executable-config-approval-pr-${prNumber}-head-${headSha}-run-123456-attempt-2`;
  assert.equal(producer.artifactName, artifactName);
  assert.match(result.githubOutput, new RegExp(`artifact-name=${artifactName.replaceAll('-', '\\-')}\\n`));
  assert.match(result.githubOutput, new RegExp(`digest=${fixtureDigest}\\n`));
  assert.match(result.stdout, /decision=approved/);
});

test('producer binds fork-shaped pull request input while reading only the base repository API', async (t) => {
  const result = await runProducer(t, { fork: true, authorization: fixtureDigest });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.record.decision, 'approved');
  assert.deepEqual(result.record.repository, { fullName: 'upstream/vega', id: 111 });
  assert.equal(nested(result.record, 'producer').runAttempt, '2');
  assert.equal(nested(result.record, 'executableConfig').configHash, fixtureDigest);
  const pullRequest = nested(result.record, 'pullRequest');
  assert.deepEqual(pullRequest.base, { ref: 'main', sha: baseSha, testedSha: testedBaseSha });
  assert.equal(pullRequest.mergeSha, mergeSha);
  const head = nested(pullRequest, 'head');
  assert.equal(head.sha, headSha);
  const headRepository = nested(head, 'repository');
  assert.equal(headRepository.fullName, 'contributor/vega');
  assert.equal(headRepository.fork, true);
  assert.equal(result.requests.every((request) => request.path.startsWith('/repos/upstream/vega/')), true);
  assert.equal(result.requests.some((request) => request.path.includes('/contents/.dependency-cruiser.cjs')), true);
});

test('producer matches Vega for dependency-cruiser alone and denies missing authorization', async (t) => {
  const path = '.dependency-cruiser.cjs';
  const content = readFileSync(join(project, path), 'utf8');
  const files = new Map([[path, content]]);
  const digest = await vegaConfigDigest(t, files);
  const result = await runProducer(t, { fork: false, files });
  assert.equal(result.status, 0, result.stderr);
  const executable = nested(result.record, 'executableConfig');
  assert.equal(executable.configHash, digest);
  assert.equal(executable.hasExecutableConfig, true);
  assert.deepEqual(executable.inputs, [{ path, sha256: createHash('sha256').update(content).digest('hex') }]);
  assert.equal(result.record.decision, 'denied');
  assert.equal(result.record.reason, 'missing-authorization');
});

test('producer accepts the exact Vega trust digest for overlay-only executable config', async (t) => {
  const files = new Map([['.svega.json', '{}\n']]);
  const digest = await vegaConfigDigest(t, files);
  const result = await runProducer(t, { fork: true, authorization: digest, files });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.record.decision, 'approved');
  assert.equal(result.record.reason, 'digest-match');
  const executable = nested(result.record, 'executableConfig');
  assert.equal(executable.configHash, digest);
  assert.equal(executable.hasExecutableConfig, true);
  assert.match(result.githubOutput, new RegExp(`digest=${digest}\\n`));
});

test('producer accepts the exact Vega trust digest for overlay and dependency-cruiser inputs', async (t) => {
  const digest = await vegaConfigDigest(t, configFiles);
  const result = await runProducer(t, { fork: false, authorization: digest });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.record.decision, 'approved');
  assert.equal(result.record.reason, 'digest-match');
  const executable = nested(result.record, 'executableConfig');
  assert.equal(executable.configHash, digest);
  assert.equal(digest, fixtureDigest);
});

test('producer reports the Vega empty-input digest when approval is not required', async (t) => {
  const files = new Map<string, string>();
  const digest = await vegaConfigDigest(t, files);
  const result = await runProducer(t, { fork: false, files });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.record.decision, 'not-required');
  assert.equal(result.record.reason, 'no-executable-config');
  const executable = nested(result.record, 'executableConfig');
  assert.equal(executable.configHash, digest);
  assert.equal(executable.hasExecutableConfig, false);
});

test('missing maintainer authorization produces a denied record and never approval', async (t) => {
  const result = await runProducer(t, { fork: false });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.record.decision, 'denied');
  assert.equal(result.record.reason, 'missing-authorization');
  const authorization = nested(result.record, 'authorization');
  assert.equal('digest' in authorization, false);
});

test('invalid maintainer authorization is denied without copying the value into evidence', async (t) => {
  const result = await runProducer(t, { fork: false, authorization: 'not-a-digest' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.record.decision, 'denied');
  assert.equal(result.record.reason, 'invalid-authorization');
  const authorization = nested(result.record, 'authorization');
  assert.equal(authorization.present, true);
  assert.equal('digest' in authorization, false);
  assert.equal(JSON.stringify(result.record).includes('not-a-digest'), false);
  assert.equal([result.stdout, result.stderr, result.githubOutput].some((text) => text.includes('not-a-digest')), false);
});

test('mismatched maintainer authorization produces a denied record and never approval', async (t) => {
  const result = await runProducer(t, { fork: true, authorization: '9'.repeat(64) });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.record.decision, 'denied');
  assert.equal(result.record.reason, 'digest-mismatch');
  assert.equal([result.stdout, result.stderr, result.githubOutput].some((text) => text.includes('9'.repeat(64))), false);
});

test('a merge revision not bound to the event head produces a denied record and never approval', async (t) => {
  const result = await runProducer(t, {
    fork: false,
    authorization: fixtureDigest,
    parents: [testedBaseSha, '8'.repeat(40)],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.record.decision, 'denied');
  assert.equal(result.record.reason, 'revision-binding-mismatch');
});
