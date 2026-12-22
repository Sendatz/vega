import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { ensureDir, resolveCacheRoot } from './core/cache.js';

const cacheRoot = resolveCacheRoot();
await ensureDir(cacheRoot);
const project = fileURLToPath(new URL('..', import.meta.url));
const consumerScript = join(project, 'scripts', 'ci-approval-consumer.mjs');
const approvalSchema = 'svega/executable-config-approval/v1';
const approvalWorkflowPath = '.github/workflows/ci-approval.yml';
const prNumber = 42;
const headSha = '2'.repeat(40);
const mergeSha = '3'.repeat(40);
const testedBaseSha = '5'.repeat(40);
const overlayText = '{}\n';
const cruiserText = 'module.exports = { forbidden: [] };\n';

function sha256Text(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function canonicalDigest(value: unknown): string {
  return sha256Text(canonicalJson(value));
}

const overlaySha256 = sha256Text(overlayText);
const cruiserSha256 = sha256Text(cruiserText);
const digest = canonicalDigest([overlayText, [['.dependency-cruiser.cjs', cruiserSha256]]]);
const defaultCandidateFiles: ReadonlyMap<string, string> = new Map([
  ['.svega.json', overlayText],
  ['.dependency-cruiser.cjs', cruiserText],
]);
const runId = 123456;
const runAttempt = 2;
const artifactId = 987;
const artifactName = `svega-executable-config-approval-pr-${prNumber}-head-${headSha}-run-${runId}-attempt-${runAttempt}`;

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    let value = (crc ^ byte) & 0xff;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? (0xedb88320 ^ (value >>> 1)) >>> 0 : value >>> 1;
    }
    crc = (crc >>> 8) ^ value;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipSingleFile(name: string, text: string): Buffer {
  const nameBytes = Buffer.from(name, 'utf8');
  const content = Buffer.from(text, 'utf8');
  const compressed = deflateRawSync(content);
  const crc = crc32(content);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(8, 8);
  local.writeUInt16LE(0, 10);
  local.writeUInt16LE(0, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(nameBytes.length, 26);
  local.writeUInt16LE(0, 28);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 8);
  central.writeUInt16LE(8, 10);
  central.writeUInt16LE(0, 12);
  central.writeUInt16LE(0, 14);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(content.length, 24);
  central.writeUInt16LE(nameBytes.length, 28);
  central.writeUInt16LE(0, 30);
  central.writeUInt16LE(0, 32);
  central.writeUInt16LE(0, 34);
  central.writeUInt16LE(0, 36);
  central.writeUInt32LE(0, 38);
  central.writeUInt32LE(0, 42);
  const localEnd = local.length + nameBytes.length + compressed.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + nameBytes.length, 12);
  end.writeUInt32LE(localEnd, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([local, nameBytes, compressed, central, nameBytes, end]);
}

