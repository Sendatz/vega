import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { ensureDir, resolveCacheRoot } from './core/cache.js';

interface ScriptRunResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

type ScriptRunner = (input: { readonly argv: readonly string[]; readonly env: NodeJS.ProcessEnv }) => Promise<ScriptRunResult>;

let cachedConsumerRunner: Promise<ScriptRunner> | undefined;
let cachedProducerRunner: Promise<ScriptRunner> | undefined;

function loadConsumerRunner(): Promise<ScriptRunner> {
  cachedConsumerRunner ??= import(pathToFileURL(consumerScript).href).then((m: unknown) => {
    const fn = isRecord(m) ? m.runCiApprovalConsumer : undefined;
    if (typeof fn !== 'function') throw new Error('runCiApprovalConsumer export missing');
    return fn as ScriptRunner;
  });
  return cachedConsumerRunner;
}

function loadProducerRunner(): Promise<ScriptRunner> {
  cachedProducerRunner ??= import(pathToFileURL(producerScript).href).then((m: unknown) => {
    const fn = isRecord(m) ? m.runCiApprovalProducer : undefined;
    if (typeof fn !== 'function') throw new Error('runCiApprovalProducer export missing');
    return fn as ScriptRunner;
  });
  return cachedProducerRunner;
}

const cacheRoot = resolveCacheRoot();
await ensureDir(cacheRoot);
const project = fileURLToPath(new URL('..', import.meta.url));
const consumerScript = join(project, 'scripts', 'ci-approval-consumer.mjs');
const producerScript = join(project, 'scripts', 'ci-approval-producer.mjs');
const approvalSchema = 'svega/executable-config-approval/v1';
const approvalVariable = 'SVEGA_APPROVED_CONFIG_SHA256';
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
const emptyConfigDigest = sha256Text('');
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface RecordOptions {
  readonly schema?: string;
  readonly decision?: string;
  readonly reason?: string;
  readonly repositoryFullName?: string;
  readonly pullRequestNumber?: number;
  readonly headSha?: string;
  readonly mergeSha?: string;
  readonly configHash?: string;
  readonly hasExecutableConfig?: boolean;
  readonly workflowPath?: string;
  readonly eventName?: string;
  readonly producerRunId?: string;
  readonly producerRunAttempt?: string;
  readonly producerArtifactName?: string;
}

