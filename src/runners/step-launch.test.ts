import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { ensureDir, resolveCacheRoot } from '../core/cache.js';
import { launchStep } from './step-launch.js';

function execOut(file: string, args: readonly string[], opts: { readonly cwd?: string; readonly env: NodeJS.ProcessEnv }): Promise<string> {
  return new Promise((res, rej) => {
    execFile(file, args, { ...opts, encoding: 'utf8' }, (err, stdout) => (err ? rej(err) : res(stdout)));
  });
}

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

const node = quote(process.execPath);

const report = `
process.stdout.write(JSON.stringify({
  pid: process.pid,
  ordinary: process.env.ORDINARY ?? null,
  marker: process.env.PARENT_ONLY_MARKER ?? null,
  inherited: process.env.INHERITED ?? null,
  coverage: process.env.NODE_V8_COVERAGE ?? null,
}));
process.stderr.write('on stderr');
`;

const parent = `
import { launchStep } from ${JSON.stringify(new URL('./step-launch.js', import.meta.url).href)};
const [command, cwd, mode, explicit] = process.argv.slice(2);
const env = Object.assign(Object.create({ INHERITED: 'from prototype' }), { PATH: process.env.PATH, ORDINARY: 'visible' });
if (mode === 'explicit') env.NODE_V8_COVERAGE = explicit;
if (mode === 'undefined') env.NODE_V8_COVERAGE = undefined;
if (mode === 'frozen') Object.freeze(env);
const keys = Object.keys(env);
const launched = launchStep(command, cwd, env);
if (!launched.ok) throw launched.error;
const { child } = launched;
let stdout = '';
let stderr = '';
child.stdout.on('data', (chunk) => { stdout += chunk; });
child.stderr.on('data', (chunk) => { stderr += chunk; });
const limit = setTimeout(() => process.kill(-child.pid, 'SIGKILL'), 5000);
child.on('close', (code) => {
  clearTimeout(limit);
  process.stdout.write(JSON.stringify({ code, stdout, stderr, keys, keysAfter: Object.keys(env) }));
});
`;

const exhausted = `
import { openSync } from 'node:fs';
import { launchStep } from ${JSON.stringify(new URL('./step-launch.js', import.meta.url).href)};
process.stdout.write('');
try { for (;;) openSync(process.execPath, 'r'); } catch (error) { if (error.code !== 'EMFILE') throw error; }
const launched = launchStep(process.argv[2], process.cwd(), {});
process.on('exit', () => process.stdout.write(JSON.stringify({ ok: launched.ok })));
`;

const polluted = `
import { launchStep } from ${JSON.stringify(new URL('./step-launch.js', import.meta.url).href)};
const [command, cwd] = process.argv.slice(2);
Object.defineProperty(Object.prototype, 'INHERITED', { value: 'from Object.prototype', enumerable: true });
const own = { PATH: process.env.PATH, ORDINARY: 'visible' };
const env = Object.freeze(Object.assign(Object.create(null), own));
const launched = launchStep(command, cwd, env);
if (!launched.ok) throw launched.error;
const { child } = launched;
let stdout = '';
child.stdout.on('data', (chunk) => { stdout += chunk; });
child.stderr.resume();
const limit = setTimeout(() => process.kill(-child.pid, 'SIGKILL'), 5000);
child.on('close', (code) => {
  clearTimeout(limit);
  process.stdout.write(JSON.stringify({
    code,
    stdout,
    unchanged: Object.getPrototypeOf(env) === null && JSON.stringify(env) === JSON.stringify(own),
  }));
});
`;

interface Observed {
  code: number | null;
  stdout: string;
  stderr: string;
  keys: string[];
  keysAfter: string[];
}

interface Reported {
  pid: number;
  ordinary: string | null;
  marker: string | null;
  inherited: string | null;
  coverage: string | null;
}

