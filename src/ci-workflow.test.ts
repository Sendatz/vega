import assert from 'node:assert/strict';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import test, { after, before, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveCacheRoot } from './core/cache.js';
import { defaultTrustStorePath, loadTrustStore } from './core/trust.js';
import {
  base, hash, head, job, merge, recordArchive, runCiApprovalConsumer, workflow, workflowPath,
} from './ci-approval-workflow.test.fixture.js';

const project = fileURLToPath(new URL('..', import.meta.url));
const variable = 'SVEGA_APPROVED_CONFIG_SHA256';
const overlay = '{"checks":[{"id":"protected","command":"printf approved"}]}\n';
const digest = hash(overlay);
const archiveSha256 = '8ac8488422c30d552735bae11b92a2d014d8e02e8608702acc08f9a2d8a9abb2';
const jarSha256 = 'e5223915507b65cc5f1638bd037ede60f8a4fc1644aff46355779f9b05df9262';
const all = ['task-lifecycle', 'upgrade-reconciler', 'automation-hold', 'mission-scheduling', 'step-lifetime', 'dispatch'];
const { specs }: { specs: { id: string; coveredFiles: string[] }[] } =
  JSON.parse(readFileSync(join(project, 'formal/manifest.json'), 'utf8'));

interface Result {
  status: number | null;
  stdout: string;
  stderr?: string;
  error?: Error;
  signal?: string;
}

interface Options {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeout?: number;
}