function approvalRecord(options: RecordOptions = {}): Record<string, unknown> {
  const recordHeadSha = options.headSha ?? headSha;
  const recordRunId = options.producerRunId ?? String(runId);
  const recordRunAttempt = options.producerRunAttempt ?? String(runAttempt);
  const hasExecutableConfig = options.hasExecutableConfig ?? true;
  const configHash = options.configHash ?? (hasExecutableConfig ? digest : emptyConfigDigest);
  return {
    schema: options.schema ?? approvalSchema,
    repository: { fullName: options.repositoryFullName ?? 'upstream/vega', id: 111 },
    pullRequest: {
      number: options.pullRequestNumber ?? prNumber,
      base: { ref: 'main', sha: '1'.repeat(40), testedSha: testedBaseSha },
      head: {
        ref: 'contributor-branch',
        sha: recordHeadSha,
        repository: { fullName: 'contributor/vega', id: 222, fork: true },
      },
      mergeSha: options.mergeSha ?? mergeSha,
    },
    executableConfig: {
      configHash,
      hasExecutableConfig,
      inputs: hasExecutableConfig ? [
        { path: '.svega.json', sha256: overlaySha256 },
        { path: '.dependency-cruiser.cjs', sha256: cruiserSha256 },
      ] : [],
      unsupported: [],
    },
    authorization: {
      variable: 'SVEGA_APPROVED_CONFIG_SHA256',
      present: true,
      digest: configHash,
    },
    decision: options.decision ?? 'approved',
    reason: options.reason ?? 'digest-match',
    producer: {
      trustedActor: 'github-actions-workflow-run',
      evidenceChannel: 'github-actions-workflow-run-artifact',
      eventName: options.eventName ?? 'pull_request_target',
      workflowPath: options.workflowPath ?? approvalWorkflowPath,
      workflowRef: `upstream/vega/${approvalWorkflowPath}@refs/heads/main`,
      workflowSha: '6'.repeat(40),
      runId: recordRunId,
      runAttempt: recordRunAttempt,
      job: 'produce',
      serverUrl: 'https://github.test',
      artifactName: options.producerArtifactName ?? `svega-executable-config-approval-pr-${options.pullRequestNumber ?? prNumber}-head-${recordHeadSha}-run-${recordRunId}-attempt-${recordRunAttempt}`,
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

interface ConsumerApiOptions {
  readonly record?: Record<string, unknown>;
  readonly zipBytes?: Buffer;
  readonly run?: Record<string, unknown>;
  readonly runs?: readonly Record<string, unknown>[];
  readonly hiddenArtifactLists?: number;
  readonly paginateMatch?: boolean;
  readonly listedArtifactName?: string;
  readonly artifactListDelayMs?: number;
  readonly paginateArtifactMatch?: boolean;
  readonly exactArtifactOnFirstPage?: boolean;
  readonly delayedArtifactListPage?: number;
  readonly artifactListPageDelayMs?: number;
  readonly zipDelayMs?: number;
  readonly zipBodyDelayMs?: number;
  readonly onZipBodyFlush?: () => void;
  readonly delayedWorkflowRunPage?: number;
  readonly workflowRunPageDelayMs?: number;
  readonly onDelayedPageRequest?: () => void;
}

function respondAfterDelay(delayMs: number, respond: () => void): void {
  if (delayMs === 0) {
    respond();
    return;
  }
  const timer = setTimeout(respond, delayMs);
  timer.unref();
}

async function consumerApiFixture(t: TestContext, options: ConsumerApiOptions = {}) {
  const record = options.record ?? approvalRecord();
  const zipBytes = options.zipBytes ?? zipSingleFile('approval-record.json', `${JSON.stringify(record, null, 2)}\n`);
  const run: Record<string, unknown> = {
    id: runId,
    run_attempt: runAttempt,
    event: 'pull_request_target',
    path: approvalWorkflowPath,
    status: 'completed',
    conclusion: 'success',
    ...options.run,
  };
  let artifactLists = 0;
  const hiddenArtifactLists = options.hiddenArtifactLists ?? 0;
  return apiServer(t, (request, response) => {
    const url = new URL(request.url ?? '/', 'http://fixture.local');
    if (request.method === 'GET' && url.pathname === '/repos/upstream/vega/actions/workflows/ci-approval.yml/runs') {
      assert.equal(url.searchParams.get('event'), 'pull_request_target');
      assert.equal(url.searchParams.get('status'), 'completed');
      const page = Number(url.searchParams.get('page') ?? '1');
      const fillers = Array.from({ length: 100 }, (_, index) => ({
        id: runId + 1000 + index,
        run_attempt: 1,
        event: 'push',
        path: approvalWorkflowPath,
        status: 'completed',
        conclusion: 'success',
      }));
      const listedRuns = options.runs ?? [run];
      const runs = options.paginateMatch === true && page === 1 ? fillers : listedRuns;
      const delayMs = page === options.delayedWorkflowRunPage ? options.workflowRunPageDelayMs ?? 0 : 0;
      if (page === options.delayedWorkflowRunPage) options.onDelayedPageRequest?.();
      respondAfterDelay(delayMs, () => jsonResponse(response, 200, { workflow_runs: runs }));
      return;
    }
    const artifactListMatch = /^\/repos\/upstream\/vega\/actions\/runs\/(\d+)\/artifacts$/.exec(url.pathname);
    if (request.method === 'GET' && artifactListMatch !== null) {
      artifactLists += 1;
      const requestedRunId = Number(artifactListMatch[1]);
      const visible = requestedRunId === runId && artifactLists > hiddenArtifactLists;
      const artifactPage = Number(url.searchParams.get('page') ?? '1');
      const fillerArtifacts = Array.from({ length: 100 }, (_, index) => ({ id: artifactId + 1000 + index, name: `unrelated-${index}`, expired: false }));
      const exactArtifact = { id: artifactId, name: options.listedArtifactName ?? artifactName, expired: false };
      const artifacts = options.paginateArtifactMatch === true && artifactPage === 1
        ? options.exactArtifactOnFirstPage === true && visible ? [exactArtifact, ...fillerArtifacts.slice(0, 99)] : fillerArtifacts
        : visible ? [exactArtifact] : [];
      const delayMs = artifactPage === options.delayedArtifactListPage
        ? options.artifactListPageDelayMs ?? 0
        : options.artifactListDelayMs ?? 0;
      if (artifactPage === options.delayedArtifactListPage) options.onDelayedPageRequest?.();
      respondAfterDelay(delayMs, () => jsonResponse(response, 200, { artifacts }));
      return;
    }
    if (request.method === 'GET' && url.pathname === `/repos/upstream/vega/actions/artifacts/${artifactId}/zip`) {
      respondAfterDelay(options.zipDelayMs ?? 0, () => {
        response.writeHead(200, { 'content-type': 'application/zip' });
        if (options.zipBodyDelayMs === undefined) {
          response.end(zipBytes);
          return;
        }
        response.flushHeaders();
        options.onZipBodyFlush?.();
        respondAfterDelay(options.zipBodyDelayMs, () => response.end(zipBytes));
      });
      return;
    }
    jsonResponse(response, 404, { message: 'not found' });
  });
}

interface RevisionEvidence {
  readonly runId: number;
  readonly artifactId: number;
  readonly zip: Buffer;
}

function revisionEvidence(run: number, artifact: number, recordMergeSha: string): RevisionEvidence {
  const record = approvalRecord({
    mergeSha: recordMergeSha,
    producerRunId: String(run),
    producerRunAttempt: String(runAttempt),
  });
  return {
    runId: run,
    artifactId: artifact,
    zip: zipSingleFile('approval-record.json', `${JSON.stringify(record, null, 2)}\n`),
  };
}

function approvalRun(run: number): Record<string, unknown> {
  return {
    id: run,
    run_attempt: runAttempt,
    event: 'pull_request_target',
    path: approvalWorkflowPath,
    status: 'completed',
    conclusion: 'success',
  };
}

function approvalNameForRun(run: number): string {
  return `svega-executable-config-approval-pr-${prNumber}-head-${headSha}-run-${run}-attempt-${runAttempt}`;
}

interface ProducedEvidence {
  readonly runId: number;
  readonly artifactId: number;
  readonly artifactName: string;
  readonly zip: Buffer;
  readonly record: Record<string, unknown>;
}

interface ProduceEvidenceOptions {
  readonly runId: number;
  readonly mergeSha?: string | null;
  readonly parents?: readonly [string, string];
  readonly authorization?: string | null;
  readonly files?: ReadonlyMap<string, string>;
  readonly fork?: boolean;
}

function producerPullRequestEvent(fork: boolean): Record<string, unknown> {
  return {
    number: prNumber,
    pull_request: {
      number: prNumber,
      base: { ref: 'main', sha: '1'.repeat(40) },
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

async function produceEvidence(t: TestContext, options: ProduceEvidenceOptions): Promise<ProducedEvidence> {
  const outer = mkdtempSync(join(cacheRoot, 'svega-approval-produced-evidence-'));
  t.after(() => rmSync(outer, { recursive: true, force: true }));
  const evidenceMergeSha = options.mergeSha === undefined ? mergeSha : options.mergeSha;
  const files = options.files ?? defaultCandidateFiles;
  const parents = options.parents ?? [testedBaseSha, headSha];
  const api = await apiServer(t, (request, response) => {
    const url = new URL(request.url ?? '/', 'http://fixture.local');
    const prefix = '/repos/upstream/vega';
    if (request.method === 'GET' && url.pathname === `${prefix}/git/matching-refs/pull/${prNumber}/merge`) {
      jsonResponse(response, 200, evidenceMergeSha === null ? [] : [{ ref: `refs/pull/${prNumber}/merge`, object: { type: 'commit', sha: evidenceMergeSha } }]);
      return;
    }
    if (request.method === 'GET' && evidenceMergeSha !== null && url.pathname === `${prefix}/commits/${evidenceMergeSha}`) {
      jsonResponse(response, 200, { sha: evidenceMergeSha, parents: parents.map((sha) => ({ sha })) });
      return;
    }
    if (request.method === 'GET' && url.pathname.startsWith(`${prefix}/contents/`)) {
      const path = decodeURIComponent(url.pathname.slice(`${prefix}/contents/`.length));
      const content = files.get(path);
      if (content === undefined || evidenceMergeSha === null || url.searchParams.get('ref') !== evidenceMergeSha) {
        jsonResponse(response, 404, { message: 'Not Found' });
        return;
      }
      jsonResponse(response, 200, {
        type: 'file',
        size: Buffer.byteLength(content, 'utf8'),
        encoding: 'base64',
        content: Buffer.from(content, 'utf8').toString('base64'),
      });
      return;
    }
    jsonResponse(response, 404, { message: 'Not Found' });
  });
  const eventPath = join(outer, 'event.json');
  const outPath = join(outer, 'approval-record.json');
  writeFileSync(eventPath, JSON.stringify(producerPullRequestEvent(options.fork ?? true)));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GITHUB_EVENT_NAME: 'pull_request_target',
    GITHUB_REPOSITORY: 'upstream/vega',
    GITHUB_API_URL: api.apiUrl,
    GITHUB_SERVER_URL: 'https://github.test',
    GITHUB_TOKEN: 'fixture-token',
    GITHUB_RUN_ID: String(options.runId),
    GITHUB_RUN_ATTEMPT: String(runAttempt),
    GITHUB_JOB: 'produce',
    GITHUB_WORKFLOW_REF: `upstream/vega/${approvalWorkflowPath}@refs/heads/main`,
    GITHUB_WORKFLOW_SHA: '6'.repeat(40),
  };
  if (options.authorization === null) delete env[approvalVariable];
  else env[approvalVariable] = options.authorization ?? digest;
  const runProducerInProcess = await loadProducerRunner();
  const { status, stdout, stderr } = await runProducerInProcess({
    argv: ['--event-path', eventPath, '--out', outPath],
    env,
  });
  assert.equal(status, 0, `${stdout}${stderr}`);
  const parsed: unknown = JSON.parse(readFileSync(outPath, 'utf8'));
  assert.ok(isRecord(parsed));
  const producer = parsed.producer;
  assert.ok(isRecord(producer));
  const artifactNameValue = producer.artifactName;
  if (typeof artifactNameValue !== 'string') throw new Error('producer did not record an artifact name');
  return {
    runId: options.runId,
    artifactId: options.runId + 1000,
    artifactName: artifactNameValue,
    zip: zipSingleFile('approval-record.json', readFileSync(outPath, 'utf8')),
    record: parsed,
  };
}

async function producedEvidenceApiFixture(
  t: TestContext,
  evidence: readonly ProducedEvidence[],
  visibilityDelays: ReadonlyMap<number, number> = new Map(),
  onArchiveResponse?: (responseCount: number) => void,
) {
  const started = Date.now();
  let firstRunListAt: number | undefined;
  let archiveResponses = 0;
  const visible = (item: ProducedEvidence) => Date.now() - (firstRunListAt ?? started) >= (visibilityDelays.get(item.runId) ?? 0);
  return apiServer(t, (request, response) => {
    const url = new URL(request.url ?? '/', 'http://fixture.local');
    if (request.method === 'GET' && url.pathname === '/repos/upstream/vega/actions/workflows/ci-approval.yml/runs') {
      firstRunListAt ??= Date.now();
      jsonResponse(response, 200, { workflow_runs: evidence.filter(visible).map((item) => approvalRun(item.runId)) });
      return;
    }
    const artifactListMatch = /^\/repos\/upstream\/vega\/actions\/runs\/(\d+)\/artifacts$/.exec(url.pathname);
    if (request.method === 'GET' && artifactListMatch !== null) {
      const item = evidence.find((entry) => entry.runId === Number(artifactListMatch[1]));
      jsonResponse(response, 200, {
        artifacts: item === undefined || !visible(item) ? [] : [{ id: item.artifactId, name: item.artifactName, expired: false }],
      });
      return;
    }
    const zipMatch = /^\/repos\/upstream\/vega\/actions\/artifacts\/(\d+)\/zip$/.exec(url.pathname);
    if (request.method === 'GET' && zipMatch !== null) {
      const item = evidence.find((entry) => entry.artifactId === Number(zipMatch[1]));
      if (item === undefined || !visible(item)) {
        jsonResponse(response, 404, { message: 'not found' });
        return;
      }
      response.writeHead(200, { 'content-type': 'application/zip' });
      response.end(item.zip);
      archiveResponses += 1;
      onArchiveResponse?.(archiveResponses);
      return;
    }
    jsonResponse(response, 404, { message: 'not found' });
  });
}

async function staleThenCurrentApiFixture(t: TestContext, hiddenRunLists = 0) {
  const stale = revisionEvidence(runId + 100, artifactId + 100, '7'.repeat(40));
  const current = revisionEvidence(runId + 200, artifactId + 200, mergeSha);
  const evidence = [stale, current];
  let runLists = 0;
  const api = await apiServer(t, (request, response) => {
    const url = new URL(request.url ?? '/', 'http://fixture.local');
    if (request.method === 'GET' && url.pathname === '/repos/upstream/vega/actions/workflows/ci-approval.yml/runs') {
      runLists += 1;
      const runs = runLists > hiddenRunLists ? [approvalRun(stale.runId), approvalRun(current.runId)] : [approvalRun(stale.runId)];
      jsonResponse(response, 200, { workflow_runs: runs });
      return;
    }
    const artifactListMatch = /^\/repos\/upstream\/vega\/actions\/runs\/(\d+)\/artifacts$/.exec(url.pathname);
    if (request.method === 'GET' && artifactListMatch !== null) {
      const requestedRunId = Number(artifactListMatch[1]);
      const item = evidence.find((entry) => entry.runId === requestedRunId);
      if (item === undefined || (item.runId === current.runId && runLists <= hiddenRunLists)) {
        jsonResponse(response, 200, { artifacts: [] });
        return;
      }
      jsonResponse(response, 200, {
        artifacts: [{ id: item.artifactId, name: approvalNameForRun(item.runId), expired: false }],
      });
      return;
    }
    const zipMatch = /^\/repos\/upstream\/vega\/actions\/artifacts\/(\d+)\/zip$/.exec(url.pathname);
    if (request.method === 'GET' && zipMatch !== null) {
      const item = evidence.find((entry) => entry.artifactId === Number(zipMatch[1]));
      if (item === undefined) {
        jsonResponse(response, 404, { message: 'not found' });
        return;
      }
      response.writeHead(200, { 'content-type': 'application/zip' });
      response.end(item.zip);
      return;
    }
    jsonResponse(response, 404, { message: 'not found' });
  });
  return { ...api, staleRunId: stale.runId, currentRunId: current.runId };
}

const controlledClockSource = `
import { readFileSync } from 'node:fs';
const file = process.env.SVEGA_TEST_CLOCK_FILE;
const start = Date.now();
Date.now = () => start + (Number(readFileSync(file, 'utf8')) || 0);
const timeouts = new Set();
AbortSignal.timeout = (ms) => {
  const controller = new AbortController();
  timeouts.add({ at: Date.now() + ms, controller });
  return controller.signal;
};
setInterval(() => {
  for (const timeout of timeouts) {
    if (Date.now() < timeout.at) continue;
    timeouts.delete(timeout);
    timeout.controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  }
}, 5).unref();
`;

interface ControlledClock {
  readonly file: string;
  readonly advance: (ms: number) => void;
}

function controlledClock(t: TestContext): ControlledClock {
  const directory = mkdtempSync(join(cacheRoot, 'svega-approval-clock-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'elapsed-ms');
  writeFileSync(file, '0');
  return { file, advance: (ms) => writeFileSync(file, String(ms)) };
}

interface ConsumerResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly output: string;
}

async function runConsumer(
  t: TestContext,
  apiUrl: string,
  args: readonly string[] = [],
  candidateFiles: ReadonlyMap<string, string> = defaultCandidateFiles,
  clock?: ControlledClock,
  signal?: AbortSignal,
  forceSubprocess = false,
): Promise<ConsumerResult> {
  const outer = mkdtempSync(join(cacheRoot, 'svega-approval-consumer-'));
  t.after(() => rmSync(outer, { recursive: true, force: true }));
  const outputPath = join(outer, 'github-output');
  const candidateRoot = join(outer, 'candidate');
  mkdirSync(candidateRoot, { recursive: true });
  for (const [path, content] of candidateFiles) writeFileSync(join(candidateRoot, path), content);
  const cliArgs = [
    '--pr-number', String(prNumber),
    '--head-sha', headSha,
    '--merge-sha', mergeSha,
    '--root', candidateRoot,
    '--output', outputPath,
    ...args,
  ];
  const env: NodeJS.ProcessEnv = {
    GITHUB_REPOSITORY: 'upstream/vega',
    GITHUB_API_URL: apiUrl,
    GITHUB_SERVER_URL: 'https://github.test',
    GITHUB_TOKEN: 'fixture-token',
    ...(clock === undefined ? {} : { SVEGA_TEST_CLOCK_FILE: clock.file }),
  };
  let status: number;
  let stdout = '';
  let stderr = '';
  if (!forceSubprocess && clock === undefined && signal === undefined) {
    const runConsumerInProcess = await loadConsumerRunner();
    const res = await runConsumerInProcess({ argv: cliArgs, env });
    status = res.status;
    stdout = res.stdout;
    stderr = res.stderr;
  } else {
    const child = spawn(process.execPath, [
      ...(clock === undefined ? [] : [`--import=data:text/javascript,${encodeURIComponent(controlledClockSource)}`]),
      consumerScript,
      ...cliArgs,
    ], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(signal === undefined ? {} : { signal }),
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    status = await new Promise<number>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolve(code ?? 1));
    });
  }
  let output = '';
  try {
    output = readFileSync(outputPath, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  if (status !== 0) {
    assert.match(stderr, /^ci-approval-consumer fail:/);
    assert.equal(stdout, '');
    assert.equal(output, '');
  }
  return { status, stdout, stderr, output };
}

test('consumer accepts an exact approved run-attached artifact for a fork pull request', async (t) => {
  const api = await consumerApiFixture(t);
  const result = await runConsumer(t, api.apiUrl, ['--once'], defaultCandidateFiles, undefined, undefined, true);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /decision=approved/);
  assert.match(result.stdout, new RegExp(`run=${runId}`));
  assert.match(result.output, new RegExp(`digest=${digest}\\n`));
  assert.match(result.output, /decision=approved\n/);
  assert.equal(api.requests.some((request) => request.url?.includes('/statuses/') || request.url?.includes('/check-runs')), false);
});

test('consumer rejects positive evidence when the tested checkout digest differs', async (t) => {
  const changedFiles = new Map(defaultCandidateFiles);
  changedFiles.set('.dependency-cruiser.cjs', "module.exports = { forbidden: [\"changed\"] };\n");
  const api = await consumerApiFixture(t);
  const result = await runConsumer(t, api.apiUrl, ['--once'], changedFiles);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /tested merge revision digest|does not match the tested checkout/i);
  assert.equal(result.output, '');

  const missing = await runConsumer(t, api.apiUrl, ['--once'], new Map());
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /tested merge revision digest/i);

  const record = approvalRecord();
  assert.ok(isRecord(record.executableConfig));
  record.executableConfig.inputs = [];
  const incomplete = await consumerApiFixture(t, { record });
  const incompleteResult = await runConsumer(t, incomplete.apiUrl, ['--once']);
  assert.equal(incompleteResult.status, 1);
  assert.match(incompleteResult.stderr, /input list/i);
});

test('consumer accepts exact approved evidence for a same-repository head repository', async (t) => {
  const record = approvalRecord();
  const pullRequest = record.pullRequest;
  assert.ok(isRecord(pullRequest));
  const head = pullRequest.head;
  assert.ok(isRecord(head));
  head.repository = { fullName: 'upstream/vega', id: 111, fork: false };
  const api = await consumerApiFixture(t, { record });
  const result = await runConsumer(t, api.apiUrl, ['--once']);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /decision=approved/);
});

test('consumer waits for asynchronously visible artifacts within the configured bound', async (t) => {
  const api = await consumerApiFixture(t, { hiddenArtifactLists: 2 });
  const result = await runConsumer(t, api.apiUrl, ['--timeout-ms', '1000', '--interval-ms', '5']);
  const artifactListRequests = api.requests.filter((request) => request.url?.includes(`/actions/runs/${runId}/artifacts`)).length;

  assert.equal(result.status, 0, result.stderr);
  assert.ok(artifactListRequests >= 3, `expected polling, saw ${artifactListRequests} artifact list requests`);
});

test('consumer paginates workflow runs backward until it finds the matching artifact', async (t) => {
  const api = await consumerApiFixture(t, { paginateMatch: true });
  const result = await runConsumer(t, api.apiUrl, ['--once']);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(api.requests.some((request) => request.url?.includes('page=2')), true);
});

test('consumer bounds delayed workflow-run paging at the overall deadline', async (t) => {
  const clock = controlledClock(t);
  const api = await consumerApiFixture(t, {
    paginateMatch: true,
    delayedWorkflowRunPage: 2,
    workflowRunPageDelayMs: 300,
    onDelayedPageRequest: () => clock.advance(120),
  });
  const started = Date.now();
  const result = await runConsumer(t, api.apiUrl, ['--timeout-ms', '120', '--interval-ms', '10'], defaultCandidateFiles, clock);
  const elapsed = Date.now() - started;
  const runListRequests = api.requests.filter((request) => request.url?.includes('/actions/workflows/ci-approval.yml/runs'));

  assert.equal(result.status, 1);
  assert.match(result.stderr, /bounded waiting|did not complete/i);
  assert.equal(runListRequests.length, 2);
  assert.equal(api.requests.some((request) => request.url?.includes(`/actions/runs/${runId}/artifacts`)), false);
  assert.ok(elapsed < 1500, `expected bounded polling, took ${elapsed}ms`);
});

test('consumer makes no later per-run artifact requests after the overall deadline', async (t) => {
  const delayedRuns = [0, 1, 2, 3].map((offset) => ({
    id: runId + offset,
    run_attempt: runAttempt,
    event: 'pull_request_target',
    path: approvalWorkflowPath,
    status: 'completed',
    conclusion: 'success',
  }));
  const api = await consumerApiFixture(t, {
    runs: delayedRuns,
    hiddenArtifactLists: 100,
    artifactListDelayMs: 300,
  });
  const started = Date.now();
  const result = await runConsumer(t, api.apiUrl, ['--timeout-ms', '120', '--interval-ms', '10']);
  const elapsed = Date.now() - started;
  const artifactListRequests = api.requests.filter((request) => request.url?.includes('/artifacts?per_page=100'));

  assert.equal(result.status, 1);
  assert.match(result.stderr, /bounded waiting|did not complete/i);
  assert.equal(artifactListRequests.length, 1);
  assert.ok(elapsed < 1500, `expected bounded polling, took ${elapsed}ms`);
});

test('consumer bounds delayed artifact pagination at the overall deadline', async (t) => {
  const clock = controlledClock(t);
  const api = await consumerApiFixture(t, {
    paginateArtifactMatch: true,
    delayedArtifactListPage: 2,
    artifactListPageDelayMs: 300,
    onDelayedPageRequest: () => clock.advance(120),
  });
  const result = await runConsumer(t, api.apiUrl, ['--timeout-ms', '120', '--interval-ms', '10'], defaultCandidateFiles, clock);
  const artifactListRequests = api.requests.filter((request) => request.url?.includes(`/actions/runs/${runId}/artifacts`));

  assert.equal(result.status, 1);
  assert.match(result.stderr, /bounded waiting|did not complete/i);
  assert.equal(artifactListRequests.length, 2);
  assert.equal(api.requests.some((request) => request.url?.includes(`/actions/artifacts/${artifactId}/zip`)), false);
});

test('consumer evaluates an exact artifact on its page before unrelated later pages', async (t) => {
  const api = await consumerApiFixture(t, {
    paginateArtifactMatch: true,
    exactArtifactOnFirstPage: true,
    delayedArtifactListPage: 2,
    artifactListPageDelayMs: 600,
  });
  const result = await runConsumer(t, api.apiUrl, ['--timeout-ms', '400', '--interval-ms', '10']);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /decision=approved/);
  assert.equal(api.requests.some((request) => request.url?.includes(`/actions/runs/${runId}/artifacts?per_page=100&page=2`)), false);
  assert.equal(api.requests.some((request) => request.url?.includes(`/actions/artifacts/${artifactId}/zip`)), true);
});

test('consumer bounds artifact data retrieval at the overall deadline', async (t) => {
  const api = await consumerApiFixture(t, { zipBodyDelayMs: 300 });
  const started = Date.now();
  const result = await runConsumer(t, api.apiUrl, ['--timeout-ms', '120', '--interval-ms', '10']);
  const elapsed = Date.now() - started;
  const zipRequests = api.requests.filter((request) => request.url?.includes(`/actions/artifacts/${artifactId}/zip`));

  assert.equal(result.status, 1);
  assert.match(result.stderr, /bounded waiting|did not complete/i);
  assert.equal(zipRequests.length, 1);
  assert.equal(result.output, '');
  assert.ok(elapsed < 1500, `expected bounded retrieval, took ${elapsed}ms`);
});

test('consumer still accepts an exact record when retrieval completes within budget', async (t) => {
  const api = await consumerApiFixture(t, { artifactListDelayMs: 20, zipDelayMs: 20 });
  const result = await runConsumer(t, api.apiUrl, ['--timeout-ms', '1000', '--interval-ms', '10']);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /decision=approved/);
  assert.match(result.output, new RegExp(`digest=${digest}\n`));
});

