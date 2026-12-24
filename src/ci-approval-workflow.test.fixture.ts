import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { crc32 } from 'node:zlib';
import { ensureDir, resolveCacheRoot } from './core/cache.js';

const workflowPath = '.github/workflows/ci-approval.yml';

type FetchImpl = (
  url: string,
  init?: { readonly headers?: Readonly<Record<string, string>>; readonly signal?: AbortSignal },
) => Promise<Response>;

type Runner = (input: { argv: string[]; env: NodeJS.ProcessEnv; fetchImpl?: FetchImpl }) => Promise<{
  status: number;
  stdout: string;
  stderr: string;
}>;

type SyncRunner = (input: { argv?: string[]; env?: NodeJS.ProcessEnv }) => {
  status: number;
  stdout: string;
  stderr: string;
};

const { runCiApprovalProducer }: { runCiApprovalProducer: Runner } =
  await import(new URL('../scripts/ci-approval-producer.mjs', import.meta.url).href);
const { runCiApprovalConsumer }: { runCiApprovalConsumer: Runner } =
  await import(new URL('../scripts/ci-approval-consumer.mjs', import.meta.url).href);
const { runCiApprovalGate }: { runCiApprovalGate: SyncRunner } =
  await import(new URL('../scripts/ci-approval-gate.mjs', import.meta.url).href);
const { runCiConfigDigest }: { runCiConfigDigest: SyncRunner } =
  await import(new URL('../scripts/ci-config-digest.mjs', import.meta.url).href);

export function recordArchive(record: Buffer): Buffer {
  const name = Buffer.from('approval-record.json');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc32(record), 14);
  local.writeUInt32LE(record.length, 18);
  local.writeUInt32LE(record.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(20, 4);
  local.copy(central, 6, 4);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + record.length, 16);
  return Buffer.concat([local, name, record, central, name, end]);
}

const repository = 'upstream/project';
const base = '1'.repeat(40);
const head = '2'.repeat(40);
const merge = '3'.repeat(40);
const testedBase = '4'.repeat(40);
const config = '.dependency-cruiser.cjs';
const content = 'throw new Error("candidate config executed");\n';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const digest = hash(JSON.stringify([null, [[config, hash(content)]]]));
const run = { id: 123, run_attempt: 2, event: 'pull_request_target', path: workflowPath, status: 'completed', conclusion: 'success' };

interface Scenario {
  label: string;
  approval?: string;
  fork?: boolean;
  empty?: boolean;
  secondParent?: string;
  decision: 'approved' | 'denied' | 'not-required';
  reason: string;
}

const scenarios: Scenario[] = [
  { label: 'reviewed config', approval: digest, decision: 'approved', reason: 'digest-match' },
  { label: 'fork with reviewed config', fork: true, approval: digest, decision: 'approved', reason: 'digest-match' },
  { label: 'missing approval', decision: 'denied', reason: 'missing-authorization' },
  { label: 'wrong approval', approval: 'a'.repeat(64), decision: 'denied', reason: 'digest-mismatch' },
  { label: 'stale merge parent', secondParent: '5'.repeat(40), approval: digest, decision: 'denied', reason: 'revision-binding-mismatch' },
  { label: 'empty covered set', empty: true, decision: 'not-required', reason: 'no-executable-config' },
];