interface Ports {
  cwd: string;
  env: NodeJS.ProcessEnv;
  download: (url: string, path: string) => Promise<void>;
  hashFile: (path: string) => string | Promise<string>;
  command: (file: string, args: string[], options: Options) => Result;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const { runCiSelfCheck }: { runCiSelfCheck: (argv: string[], deps: Ports) => Promise<number> } =
  await import(new URL('../scripts/ci-self-check.mjs', import.meta.url).href);
const { evaluateIndependentApproval }: {
  evaluateIndependentApproval: (root: string, value?: string) => { decision: string; configHash: string };
} = await import(new URL('../scripts/ci-executable-config.mjs', import.meta.url).href);

test('CI and release install only after approval and use the exact tested revision', () => {
  for (const caller of ['ci', 'release']) {
    assert.match(workflow(caller), /^permissions:\n  contents: read\n\n/m);
    assert.doesNotMatch(workflow(caller), /continue-on-error|\|\| true|trust approve/);
    for (const name of caller === 'ci' ? ['check', 'formal-models'] : ['build', 'smoke', 'github-release', 'npm-publish']) {
      const block = job(caller, name);
      assert.match(block, /actions\/checkout@v7\n        with:\n          ref: \$\{\{ github\.sha \}\}\n(?:          fetch-depth: 0\n)?          persist-credentials: false\n/);
      const nodeGuard = caller === 'ci' && name === 'check'
        ? "        if: matrix.os != 'macos-latest' || runner.os == 'macOS'\n"
        : '';
      assert.ok(block.includes(`actions/setup-node@v7\n${nodeGuard}        with:\n          node-version: ${name === 'npm-publish' ? 24 : 22}\n`));
      const releaseNeeds = ['approval', 'build', 'smoke', 'github-release'];
      const needs = releaseNeeds.slice(0, ['smoke', 'github-release', 'npm-publish'].indexOf(name) + 2);
      if (caller === 'release' && name !== 'build') {
        assert.deepEqual(block.split('\n').slice(1, 3), [
          `    needs: [${needs.join(', ')}]`,
          "    if: always()" + needs.map(id => ` && needs.${id}.result == 'success'`).join('')
            + (name === 'npm-publish' ? " && vars.NPM_PUBLISH_ENABLED == 'true'" : ''),
        ]);
        assert.match(block, /actions\/download-artifact@v8\n/);
      } else {
        assert.match(block, /node-version: 22\n          cache: npm/);
        assert.deepEqual(block.match(/npm ci.*$/gm), ['npm ci --ignore-scripts']);
        const expectedRun = caller === 'ci' && name === 'check'
          ? "      - if: matrix.os != 'macos-latest' || runner.os == 'macOS'\n        run: npm ci --ignore-scripts\n      - if: matrix.os != 'macos-latest' || runner.os == 'macOS'\n        run: npm run check\n"
          : `npm ci --ignore-scripts\n      - run: npm run ${name === 'formal-models' ? 'build' : 'check'}\n`;
        assert.ok(block.includes(expectedRun));
      }
    }
  }
  const ciCheck = job('ci', 'check');
  assert.ok(ciCheck.includes("runs-on: ${{ matrix.os == 'macos-latest' && github.event_name != 'push' && !contains(github.event.pull_request.labels.*.name, 'ci:macos') && 'ubuntu-latest' || matrix.os }}\n"));
  assert.match(ciCheck, /os: \[ubuntu-latest, macos-latest, windows-latest\]/);
  assert.equal((ciCheck.match(/if: matrix\.os != 'macos-latest' \|\| runner\.os == 'macOS'/g) ?? []).length, 6);
  assert.match(job('release', 'build'), /actions\/upload-artifact@v7\n/);
  const smoke = job('release', 'smoke');
  assert.match(smoke, /os: \[ubuntu-latest, windows-latest\]/);
  assert.match(smoke, /run: node scripts\/tarball-smoke\.mjs "\$\{TARBALL\}"\n        shell: bash$/);
  const [github, npm] = [job('release', 'github-release'), job('release', 'npm-publish')];
  for (const block of [github, npm]) assert.ok(block.includes('test "${actual}" = "${EXPECTED_SHA256}"\n'));
  assert.match(github, /    permissions:\n      contents: write\n    steps:/);
  assert.doesNotMatch(github, /npm publish|environment:/);
  assert.match(npm, /    environment: npm\n    permissions:\n      contents: read\n      id-token: write\n    steps:/);
});

test('formal verification receives the independent digest, full history and pinned toolchain', () => {
  const formal = job('ci', 'formal-models');
  assert.match(formal, /runs-on: ubuntu-latest/);
  assert.match(formal, /fetch-depth: 0/);
  assert.ok(formal.endsWith([
    '      - uses: actions/setup-java@v5',
    '        with:',
    '          distribution: temurin',
    '          java-version: 21',
    '      - run: npm ci --ignore-scripts',
    '      - run: npm run build',
    '      - run: npm install --global --ignore-scripts @informalsystems/quint@0.35.0',
    '      - name: Verify Vega gate and formal models',
    '        env:',
    '          PR_BASE_SHA: ${{ github.event.pull_request.base.sha }}',
    '          PUSH_BEFORE_SHA: ${{ github.event.before }}',
    '          SVEGA_APPROVED_CONFIG_SHA256: ${{ needs.approval.outputs.digest }}',
    '        run: node scripts/ci-self-check.mjs',
  ].join('\n')));
});

function passing(id: string) {
  return { id, solverStatus: 'pass', witnessStatus: 'pass', mutantStatus: 'pass', driftStatus: 'current' };
}

function report(models: ReturnType<typeof passing>[], status = 'pass'): Result {
  return { status: 0, stdout: JSON.stringify({ status, models }) };
}

let sharedCandidateContainer = '';
let sharedCandidateRoot = '';

before(() => {
  const cache = resolveCacheRoot();
  mkdirSync(cache, { recursive: true });
  sharedCandidateContainer = realpathSync(mkdtempSync(join(cache, 'ci-self-check-shared-')));
  sharedCandidateRoot = join(sharedCandidateContainer, 'candidate');
  mkdirSync(sharedCandidateRoot);
  cpSync(join(project, 'formal'), join(sharedCandidateRoot, 'formal'), { recursive: true });
  writeFileSync(join(sharedCandidateRoot, '.svega.json'), overlay);
});

after(() => {
  if (sharedCandidateContainer) rmSync(sharedCandidateContainer, { force: true, recursive: true });
});

function fixture(t: TestContext, options?: { readonly dedicatedRoot?: boolean }) {
  const cache = resolveCacheRoot();
  mkdirSync(cache, { recursive: true });
  const outer = realpathSync(mkdtempSync(join(cache, 'ci-self-check-')));
  t.after(() => rmSync(outer, { force: true, recursive: true }));
  const root = options?.dedicatedRoot ? join(outer, 'candidate') : sharedCandidateRoot;
  const home = join(outer, 'home');
  const marker = join(outer, 'executed');
  const quintHome = join(home, 'quint-home');
  const dist = join(quintHome, 'apalache-dist-0.62.4');
  const jar = join(dist, 'apalache', 'lib', 'apalache.jar');
  const binary = join(dist, 'apalache', 'bin',
    process.platform === 'win32' ? 'apalache-mc.bat' : 'apalache-mc');
  if (options?.dedicatedRoot) {
    mkdirSync(root);
    cpSync(join(project, 'formal'), join(root, 'formal'), { recursive: true });
    writeFileSync(join(root, '.svega.json'), overlay);
  }
  const env: NodeJS.ProcessEnv = { PR_BASE_SHA: base, [variable]: digest };
  const state = {
    changed: ['src/core/work.ts'],
    prepare: { status: 0, stdout: '[ok] verified' } as Result,
    install: true,
    downloadPath: '',
    archive: 'fixture archive',
    jar: 'fixture jar',
    gate: report([passing('task-lifecycle')]),
  };
  const calls: { file: string; args: string[]; options: Options }[] = [];
  const events: string[] = [];
  async function check(...extra: string[]) {
    let stdout = '';
    let stderr = '';
    const status = await runCiSelfCheck(['--home', home, ...extra], {
      cwd: root, env,
      stdout: text => { stdout += text; },
      stderr: text => { stderr += text; },
      async download(url, path) {
        events.push('download');
        assert.equal(url, 'https://github.com/apalache-mc/apalache/releases/download/v0.62.4/apalache.tgz');
        assert.equal(dirname(dirname(path)), home);
        state.downloadPath = path;
        writeFileSync(path, state.archive);
      },
      hashFile(path) {
        const content = readFileSync(path, 'utf8');
        if (path === jar) {
          events.push('hash jar');
          return content === 'fixture jar' ? jarSha256 : hash(content);
        }
        events.push('hash archive');
        return content === 'fixture archive' ? archiveSha256 : hash(content);
      },
      command(file, args, options) {
        calls.push({ file, args, options });
        if (file === 'git') {
          if (args[0] === 'rev-parse') return { status: 0, stdout: base + '\n' };
          if (args[0] === 'merge-base') return { status: 0, stdout: '' };
          if (args[0] === 'diff') return { status: 0, stdout: state.changed.join('\0') + '\0' };
        }
        events.push(file);
        if (file === 'tar') {
          assert.deepEqual(args, ['-xzf', state.downloadPath, '-C', dist]);
          assert.equal(readFileSync(state.downloadPath, 'utf8'), 'fixture archive');
          if (state.install) {
            mkdirSync(dirname(binary), { recursive: true });
            writeFileSync(binary, 'pinned solver');
          }
          mkdirSync(dirname(jar), { recursive: true });
          writeFileSync(jar, state.jar);
          return { status: 0, stdout: '' };
        }
        if (file === 'quint') return state.prepare;
        if (file === process.execPath) {
          writeFileSync(marker, 'approved');
          return state.gate;
        }
        throw new Error(`unexpected command ${file}`);
      },
    });
    return { status, stdout, stderr };
  }
  return { root, home, marker, binary, jar, quintHome, state, env, calls, events, check };
}

for (const [label, value, decision] of [
  ['missing', undefined, 'missing'],
  ['malformed', 'denied', 'invalid'],
  ['mismatched', 'a'.repeat(64), 'mismatch'],
  ['stale', digest, 'mismatch'],
] as const) {
  test(`${label} digest stops the protected command and leaves no trust record`, async t => {
    const f = fixture(t, { dedicatedRoot: label === 'stale' });
    f.env[variable] = value;
    if (label === 'stale') writeFileSync(join(f.root, '.svega.json'), overlay + '\n');
    assert.equal(evaluateIndependentApproval(f.root, value).decision, decision);
    const result = await f.check();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /refusing to run repository-defined commands/);
    assert.deepEqual(f.calls, []);
    assert.equal(existsSync(f.marker), false);
    assert.equal(existsSync(defaultTrustStorePath(f.home)), false);
  });
}