test('consumer lets an artifact transfer use the remaining overall budget', async (t) => {
  const clock = controlledClock(t);
  const api = await consumerApiFixture(t, {
    zipBodyDelayMs: 30,
    onZipBodyFlush: () => clock.advance(10_100),
  });
  const result = await runConsumer(
    t,
    api.apiUrl,
    ['--timeout-ms', '11500', '--interval-ms', '50'],
    defaultCandidateFiles,
    clock,
  );
  const zipRequests = api.requests.filter((request) => request.url?.includes(`/actions/artifacts/${artifactId}/zip`));

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /decision=approved/);
  assert.equal(zipRequests.length, 1);
});

test('absent approval evidence fails closed without releasing a digest', async (t) => {
  const api = await consumerApiFixture(t, { hiddenArtifactLists: 100 });
  const result = await runConsumer(t, api.apiUrl, ['--once']);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing|absent|no approval/i);
  assert.equal(result.output, '');
  assert.equal(api.requests.filter((request) => request.url?.includes('/actions/workflows/ci-approval.yml/runs')).length, 1);

  const unrelated = await consumerApiFixture(t, { listedArtifactName: 'build-output' });
  const unrelatedResult = await runConsumer(t, unrelated.apiUrl, ['--once']);
  assert.equal(unrelatedResult.status, 1);
  assert.equal(unrelated.requests.some((request) => request.url?.endsWith('/zip')), false);
});

