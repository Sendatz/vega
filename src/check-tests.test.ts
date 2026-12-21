import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { describe } from 'node:test';

const sourceRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const launcher = join(sourceRoot, 'scripts', 'check-tests.mjs');
const cacheRoot = process.env.SVEGA_CACHE_DIR ?? join(homedir(), '.cache', 'svega');
const phase5File = 'dist/phase5-mutants.test.js';

const createFixture = async (files: Record<string, string>) => {
  await mkdir(cacheRoot, { recursive: true });
  const root = await mkdtemp(join(cacheRoot, 'suite-schedule-'));
  const markerFile = join(root, 'markers.txt');
  await writeFile(markerFile, '');
  await Promise.all(Object.entries(files).map(async ([relativePath, marker]) => {
    const file = join(root, relativePath);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, [
      "import { appendFileSync, unlinkSync, writeFileSync } from 'node:fs';",
      `if (!process.env.SCHEDULE_MARKERS) throw new Error('missing marker path');`,
      `appendFileSync(process.env.SCHEDULE_MARKERS, ${JSON.stringify(`${marker}\n`)});`,
      `process.stdout.write(${JSON.stringify(`SCHEDULE_OUTPUT_${marker}\n`)});`,
      `if (process.env.SCHEDULE_FAIL === ${JSON.stringify(marker)}) throw new Error('requested failure');`,
      `if (${JSON.stringify(marker)} === 'phase5' && process.env.SCHEDULE_MUTATION === 'remove') unlinkSync('dist/alpha.test.js');`,
      `if (${JSON.stringify(marker)} === 'phase5' && process.env.SCHEDULE_MUTATION === 'add') writeFileSync('dist/added.test.js', ${JSON.stringify("import { appendFileSync } from 'node:fs';\nappendFileSync(process.env.SCHEDULE_MARKERS, 'added\\n');\nprocess.stdout.write('SCHEDULE_OUTPUT_added\\n');\n")});`,
      `if (${JSON.stringify(marker)} === 'alpha' && process.env.SCHEDULE_MUTATION === 'after-group') writeFileSync('dist/added.test.js', ${JSON.stringify("import { appendFileSync } from 'node:fs';\nappendFileSync(process.env.SCHEDULE_MARKERS, 'added\\n');\nprocess.stdout.write('SCHEDULE_OUTPUT_added\\n');\n")});`,
    ].join('\n'));
  }));
  await copyFile(launcher, join(root, 'check-tests.mjs'));
  return { root, markerFile };
};

type RunOut = { error: Error | undefined; signal: NodeJS.Signals | null; status: number | null; stdout: string; stderr: string };
const runFixture = (root: string, markerFile: string, opts: { failMarker?: string; mutation?: string } = {}) => new Promise<RunOut>((res) => {
  const env: NodeJS.ProcessEnv = { ...process.env, SCHEDULE_MARKERS: markerFile };
  delete env.NODE_TEST_CONTEXT;
  if (opts.failMarker !== undefined) env.SCHEDULE_FAIL = opts.failMarker;
  if (opts.mutation !== undefined) env.SCHEDULE_MUTATION = opts.mutation;
  execFile(process.execPath, [join(root, 'check-tests.mjs')], { cwd: root, encoding: 'utf8', env }, (err, stdout, stderr) => {
    const code = err && 'code' in err && typeof err.code === 'number' ? err.code : (err ? 1 : 0);
    const sig = err && 'signal' in err && typeof err.signal === 'string' ? (err.signal as NodeJS.Signals) : null;
    res({ error: err && typeof (err as { code?: unknown }).code === 'string' ? err : undefined, signal: sig, status: sig ? null : code, stdout, stderr });
  });
});

const markers = async (path: string) => (await readFile(path, 'utf8')).trim().split('\n').filter(Boolean);