test('the exact approved digest authorizes only the candidate in the isolated trust store', async t => {
  const f = fixture(t);
  assert.equal(evaluateIndependentApproval(f.root, digest).decision, 'approved');
  const result = await f.check();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(f.marker, 'utf8'), 'approved');
  const store = await loadTrustStore(defaultTrustStorePath(f.home));
  assert.deepEqual(Object.keys(store.repos), [f.root]);
  assert.equal(store.repos[f.root]?.configHash, digest);
});

for (const scenario of ['missing', 'denied', 'stale', 'mismatched', 'approved']) {
  test(`PR consumer with ${scenario} evidence controls protected execution`, async t => {
    const f = fixture(t);
    const output = join(f.home, 'approval-output');
    mkdirSync(f.home);
    const repository = 'upstream/project';
    const name = `svega-executable-config-approval-pr-41-head-${head}-run-123-attempt-2`;
    const record = {
      schema: 'svega/executable-config-approval/v1',
      repository: { fullName: repository },
      pullRequest: { number: 41, head: { sha: head }, mergeSha: scenario === 'stale' ? base : merge },
      executableConfig: {
        hasExecutableConfig: true, configHash: scenario === 'mismatched' ? 'f'.repeat(64) : digest,
        inputs: [{ path: '.svega.json', sha256: digest }], unsupported: [],
      },
      authorization: { variable, present: true, digest },
      producer: {
        trustedActor: 'github-actions-workflow-run', evidenceChannel: 'github-actions-workflow-run-artifact',
        workflowPath, eventName: 'pull_request_target', workflowRef: `${repository}/${workflowPath}@refs/heads/main`,
        runId: '123', runAttempt: '2', artifactName: name,
      },
      decision: scenario === 'denied' ? 'denied' : 'approved',
      reason: scenario === 'denied' ? 'revision-binding-mismatch' : 'digest-match',
    };
    const run = { id: 123, run_attempt: 2, event: 'pull_request_target', path: workflowPath, status: 'completed', conclusion: 'success' };
    t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal);
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/ci-approval.yml/runs')) return Response.json({ workflow_runs: scenario === 'missing' ? [] : [run] });
      if (path.endsWith('/123/artifacts')) return Response.json({ artifacts: [{ id: 789, name }] });
      if (path.endsWith('/789/zip')) return new Response(new Uint8Array(recordArchive(Buffer.from(JSON.stringify(record)))));
      throw new Error(`unexpected API request ${path}`);
    });
    const consumed = await runCiApprovalConsumer({
      argv: ['--once', '--pr-number', '41', '--head-sha', head, '--merge-sha', merge, '--root', f.root, '--output', output],
      env: { GITHUB_REPOSITORY: repository },
    });
    const approved = scenario === 'approved';
    assert.equal(consumed.status, approved ? 0 : 1, consumed.stderr);
    assert.equal(existsSync(output), approved);
    if (scenario === 'denied') assert.match(consumed.stderr, /denied \(revision-binding-mismatch\)/);
    if (scenario === 'mismatched') assert.match(consumed.stderr, /does not match the tested merge/);
    f.env[variable] = existsSync(output) ? /^digest=(.+)$/m.exec(readFileSync(output, 'utf8'))?.[1] : undefined;
    const result = await f.check();
    assert.equal(result.status, approved ? 0 : 1, result.stderr);
    assert.equal(existsSync(f.marker), approved);
  });
}