test('an exact denied record is a negative independent decision', async (t) => {
  const api = await consumerApiFixture(t, {
    record: approvalRecord({ decision: 'denied', reason: 'digest-mismatch' }),
  });
  const result = await runConsumer(t, api.apiUrl, ['--once']);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /denied|digest-mismatch/);
  assert.equal(result.output, '');

  const record = approvalRecord();
  assert.ok(isRecord(record.authorization));
  record.authorization.digest = '9'.repeat(64);
  const mismatched = await consumerApiFixture(t, { record });
  const invalid = await runConsumer(t, mismatched.apiUrl, ['--once']);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /authorization digest/i);
});

test('consumer skips stale same-head evidence and accepts the exact revision in a later run', async (t) => {
  const api = await staleThenCurrentApiFixture(t);
  const result = await runConsumer(t, api.apiUrl, ['--once']);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`run=${api.currentRunId}`));
  assert.match(result.output, /decision=approved\n/);
});

test('consumer keeps polling past stale evidence until the exact revision appears', async (t) => {
  const api = await staleThenCurrentApiFixture(t, 1);
  const result = await runConsumer(t, api.apiUrl, ['--timeout-ms', '1000', '--interval-ms', '10']);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`run=${api.currentRunId}`));
  assert.match(result.output, /decision=approved\n/);
});