async function githubFixture(
  t: TestContext,
  files: ReadonlyMap<string, string>,
  secondParent: string,
  inMemoryFetch = false,
) {
  const prefix = `/repos/${repository}`;
  const responses = new Map<string, string | Buffer>([
    [`${prefix}/git/matching-refs/pull/41/merge`, JSON.stringify([{ ref: 'refs/pull/41/merge', object: { type: 'commit', sha: merge } }])],
    [`${prefix}/commits/${merge}`, JSON.stringify({ sha: merge, parents: [{ sha: testedBase }, { sha: secondParent }] })],
    [`${prefix}/actions/workflows/ci-approval.yml/runs`, JSON.stringify({ workflow_runs: [run] })],
  ]);
  if (inMemoryFetch) {
    const fetchImpl: FetchImpl = async (rawUrl, init) => {
      const url = new URL(rawUrl);
      const authHeader = new Headers(init?.headers).get('authorization');
      if (authHeader === 'Bearer fixture') {
        const body = responses.get(url.pathname);
        if (body !== undefined) {
          return typeof body === 'string' ? new Response(body, { status: 200 }) : new Response(new Uint8Array(body), { status: 200 });
        }
        const contents = `${prefix}/contents/`;
        if (url.pathname.startsWith(contents) && url.searchParams.get('ref') === merge) {
          const text = files.get(url.pathname.slice(contents.length));
          if (text === undefined) return new Response('', { status: 404 });
          return new Response(JSON.stringify({ type: 'file', content: Buffer.from(text).toString('base64') }), { status: 200 });
        }
      }
      return new Response('', { status: 403 });
    };
    t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal);
    t.mock.method(globalThis, 'fetch', async (inputUrl: string | URL | Request, init?: RequestInit) => {
      const resolvedUrl = typeof inputUrl === 'string' ? inputUrl : inputUrl instanceof URL ? inputUrl.href : inputUrl.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method !== 'GET') return new Response('', { status: 403 });
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
      return fetchImpl(resolvedUrl, { headers });
    });
    return {
      url: 'https://api.github.test',
      fetchImpl,
      publish(name: string, record: Buffer) {
        responses.set(`${prefix}/actions/runs/123/artifacts`, JSON.stringify({ artifacts: [{ id: 789, name }] }));
        responses.set(`${prefix}/actions/artifacts/789/zip`, recordArchive(record));
      },
    };
  }
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (request.method === 'GET' && request.headers.authorization === 'Bearer fixture') {
      const body = responses.get(url.pathname);
      if (body) {
        response.end(body);
        return;
      }
      const contents = `${prefix}/contents/`;
      if (url.pathname.startsWith(contents) && url.searchParams.get('ref') === merge) {
        const text = files.get(url.pathname.slice(contents.length));
        if (text === undefined) {
          response.writeHead(404).end();
          return;
        }
        response.end(JSON.stringify({ type: 'file', content: Buffer.from(text).toString('base64') }));
        return;
      }
    }
    response.writeHead(403).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}`,
    fetchImpl: undefined,
    publish(name: string, record: Buffer) {
      responses.set(`${prefix}/actions/runs/123/artifacts`, JSON.stringify({ artifacts: [{ id: 789, name }] }));
      responses.set(`${prefix}/actions/artifacts/789/zip`, recordArchive(record));
    },
  };
}

export async function produceArtifact(
  t: TestContext,
  scenario: Scenario,
  options?: { readonly inMemoryFetch?: boolean },
) {
  const cache = resolveCacheRoot();
  await ensureDir(cache);
  const root = mkdtempSync(join(cache, 'ci-approval-workflow-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const candidate = join(root, 'candidate');
  mkdirSync(candidate);
  const files = scenario.empty ? new Map<string, string>() : new Map([[config, content]]);
  for (const [path, text] of files) writeFileSync(join(candidate, path), text);
  const event = join(root, 'event.json');
  const record = join(root, 'approval-record.json');
  const output = join(root, 'producer-output');
  const headRepo = scenario.fork ? 'contributor/project' : repository;
  writeFileSync(event, JSON.stringify({
    repository: { full_name: repository },
    pull_request: {
      number: 41,
      base: { ref: 'main', sha: base },
      head: { ref: 'feature', sha: head, repo: { full_name: headRepo, fork: scenario.fork ?? false } },
    },
  }));

  const api = await githubFixture(t, files, scenario.secondParent ?? head, options?.inMemoryFetch === true);
  const env = { GITHUB_API_URL: api.url, GITHUB_REPOSITORY: repository, GITHUB_TOKEN: 'fixture' };
  const produced = await runCiApprovalProducer({
    argv: ['--event-path', event, '--out', record, '--github-output', output],
    env: {
      ...env,
      GITHUB_EVENT_NAME: run.event,
      GITHUB_WORKFLOW_REF: `${repository}/${workflowPath}@refs/heads/main`,
      GITHUB_JOB: 'produce',
      GITHUB_RUN_ID: String(run.id),
      GITHUB_RUN_ATTEMPT: String(run.run_attempt),
      SVEGA_APPROVED_CONFIG_SHA256: scenario.approval ?? '',
    },
    ...(api.fetchImpl === undefined ? {} : { fetchImpl: api.fetchImpl }),
  });
  assert.equal(produced.status, 0, produced.stderr);
  const outputs = readFileSync(output, 'utf8');
  const artifactName = /^artifact-name=(.+)$/m.exec(outputs)?.[1] ?? '';
  assert.equal(artifactName, `svega-executable-config-approval-pr-41-head-${head}-run-123-attempt-2`);
  const bytes = readFileSync(record);
  api.publish(artifactName, bytes);
  const evidence: Record<string, unknown> = JSON.parse(bytes.toString('utf8'));
  return { root, candidate, env, evidence, headRepo, fetchImpl: api.fetchImpl };
}

export {
  base, digest, hash, head, merge, runCiApprovalConsumer, runCiApprovalGate, runCiConfigDigest,
  scenarios, testedBase, workflowPath,
};

const { homepage }: { homepage: string } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
export const workflowRepository = new URL(homepage).pathname.slice(1);

export function workflow(name: string): string {
  return readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
}

export function job(caller: string, name: string): string {
  const block = workflow(caller).split(/^  (?=[\w-]+:$)/m).find(section => section.startsWith(name + ':\n'));
  assert.ok(block, `Missing ${caller} job ${name}`);
  return block.trimEnd();
}

export function assertApprovalFirst(caller: string, name: string): void {
  const block = job(caller, name);
  assert.match(block, /^    needs: approval\n    if: always\(\)$/m);
  const steps = block.split('    steps:\n');
  assert.equal(steps.length, 2);
  assert.ok(steps[1]?.startsWith([
    '      - name: Require independent approval',
    '        env:',
    '          APPROVAL_RESULT: ${{ needs.approval.result }}',
    '        run: |',
    '          if [ "$APPROVAL_RESULT" != "success" ]; then',
    '            echo "independent executable-config approval did not pass: $APPROVAL_RESULT" >&2',
    '            exit 1',
    '          fi',
    ...(name === 'check' ? ['        shell: bash'] : []),
    '      - uses: actions/checkout@v7',
  ].join('\n') + '\n'), `${caller} / ${name} must fail before checkout`);
}