test('each ordinary covered PR selects just its mapped model', async t => {
  assert.deepEqual(specs.map(spec => spec.id).sort(), [...all].sort());
  for (const spec of specs) {
    const f = fixture(t);
    f.state.changed = spec.coveredFiles;
    f.state.gate = report([passing(spec.id)]);
    const result = await f.check();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /mode=mapped/);
    assert.ok(result.stdout.includes(`${spec.id} solver=pass witness=pass mutant=pass drift=current`));
    assert.equal(f.calls.at(-1)?.args.some(arg => arg.startsWith('--files')), false);
  }
});

test('an unrelated PR runs Vega without a solver', async t => {
  const f = fixture(t);
  f.state.changed = ['src/core/work.ts.bak', 'README.md'];
  f.state.gate = report([]);
  const result = await f.check();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.events, [process.execPath]);
  assert.equal(existsSync(f.marker), true);
});

test('pushes and gate or formal asset changes force all mapped paths alongside the actual diff', async t => {
  for (const path of [
    'README.md', '.github/workflows/ci.yml', '.github/workflows/release.yml', workflowPath,
    '.github/workflows/ci-approval-required.yml', 'scripts/ci-self-check.mjs', 'scripts/ci-config-digest.mjs',
    'scripts/ci-approval-producer.mjs', 'scripts/ci-approval-consumer.mjs', 'scripts/ci-approval-contract.mjs',
    'scripts/ci-approval-gate.mjs', 'scripts/ci-executable-config.mjs', 'formal/manifest.json', 'formal/dispatch.qnt',
    'scripts/temporary-directory.mjs',
  ]) {
    const f = fixture(t);
    if (path === 'README.md') {
      f.env.GITHUB_EVENT_NAME = 'push';
      f.env.PUSH_BEFORE_SHA = base;
      delete f.env.PR_BASE_SHA;
    }
    f.state.changed = [path, '--home'];
    f.state.gate = report(all.map(passing));
    const result = await f.check();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /mode=full/);
    const files = [...f.state.changed, ...specs.flatMap(spec => spec.coveredFiles)].sort();
    assert.deepEqual(f.calls.at(-1)?.args.slice(7), files.map(file => `--files=${file}`));
  }
});

test('invalid events, missing bases and a home inside the checkout stop before verification', async t => {
  for (const argv of [['--event', 'pull_request_target'], ['--base', '0'.repeat(40)], ['--home', 'unsafe']]) {
    const f = fixture(t, { dedicatedRoot: argv[0] === '--home' });
    const result = await f.check(...argv);
    assert.equal(result.status, 1);
    assert.equal(existsSync(join(f.root, 'unsafe')), false);
    assert.equal(existsSync(f.marker), false);
  }
});