test('a record bound to an older merge revision is inapplicable and never approval', async (t) => {
  const api = await consumerApiFixture(t, {
    record: approvalRecord({ mergeSha: '7'.repeat(40) }),
  });
  const result = await runConsumer(t, api.apiUrl, ['--once']);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing|absent|no approval/i);
  assert.equal(result.output, '');
});

test('consumer treats genuine merge-ref-missing evidence as unbound and uses exact approval already available', async (t) => {
  const unbound = await produceEvidence(t, { runId: runId + 300, mergeSha: null });
  const approved = await produceEvidence(t, { runId: runId + 400, authorization: digest, fork: false });
  const pullRequest = unbound.record.pullRequest;
  assert.ok(isRecord(pullRequest));
  assert.equal(unbound.record.decision, 'denied');
  assert.equal(unbound.record.reason, 'merge-ref-missing');
  assert.equal('mergeSha' in pullRequest, false);
  const api = await producedEvidenceApiFixture(t, [unbound, approved]);
  const result = await runConsumer(t, api.apiUrl, ['--once']);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`run=${approved.runId}`));
  assert.match(result.output, /decision=approved\n/);
  assert.deepEqual(
    api.requests.filter((request) => request.url?.includes('/actions/artifacts/')).map((request) => request.url),
    [
      `/repos/upstream/vega/actions/artifacts/${unbound.artifactId}/zip`,
      `/repos/upstream/vega/actions/artifacts/${approved.artifactId}/zip`,
    ],
  );
});

