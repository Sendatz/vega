import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { crc32 } from 'node:zlib';
import { ensureDir, resolveCacheRoot } from './core/cache.js';

const workflowPath = '.github/workflows/ci-approval.yml';

test('only the trusted base producer runs with read-only contents and uploads its named record', () => {
  const workflow = readFileSync(new URL(`../${workflowPath}`, import.meta.url), 'utf8');
  const lines = workflow.split(/\r?\n/).filter(line => line.trim());
  assert.deepEqual(lines, [
    'name: CI executable config approval producer',
    'on:',
    '  pull_request_target:',
    '    types: [opened, synchronize, reopened]',
    'permissions:',
    '  contents: read',
    'concurrency:',
    '  group: ci-approval-${{ github.event.pull_request.number }}',
    '  cancel-in-progress: true',
    'jobs:',
    '  produce:',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 5',
    '    steps:',
    '      - name: Check out trusted producer',
    '        uses: actions/checkout@v7',
    '        with:',
    '          ref: ${{ github.event.pull_request.base.sha }}',
    '          persist-credentials: false',
    '      - uses: actions/setup-node@v7',
    '        with:',
    '          node-version: 22',
    '          package-manager-cache: false',
    '      - name: Produce approval record',
    '        id: produce',
    '        env:',
    '          GITHUB_TOKEN: ${{ github.token }}',
    '          SVEGA_APPROVED_CONFIG_SHA256: ${{ vars.SVEGA_APPROVED_CONFIG_SHA256 }}',
    '        run: node scripts/ci-approval-producer.mjs --event-path "$GITHUB_EVENT_PATH" --out approval-record.json --github-output "$GITHUB_OUTPUT"',
    '      - name: Upload approval record',
    '        uses: actions/upload-artifact@v7',
    '        with:',
    '          name: ${{ steps.produce.outputs.artifact-name }}',
    '          path: approval-record.json',
    '          if-no-files-found: error',
    '          retention-days: 30',
  ]);
});

test('CI and release remain independent of the producer during rollout', () => {
  for (const name of ['ci', 'release']) {
    const caller = readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
    assert.doesNotMatch(caller, /ci-approval|SVEGA_APPROVED_CONFIG_SHA256|needs:\s*approval/);
    assert.match(caller, /run: npm run check/);
  }
});

type Runner = (input: { argv: string[]; env: NodeJS.ProcessEnv }) => Promise<{
  status: number;
  stdout: string;
  stderr: string;
}>;

const { runCiApprovalProducer }: { runCiApprovalProducer: Runner } =
  await import(new URL('../scripts/ci-approval-producer.mjs', import.meta.url).href);
const { runCiApprovalConsumer }: { runCiApprovalConsumer: Runner } =
  await import(new URL('../scripts/ci-approval-consumer.mjs', import.meta.url).href);

function recordArchive(record: Buffer): Buffer {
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

async function githubFixture(t: TestContext, files: ReadonlyMap<string, string>, secondParent: string) {
  const prefix = `/repos/${repository}`;
  const responses = new Map<string, string | Buffer>([
    [`${prefix}/git/matching-refs/pull/41/merge`, JSON.stringify([{ ref: 'refs/pull/41/merge', object: { type: 'commit', sha: merge } }])],
    [`${prefix}/commits/${merge}`, JSON.stringify({ sha: merge, parents: [{ sha: testedBase }, { sha: secondParent }] })],
    [`${prefix}/actions/workflows/ci-approval.yml/runs`, JSON.stringify({ workflow_runs: [run] })],
  ]);
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (request.method === 'GET') {
      const body = responses.get(url.pathname);
      if (body) return response.end(body);
      const contents = `${prefix}/contents/`;
      if (url.pathname.startsWith(contents) && url.searchParams.get('ref') === merge) {
        const text = files.get(url.pathname.slice(contents.length));
        if (text === undefined) return response.writeHead(404).end();
        return response.end(JSON.stringify({ type: 'file', content: Buffer.from(text).toString('base64') }));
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
    publish(name: string, record: Buffer) {
      responses.set(`${prefix}/actions/runs/123/artifacts`, JSON.stringify({ artifacts: [{ id: 789, name }] }));
      responses.set(`${prefix}/actions/artifacts/789/zip`, recordArchive(record));
    },
  };
}

for (const scenario of scenarios) {
  test(`producer artifact reaches the consumer for ${scenario.label}`, async t => {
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
    const result = join(root, 'consumer-output');
    const headRepo = scenario.fork ? 'contributor/project' : repository;
    writeFileSync(event, JSON.stringify({
      repository: { full_name: repository },
      pull_request: {
        number: 41,
        base: { ref: 'main', sha: base },
        head: { ref: 'feature', sha: head, repo: { full_name: headRepo, fork: scenario.fork ?? false } },
      },
    }));

    const api = await githubFixture(t, files, scenario.secondParent ?? head);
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
    });
    assert.equal(produced.status, 0, produced.stderr);
    const outputs = readFileSync(output, 'utf8');
    const artifactName = /^artifact-name=(.+)$/m.exec(outputs)?.[1] ?? '';
    assert.equal(artifactName, `svega-executable-config-approval-pr-41-head-${head}-run-123-attempt-2`);
    const bytes = readFileSync(record);
    api.publish(artifactName, bytes);
    const evidence: Record<string, unknown> = JSON.parse(bytes.toString('utf8'));
    assert.equal(evidence.decision, scenario.decision);
    assert.equal(evidence.reason, scenario.reason);
    assert.deepEqual(evidence.pullRequest, {
      number: 41,
      base: { ref: 'main', sha: base, testedSha: testedBase },
      head: { ref: 'feature', sha: head, repository: { fullName: headRepo, fork: scenario.fork ?? false } },
      mergeSha: merge,
    });

    const consumed = await runCiApprovalConsumer({
      env,
      argv: ['--once', '--pr-number', '41', '--head-sha', head, '--merge-sha', merge, '--root', candidate, '--output', result],
    });
    if (scenario.decision === 'denied') {
      assert.equal(consumed.status, 1);
      assert.ok(consumed.stderr.includes(`denied (${scenario.reason})`), consumed.stderr);
      assert.equal(existsSync(result), false);
    } else {
      assert.equal(consumed.status, 0, consumed.stderr);
      assert.equal(readFileSync(result, 'utf8'), `digest=${scenario.empty ? hash('') : digest}\ndecision=${scenario.decision}\n`);
    }
  });
}