describe('launchStep', { concurrency: 2 }, () => {
  let scratch = '';

  before(async () => {
    const root = resolveCacheRoot();
    await ensureDir(root);
    scratch = await mkdtemp(join(root, 'step launch '));
    await writeFile(join(scratch, 'report.cjs'), report);
    await writeFile(join(scratch, 'parent.mjs'), parent);
    await writeFile(join(scratch, 'wait.cjs'), 'setTimeout(() => {}, 5000);');
    await writeFile(join(scratch, 'exhausted.mjs'), exhausted);
    await writeFile(join(scratch, 'polluted.mjs'), polluted);
  });

  after(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  async function fromCoveredParent(mode: 'default' | 'undefined' | 'frozen' | 'explicit') {
    const [pCov, eCov] = [join(scratch, `${mode} p-cov`), join(scratch, `${mode} e-cov`)];
    await Promise.all([ensureDir(pCov), ensureDir(eCov)]);
    const out = await execOut(
      process.execPath,
      [join(scratch, 'parent.mjs'), `${node} report.cjs`, scratch, mode, eCov],
      { env: { PATH: process.env['PATH'] ?? '', NODE_V8_COVERAGE: pCov, PARENT_ONLY_MARKER: 'parent' } },
    );
    const observed = JSON.parse(out) as Observed;
    assert.equal(observed.code, 0);
    const child = JSON.parse(observed.stdout) as Reported;
    const hasCov = async (d: string) => (await readdir(d)).some((n) => n.startsWith(`coverage-${child.pid}-`));
    return {
      observed, child, explicitCoverage: eCov,
      inParentDirectory: await hasCov(pCov),
      inExplicitDirectory: await hasCov(eCov),
    };
  }

  for (const mode of ['default', 'undefined', 'frozen'] as const) {
    test(`passes only the own explicit variables with ${mode} coverage input`, async () => {
      const result = await fromCoveredParent(mode);
      assert.equal(result.inParentDirectory, false);
      assert.equal(result.child.coverage, null);
      assert.equal(result.child.ordinary, 'visible');
      assert.equal(result.child.marker, null);
      assert.equal(result.child.inherited, null);
      assert.equal(result.observed.stderr, 'on stderr');
      assert.deepEqual(result.observed.keysAfter, result.observed.keys);
    });
  }

  test('keeps an explicit coverage directory', async () => {
    const result = await fromCoveredParent('explicit');
    assert.equal(result.child.coverage, result.explicitCoverage);
    assert.equal(result.inExplicitDirectory, true);
    assert.equal(result.inParentDirectory, false);
    assert.deepEqual(result.observed.keysAfter, result.observed.keys);
  });

  test('leaves out a label inherited from Object.prototype', async () => {
    const output = await execOut(process.execPath, [join(scratch, 'polluted.mjs'), `${node} report.cjs`, scratch], {
      env: { PATH: process.env['PATH'] ?? '' },
    });
    const observed = JSON.parse(output) as { code: number | null; stdout: string; unchanged: boolean };
    assert.equal(observed.code, 0);
    const child = JSON.parse(observed.stdout) as Reported;
    assert.equal(child.inherited, null);
    assert.equal(child.ordinary, 'visible');
    assert.equal(observed.unchanged, true);
  });

  test('starts the step as its own process group leader', async () => {
    const launched = launchStep(`${node} wait.cjs`, scratch, { PATH: process.env['PATH'] });
    assert.ok(launched.ok);
    const { child } = launched;
    const closed = once(child, 'close');
    const pid = child.pid;
    assert.ok(pid !== undefined);
    try {
      assert.equal(process.kill(-pid, 0), true);
    } finally {
      process.kill(-pid, 'SIGKILL');
      await closed;
    }
  });

  test('returns a synchronous launch failure', async () => {
    const launched = launchStep(`${node} report.cjs`, join(scratch, 'report.cjs', 'absent'), {});
    assert.ok(!launched.ok);
    assert.equal((launched.error as NodeJS.ErrnoException).code, 'ENOTDIR');
  });

  test('reports a launch that could not open output streams as a failure', async () => {
    const output = await execOut(
      '/bin/sh',
      ['-c', 'ulimit -n 64; exec "$0" "$@"', process.execPath, join(scratch, 'exhausted.mjs'), `${node} report.cjs`],
      { cwd: scratch, env: { PATH: process.env['PATH'] ?? '' } },
    );
    assert.deepEqual(JSON.parse(output), { ok: false });
  });

  test('leaves an asynchronous launch failure to the child error event', async () => {
    const launched = launchStep(`${node} report.cjs`, join(scratch, 'absent'), {});
    assert.ok(launched.ok);
    const [error] = await once(launched.child, 'error');
    assert.equal((error as NodeJS.ErrnoException).code, 'ENOENT');
  });
});