test('consumer keeps polling past genuine unbound evidence until exact approval arrives', async (t) => {
  const unbound = await produceEvidence(t, { runId: runId + 310, mergeSha: null });
  const approved = await produceEvidence(t, { runId: runId + 410, authorization: digest });
  const api = await producedEvidenceApiFixture(t, [unbound, approved], new Map([[approved.runId, 120]]));
  const result = await runConsumer(t, api.apiUrl, ['--timeout-ms', '1000', '--interval-ms', '15']);
  const runListRequests = api.requests.filter((request) => request.url?.includes('/actions/workflows/ci-approval.yml/runs'));

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`run=${approved.runId}`));
  assert.ok(runListRequests.length >= 2, `expected polling, saw ${runListRequests.length} run list requests`);
});

test('genuine unbound evidence alone times out without approval or denial', async (t) => {
  const unbound = await produceEvidence(t, { runId: runId + 320, mergeSha: null });
  const clock = controlledClock(t);
  let archiveResponses = 0;
  const api = await producedEvidenceApiFixture(t, [unbound], new Map(), (responseCount) => {
    archiveResponses = responseCount;
    if (archiveResponses === 2) clock.advance(180);
  });
  const result = await runConsumer(
    t,
    api.apiUrl,
    ['--timeout-ms', '180', '--interval-ms', '30'],
    defaultCandidateFiles,
    clock,
    AbortSignal.timeout(15_000),
  );
  const runListRequests = api.requests.filter((request) => request.url?.includes('/actions/workflows/ci-approval.yml/runs'));

  assert.equal(result.status, 1);
  assert.match(result.stderr, /absent|still unavailable|no approval/i);
  assert.equal(result.output, '');
  assert.ok(runListRequests.length >= 2, `expected polling, saw ${runListRequests.length} run list requests`);
  assert.ok(archiveResponses >= 2, `expected two archive responses, saw ${archiveResponses}`);
});

