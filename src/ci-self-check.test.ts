import assert from 'node:assert/strict';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import test, { after, before, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveCacheRoot } from './core/cache.js';
import { base, hash } from './ci-approval-workflow.test.fixture.js';

const project = fileURLToPath(new URL('..', import.meta.url));
const variable = 'SVEGA_APPROVED_CONFIG_SHA256';
const overlay = '{"checks":[{"id":"protected","command":"printf approved"}]}\n';
const digest = hash(overlay);
const archiveSha256 = '8ac8488422c30d552735bae11b92a2d014d8e02e8608702acc08f9a2d8a9abb2';
const jarSha256 = 'e5223915507b65cc5f1638bd037ede60f8a4fc1644aff46355779f9b05df9262';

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

test('cold and warm preparation prove the pinned solver in the same external cache as Vega', async t => {
  const f = fixture(t);
  assert.equal(existsSync(f.binary), false);
  for (const proof of ['[ok] Verified', 'No violation found']) {
    f.state.prepare = { status: 0, stdout: proof };
    const result = await f.check();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(f.binary, 'utf8'), 'pinned solver');
    const [quint, vega] = f.calls.slice(-2);
    assert.equal(quint?.file, 'quint');
    assert.equal(quint?.options.timeout, 300_000);
    assert.equal(quint?.options.cwd, f.home);
    assert.equal(quint?.options.env.QUINT_HOME, f.quintHome);
    const spec = join(f.home, 'ci-warmup.qnt');
    assert.match(readFileSync(spec, 'utf8'), /val safetyInvariant = value == 0/);
    assert.deepEqual(quint?.args, [
      'verify', spec, '--backend', 'apalache', '--main', 'CiWarmup', '--invariant', 'safetyInvariant', '--max-steps', '1',
    ]);
    assert.equal(vega?.file, process.execPath);
    assert.equal(vega?.options.cwd, f.root);
    assert.equal(vega?.options.env.QUINT_HOME, f.quintHome);
    assert.deepEqual(vega?.args, [join(f.root, 'bin', 'svega'), 'check', '--json', '--home', f.home, '--base', base]);
  }
  assert.deepEqual(f.events, [
    'download', 'hash archive', 'tar', 'hash jar', 'quint', process.execPath,
    'hash jar', 'quint', process.execPath,
  ]);
  assert.equal(existsSync(f.state.downloadPath), false);
});

test('archive SHA-256 mismatch prevents unpacking and solver execution', async t => {
  const f = fixture(t);
  f.state.archive = 'different archive';
  const result = await f.check();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /apalache\.tgz SHA-256 mismatch/);
  assert.ok(result.stderr.includes(`expected ${archiveSha256}, got ${hash(f.state.archive)}`));
  assert.deepEqual(f.events, ['download', 'hash archive']);
  assert.equal(existsSync(f.state.downloadPath), false);
  assert.equal(existsSync(f.binary), false);
  assert.equal(existsSync(f.marker), false);
});

test('a mismatched unpacked JAR stops cold preparation before Quint', async t => {
  const f = fixture(t);
  f.state.jar = 'different jar';
  const result = await f.check();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /apalache\.jar SHA-256 mismatch/);
  assert.ok(result.stderr.includes(`expected ${jarSha256}, got ${hash(f.state.jar)}`));
  assert.deepEqual(f.events, ['download', 'hash archive', 'tar', 'hash jar']);
  assert.equal(existsSync(f.marker), false);
});

for (const condition of ['mismatched', 'missing']) {
  test(`a ${condition} cached JAR stops warm preparation before Quint`, async t => {
    const f = fixture(t);
    mkdirSync(dirname(f.binary), { recursive: true });
    writeFileSync(f.binary, 'pinned solver');
    if (condition === 'mismatched') {
      mkdirSync(dirname(f.jar), { recursive: true });
      writeFileSync(f.jar, 'different jar');
    }
    const result = await f.check();
    assert.equal(result.status, 1);
    assert.match(result.stderr, condition === 'mismatched' ? /apalache\.jar SHA-256 mismatch/ : /missing.*apalache\.jar/);
    assert.deepEqual(f.events, condition === 'mismatched' ? ['hash jar'] : []);
    assert.equal(existsSync(f.marker), false);
  });
}

for (const [label, prepare, reason] of [
  ['missing proof', { status: 0, stdout: 'download complete' }, /proof marker/],
  ['missing binary', { status: 0, stdout: '[ok]' }, /pinned solver 0\.62\.4/],
  ['nonzero exit', { status: 1, stdout: '[ok]' }, /status 1/],
  ['signal', { status: null, stdout: '', signal: 'SIGTERM' }, /SIGTERM/],
  ['timeout', { status: null, stdout: '', error: new Error('ETIMEDOUT') }, /ETIMEDOUT/],
] as const) {
  test(`Apalache preparation stops before Vega on ${label}`, async t => {
    const f = fixture(t);
    f.state.prepare = prepare;
    f.state.install = label !== 'missing binary';
    const result = await f.check();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Apalache preparation failed/);
    assert.match(result.stderr, reason);
    if (!f.state.install) assert.equal(f.events.includes('quint'), false);
    assert.equal(existsSync(f.marker), false);
  });
}

const model = passing('task-lifecycle');
for (const [label, gate, reason] of [
  ['command timeout', { status: null, error: new Error('ETIMEDOUT'), stdout: '' }, /ETIMEDOUT/],
  ['signal', { status: null, signal: 'SIGTERM', stdout: '' }, /SIGTERM/],
  ['nonzero exit', { ...report([model]), status: 1 }, /exited with status 1/],
  ['invalid JSON', { status: 0, stdout: 'pass' }, /JSON gate report/],
  ['failing gate', report([model], 'fail'), /report status is fail/],
  ['empty outcomes', report([]), /expected models/],
  ['duplicate outcomes', report([model, model]), /expected models/],
  ['wrong outcome', report([passing('dispatch')]), /expected models/],
  ['solver timeout', report([{ ...model, solverStatus: 'inconclusive' }]), /solverStatus=inconclusive/],
  ['missing witness', report([{ ...model, witnessStatus: 'not-run' }]), /witnessStatus=not-run/],
  ['surviving mutant', report([{ ...model, mutantStatus: 'fail' }]), /mutantStatus=fail/],
  ['drift', report([{ ...model, driftStatus: 'drift' }]), /driftStatus=drift/],
] as const) {
  test(`Vega fails after successful preparation on ${label}`, async t => {
    const f = fixture(t);
    f.state.gate = gate;
    const result = await f.check();
    assert.equal(result.status, 1);
    assert.match(result.stdout, /prepared pinned Apalache 0\.62\.4/);
    assert.equal(existsSync(f.binary), true);
    assert.equal(existsSync(f.marker), true);
    assert.match(result.stderr, reason);
  });
}