function approvalRecord(): Record<string, unknown> {
  return {
    schema: approvalSchema,
    repository: { fullName: 'upstream/vega', id: 111 },
    pullRequest: {
      number: prNumber,
      base: { ref: 'main', sha: '1'.repeat(40), testedSha: testedBaseSha },
      head: {
        ref: 'contributor-branch',
        sha: headSha,
        repository: { fullName: 'contributor/vega', id: 222, fork: true },
      },
      mergeSha,
    },
    executableConfig: {
      configHash: digest,
      hasExecutableConfig: true,
      inputs: [
        { path: '.svega.json', sha256: overlaySha256 },
        { path: '.dependency-cruiser.cjs', sha256: cruiserSha256 },
      ],
      unsupported: [],
    },
    authorization: {
      variable: 'SVEGA_APPROVED_CONFIG_SHA256',
      present: true,
      digest,
    },
    decision: 'approved',
    reason: 'digest-match',
    producer: {
      trustedActor: 'github-actions-workflow-run',
      evidenceChannel: 'github-actions-workflow-run-artifact',
      eventName: 'pull_request_target',
      workflowPath: approvalWorkflowPath,
      workflowRef: `upstream/vega/${approvalWorkflowPath}@refs/heads/main`,
      workflowSha: '6'.repeat(40),
      runId: String(runId),
      runAttempt: String(runAttempt),
      job: 'produce',
      serverUrl: 'https://github.test',
      artifactName,
    },
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

type ApiHandler = (request: IncomingMessage, response: ServerResponse) => void;

interface RecordedApiRequest {
  readonly method: string | undefined;
  readonly url: string | undefined;
}

function jsonResponse(response: ServerResponse, statusCode: number, value: unknown): void {
  response.writeHead(statusCode, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}

async function apiServer(t: TestContext, handler: ApiHandler) {
  const requests: RecordedApiRequest[] = [];
  const server = createServer((request, response) => {
    requests.push({ method: request.method, url: request.url });
    handler(request, response);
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

async function consumerApiFixture(t: TestContext) {
  const zipBytes = zipSingleFile('approval-record.json', `${JSON.stringify(approvalRecord(), null, 2)}\n`);
  const run: Record<string, unknown> = {
    id: runId,
    run_attempt: runAttempt,
    event: 'pull_request_target',
    path: approvalWorkflowPath,
    status: 'completed',
    conclusion: 'success',
  };
  return apiServer(t, (request, response) => {
    const url = new URL(request.url ?? '/', 'http://fixture.local');
    if (request.method === 'GET' && url.pathname === '/repos/upstream/vega/actions/workflows/ci-approval.yml/runs') {
      assert.equal(url.searchParams.get('event'), 'pull_request_target');
      assert.equal(url.searchParams.get('status'), 'completed');
      jsonResponse(response, 200, { workflow_runs: [run] });
      return;
    }
    if (request.method === 'GET' && url.pathname === `/repos/upstream/vega/actions/runs/${runId}/artifacts`) {
      jsonResponse(response, 200, { artifacts: [{ id: artifactId, name: artifactName, expired: false }] });
      return;
    }
    if (request.method === 'GET' && url.pathname === `/repos/upstream/vega/actions/artifacts/${artifactId}/zip`) {
      response.writeHead(200, { 'content-type': 'application/zip' });
      response.end(zipBytes);
      return;
    }
    jsonResponse(response, 404, { message: 'not found' });
  });
}

async function runConsumerSubprocess(t: TestContext, apiUrl: string) {
  const outer = mkdtempSync(join(cacheRoot, 'svega-approval-consumer-'));
  t.after(() => rmSync(outer, { recursive: true, force: true }));
  const outputPath = join(outer, 'github-output');
  const candidateRoot = join(outer, 'candidate');
  mkdirSync(candidateRoot, { recursive: true });
  for (const [path, content] of defaultCandidateFiles) writeFileSync(join(candidateRoot, path), content);
  const cliArgs = [
    '--pr-number', String(prNumber),
    '--head-sha', headSha,
    '--merge-sha', mergeSha,
    '--root', candidateRoot,
    '--output', outputPath,
    '--once',
  ];
  const env: NodeJS.ProcessEnv = {
    GITHUB_REPOSITORY: 'upstream/vega',
    GITHUB_API_URL: apiUrl,
    GITHUB_SERVER_URL: 'https://github.test',
    GITHUB_TOKEN: 'fixture-token',
  };
  let stdout = '';
  let stderr = '';
  const child = spawn(process.execPath, [consumerScript, ...cliArgs], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const status = await new Promise<number>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
  const output = readFileSync(outputPath, 'utf8');
  return { status, stdout, stderr, output };
}

test('consumer accepts an exact approved run-attached artifact for a fork pull request', async (t) => {
  const api = await consumerApiFixture(t);
  const result = await runConsumerSubprocess(t, api.apiUrl);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /decision=approved/);
  assert.match(result.stdout, new RegExp(`run=${runId}`));
  assert.match(result.output, new RegExp(`digest=${digest}\\n`));
  assert.match(result.output, /decision=approved\n/);
  assert.equal(api.requests.some((request) => request.url?.includes('/statuses/') || request.url?.includes('/check-runs')), false);
});