test('a genuine denial for the intended merge stops before an older approval', async (t) => {
  const denied = await produceEvidence(t, { runId: runId + 330, authorization: '9'.repeat(64) });
  const olderApproval = await produceEvidence(t, { runId: runId + 430, authorization: digest });
  assert.equal(denied.record.decision, 'denied');
  assert.equal(denied.record.reason, 'digest-mismatch');
  const api = await producedEvidenceApiFixture(t, [denied, olderApproval]);
  const result = await runConsumer(t, api.apiUrl, ['--once']);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /denied|digest-mismatch/);
  assert.equal(result.output, '');
  assert.equal(api.requests.some((request) => request.url?.includes(`/actions/runs/${olderApproval.runId}/artifacts`)), false);
  assert.equal(api.requests.some((request) => request.url?.includes(`/actions/artifacts/${olderApproval.artifactId}/zip`)), false);
});

test('a genuine revision-binding denial for the intended merge remains authoritative', async (t) => {
  const bindingDenied = await produceEvidence(t, {
    runId: runId + 340,
    parents: [testedBaseSha, '8'.repeat(40)],
    authorization: digest,
  });
  const olderApproval = await produceEvidence(t, { runId: runId + 450, authorization: digest });
  assert.equal(bindingDenied.record.decision, 'denied');
  assert.equal(bindingDenied.record.reason, 'revision-binding-mismatch');
  const api = await producedEvidenceApiFixture(t, [bindingDenied, olderApproval]);
  const result = await runConsumer(t, api.apiUrl, ['--once']);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /denied|revision-binding-mismatch/);
  assert.equal(result.output, '');
  assert.equal(api.requests.some((request) => request.url?.includes(`/actions/artifacts/${olderApproval.artifactId}/zip`)), false);
});

test('consumer accepts a genuine not-required record for an empty tested revision', async (t) => {
  const notRequired = await produceEvidence(t, {
    runId: runId + 440,
    files: new Map<string, string>(),
    authorization: null,
  });
  assert.equal(notRequired.record.decision, 'not-required');
  assert.equal(notRequired.record.reason, 'no-executable-config');
  const api = await producedEvidenceApiFixture(t, [notRequired]);
  const result = await runConsumer(t, api.apiUrl, ['--once'], new Map<string, string>());

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.output, /decision=not-required\n/);
});

test('an unbound record cannot become positive approval without an evaluated merge', async (t) => {
  const record = approvalRecord({ decision: 'approved' });
  const pullRequest = record.pullRequest;
  assert.ok(isRecord(pullRequest));
  delete pullRequest.mergeSha;
  const executable = record.executableConfig;
  assert.ok(isRecord(executable));
  executable.configHash = null;
  executable.hasExecutableConfig = false;
  executable.inputs = [];
  executable.unsupported = [];
  const api = await consumerApiFixture(t, { record });
  const result = await runConsumer(t, api.apiUrl, ['--once']);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /evaluated merge|merge-ref-missing|positive approval|malformed/i);
  assert.equal(result.output, '');
});

