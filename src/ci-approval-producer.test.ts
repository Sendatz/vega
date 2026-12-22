import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ensureDir, resolveCacheRoot } from './core/cache.js';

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
  let stdout = '';
  let stderr = '';
  const child = spawn(process.execPath, [producerScript, ...cliArgs], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const status = await new Promise<number>((resolveExit, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolveExit(code ?? 1));
  });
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