describe('check-tests', { concurrency: 2 }, () => {
test('runs the exact root and nested test inventory with Phase 5 alone first', async () => {
  const files = {
    [phase5File]: 'phase5', 'dist/alpha.test.js': 'alpha', 'dist/nested/phase5-mutants.test.js': 'nested-phase5',
    'dist/nested with spaces/test file.test.js': 'spaced', 'dist/[x].test.js': 'brackets', 'dist/x.test.js': 'decoy-x',
    'dist/phase5-*.test.js': 'asterisk', 'dist/phase5-literal.test.js': 'decoy-asterisk', 'dist/pre{one,two}.test.js': 'braces',
    'dist/pre{.test.js': 'open-brace-pair', 'dist/pre}.test.js': 'close-brace-pair',
    'dist/nested/pre{.test.js': 'nested-open-brace-pair', 'dist/nested/pre}.test.js': 'nested-close-brace-pair',
    'dist/nested/deeper/pre{.test.js': 'deep-open-brace-pair', 'dist/nested/deeper/pre}.test.js': 'deep-close-brace-pair',
    'dist/what?.test.js': 'question', 'dist/whatx.test.js': 'decoy-question', 'dist/+(one).test.js': 'extglob',
    'dist/!(one).test.js': 'extglob-negation', 'dist/one.test.js': 'decoy-extglob',
    'dist/left{.test.js': 'brace-open', 'dist/right}.test.js': 'brace-close',
    'dist/not-a-test.js': 'ignored-js', 'dist/target.d.ts': 'ignored-declaration',
  };
  const { root, markerFile } = await createFixture(files);
  try {
    const result = await runFixture(root, markerFile);
    assert.equal(result.error, undefined);
    assert.equal(result.signal, null);
    assert.equal(result.status, 0, result.stderr);
    const actual = await markers(markerFile);
    assert.equal(actual[0], 'phase5', `${result.stdout}\n${result.stderr}`);
    assert.deepEqual(actual.slice(1).sort(), [
      'alpha', 'asterisk', 'brace-close', 'brace-open', 'braces', 'brackets', 'decoy-asterisk', 'decoy-extglob',
      'decoy-question', 'decoy-x', 'extglob', 'extglob-negation', 'nested-phase5', 'question', 'spaced', 'open-brace-pair',
      'close-brace-pair', 'nested-open-brace-pair', 'nested-close-brace-pair', 'deep-open-brace-pair', 'deep-close-brace-pair',
    ].sort());
    assert.equal(actual.length, 22);
    for (const marker of actual) assert.match(result.stdout, new RegExp(`SCHEDULE_OUTPUT_${marker}`));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('runs the remaining group when Phase 5 fails and preserves both test outputs', async () => {
  const { root, markerFile } = await createFixture({ [phase5File]: 'phase5', 'dist/alpha.test.js': 'alpha' });
  try {
    const result = await runFixture(root, markerFile, { failMarker: 'phase5' });
    assert.equal(result.error, undefined);
    assert.equal(result.signal, null);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /requested failure/);
    assert.equal((await markers(markerFile)).length, 2);
    assert.match(result.stdout, /SCHEDULE_OUTPUT_phase5/);
    assert.match(result.stdout, /SCHEDULE_OUTPUT_alpha/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('fails when a remaining test file fails', async () => {
  const { root, markerFile } = await createFixture({ [phase5File]: 'phase5', 'dist/alpha.test.js': 'alpha' });
  try {
    const result = await runFixture(root, markerFile, { failMarker: 'alpha' });
    assert.equal(result.error, undefined);
    assert.equal(result.signal, null);
    assert.notEqual(result.status, 0);
    assert.deepEqual((await markers(markerFile)).slice(0, 1), ['phase5']);
    assert.equal((await markers(markerFile)).length, 2);
    assert.match(result.stdout, /SCHEDULE_OUTPUT_phase5/);
    assert.match(result.stdout, /SCHEDULE_OUTPUT_alpha/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('fails when a literal bracketed test fails beside its glob match', async () => {
  const { root, markerFile } = await createFixture({ [phase5File]: 'phase5', 'dist/alpha.test.js': 'alpha', 'dist/[x].test.js': 'literal-bracket', 'dist/x.test.js': 'bracket-match' });
  try {
    const result = await runFixture(root, markerFile, { failMarker: 'literal-bracket' });
    assert.notEqual(result.status, 0);
    assert.deepEqual((await markers(markerFile)).slice(0, 1), ['phase5']);
    assert.deepEqual((await markers(markerFile)).slice(1).sort(), ['alpha', 'bracket-match', 'literal-bracket']);
    assert.match(result.stdout, /SCHEDULE_OUTPUT_phase5/);
    assert.match(result.stdout, /SCHEDULE_OUTPUT_literal-bracket/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('fails closed before the remaining group when Phase 5 changes the inventory', async () => {
  await Promise.all((['remove', 'add'] as const).map(async (m) => {
    const { root, markerFile } = await createFixture({ [phase5File]: 'phase5', 'dist/alpha.test.js': 'alpha', 'dist/beta.test.js': 'beta' });
    try {
      const r = await runFixture(root, markerFile, { mutation: m });
      assert.notEqual(r.status, 0, m);
      assert.deepEqual(await markers(markerFile), ['phase5'], m);
      assert.match(r.stdout, /SCHEDULE_OUTPUT_phase5/, m);
      assert.doesNotMatch(r.stdout, /SCHEDULE_OUTPUT_(alpha|beta|added)/, m);
    } finally { await rm(root, { recursive: true, force: true }); }
  }));
});

test('fails after the ordinary group when its test inventory changes', async () => {
  const { root, markerFile } = await createFixture({ [phase5File]: 'phase5', 'dist/alpha.test.js': 'alpha', 'dist/beta.test.js': 'beta' });
  try {
    const result = await runFixture(root, markerFile, { mutation: 'after-group' });
    assert.notEqual(result.status, 0);
    assert.deepEqual((await markers(markerFile)).slice(0, 1), ['phase5']);
    for (const m of ['phase5', 'alpha', 'beta']) assert.match(result.stdout, new RegExp(`SCHEDULE_OUTPUT_${m}`));
    assert.deepEqual((await markers(markerFile)).sort(), ['alpha', 'beta', 'phase5']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('fails closed when Phase 5 is absent or no other test file remains', async () => {
  await Promise.all(([{ 'dist/alpha.test.js': 'alpha' }, { [phase5File]: 'phase5' }] as const).map(async (spec) => {
    const fx = await createFixture(spec);
    try {
      const result = await runFixture(fx.root, fx.markerFile);
      assert.notEqual(result.status, 0);
      assert.deepEqual(await markers(fx.markerFile), []);
    } finally {
      await rm(fx.root, { recursive: true, force: true });
    }
  }));
});
});