test('mismatched revision, repository, schema, and producer identity are rejected', async (t) => {
  const cases: readonly { readonly name: string; readonly record: Record<string, unknown>; readonly pattern: RegExp }[] = [
    { name: 'schema', record: approvalRecord({ schema: 'other/schema' }), pattern: /schema/i },
    { name: 'repository', record: approvalRecord({ repositoryFullName: 'other/vega' }), pattern: /repository/i },
    { name: 'pull request', record: approvalRecord({ pullRequestNumber: prNumber + 1 }), pattern: /pull request|number/i },
    { name: 'head', record: approvalRecord({ headSha: '8'.repeat(40) }), pattern: /head/i },
    { name: 'malformed merge revision', record: approvalRecord({ mergeSha: 'not-a-commit-sha' }), pattern: /merge revision|malformed/i },
    { name: 'malformed digest', record: approvalRecord({ configHash: '0'.repeat(63) }), pattern: /digest|malformed/i },
    { name: 'workflow path', record: approvalRecord({ workflowPath: '.github/workflows/ci.yml' }), pattern: /workflow.*path|ci-approval/i },
    { name: 'event', record: approvalRecord({ eventName: 'pull_request' }), pattern: /event|pull_request_target/i },
    { name: 'run id', record: approvalRecord({ producerRunId: String(runId + 1) }), pattern: /run id|runId/i },
    { name: 'run attempt', record: approvalRecord({ producerRunAttempt: String(runAttempt + 1) }), pattern: /run attempt|runAttempt/i },
    { name: 'artifact name', record: approvalRecord({ producerArtifactName: `${artifactName}-forged` }), pattern: /artifact.*name/i },
  ];
  for (const entry of cases) {
    await t.test(entry.name, async () => {
      const api = await consumerApiFixture(t, { record: entry.record });
      const result = await runConsumer(t, api.apiUrl, ['--once']);
      assert.equal(result.status, 1);
      assert.match(result.stderr, entry.pattern);
      assert.equal(result.output, '');
    });
  }
});

test('a prefix-matching artifact with a noncanonical producing-run name is rejected', async (t) => {
  const forgedName = `${artifactName}-forged`;
  const api = await consumerApiFixture(t, {
    listedArtifactName: forgedName,
    record: approvalRecord({ producerArtifactName: forgedName }),
  });
  const result = await runConsumer(t, api.apiUrl, ['--once']);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /exact producing-run artifact name/i);
  assert.equal(result.output, '');
});

test('a successful run from the wrong workflow or event cannot supply approval', async (t) => {
  for (const run of [
    { event: 'pull_request' },
    { path: '.github/workflows/ci.yml' },
    { conclusion: 'failure' },
    { status: 'in_progress' },
  ]) {
    const api = await consumerApiFixture(t, { run });
    const result = await runConsumer(t, api.apiUrl, ['--once']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /missing|absent|no approval/i);
    assert.equal(result.output, '');
  }
});

test('a zip entry declaring an oversized uncompressed file is rejected before inflation', async (t) => {
  const zipBytes = zipSingleFile('approval-record.json', `${JSON.stringify(approvalRecord(), null, 2)}\n`);
  let centralOffset = -1;
  for (let offset = 0; offset + 4 <= zipBytes.length; offset += 1) {
    if (zipBytes.readUInt32LE(offset) === 0x02014b50) {
      centralOffset = offset;
      break;
    }
  }
  assert.ok(centralOffset >= 0);
  zipBytes.writeUInt32LE(5 * 1024 * 1024 + 1, centralOffset + 24);
  const api = await consumerApiFixture(t, { zipBytes });
  const result = await runConsumer(t, api.apiUrl, ['--once']);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /zip entry exceeds the size limit/i);
  assert.equal(result.output, '');
});

test('malformed artifact archives and malformed records fail closed', async (t) => {
  const malformedZip = await consumerApiFixture(t, { zipBytes: Buffer.from('not a zip') });
  const zipResult = await runConsumer(t, malformedZip.apiUrl, ['--once']);
  assert.equal(zipResult.status, 1);
  assert.match(zipResult.stderr, /zip|archive|malformed/i);

  const zipBytes = zipSingleFile('approval-record.json', JSON.stringify(approvalRecord()));
  const centralOffset = zipBytes.readUInt32LE(zipBytes.length - 6);
  const checksum = zipBytes.readUInt32LE(centralOffset + 16);
  zipBytes.writeUInt32LE((checksum ^ 1) >>> 0, centralOffset + 16);
  const damaged = await consumerApiFixture(t, { zipBytes });
  const damagedResult = await runConsumer(t, damaged.apiUrl, ['--once']);
  assert.equal(damagedResult.status, 1);
  assert.match(damagedResult.stderr, /integrity/i);

  const malformedJson = await consumerApiFixture(t, { zipBytes: zipSingleFile('approval-record.json', '{') });
  const jsonResult = await runConsumer(t, malformedJson.apiUrl, ['--once']);
  assert.equal(jsonResult.status, 1);
  assert.match(jsonResult.stderr, /json|malformed|parse/i);
});

test('not-required releases only a revision recorded with no executable-config input', async (t) => {
  const valid = await consumerApiFixture(t, {
    record: approvalRecord({ decision: 'not-required', reason: 'no-executable-config', hasExecutableConfig: false }),
  });
  const validResult = await runConsumer(t, valid.apiUrl, ['--once'], new Map());
  assert.equal(validResult.status, 0, validResult.stderr);
  assert.match(validResult.output, /decision=not-required\n/);

  const inconsistent = await consumerApiFixture(t, {
    record: approvalRecord({ decision: 'not-required', reason: 'no-executable-config', hasExecutableConfig: true }),
  });
  const inconsistentResult = await runConsumer(t, inconsistent.apiUrl, ['--once']);
  assert.equal(inconsistentResult.status, 1);
  assert.match(inconsistentResult.stderr, /not-required|executable-config/i);
});
