import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const proj = fileURLToPath(new URL('..', import.meta.url));

async function runCase(t: TestContext, setup?: (d: string) => Promise<void>) {
  const d = await mkdtemp(join(tmpdir(), 'svega-self-gate-'));
  t.after(() => rm(d, { recursive: true, force: true }));
  await Promise.all(['scripts', 'src', 'node_modules'].map((n) => mkdir(join(d, n))));
  await Promise.all(['scripts/self-gate.mjs', '.dependency-cruiser.cjs', 'tsconfig.json'].map((f) => copyFile(join(proj, f), join(d, f))));
  await Promise.all(['dependency-cruiser', 'typescript'].map(async (n) => symlink(await realpath(join(proj, 'node_modules', n)), join(d, 'node_modules', n), 'junction')));
  await writeFile(join(d, 'src', 'types.ts'), 'export type Example = string;\n');
  if (setup) await setup(d);
  return new Promise<{ ok: boolean; out: string; err: string }>((res) => {
    execFile(process.execPath, [join(d, 'scripts', 'self-gate.mjs')], { cwd: d, encoding: 'utf8' }, (e, out, err) => res({ ok: !e, out, err }));
  });
}

test('self-gate runs dependency-cruiser without a shell shim', async (t) => {
  const [a, b, c, d] = await Promise.all([
    runCase(t),
    runCase(t, async (dir) => {
      await mkdir(join(dir, 'src', 'core'), { recursive: true });
      await writeFile(join(dir, 'src', 'core', 'git.ts'), 'export const g = 1;\n');
      await writeFile(join(dir, 'src', 'core', 'pack-bootstrap.ts'), "import { execFile } from 'node:child_process';\nimport { g } from './git.js';\nexport const x = [execFile, g];\n");
    }),
    runCase(t, async (dir) => {
      await writeFile(join(dir, 'scripts', 'run-tests.mjs'), '// marker\n');
    }),
    runCase(t, async (dir) => {
      await writeFile(join(dir, 'scripts', 'run-tests.mjs'), '// marker\n');
      await writeFile(join(dir, 'src', 'legacy.test.ts'), 'export const legacy = 1;\n');
      await writeFile(join(dir, 'scripts', 'test-budget-baseline.json'), JSON.stringify({
        schemaVersion: 1,
        newUnitDefaults: { maxCases: 64, maxSourceBytes: 131072, allowedEffects: ['spawn'] },
        ratchetCeilings: { maxLegacyUnits: 1, maxTotalLegacyCases: 5, maxTotalLegacySourceBytes: 100 },
        legacyUnits: { 'src/legacy.test.ts': { maxCases: 5, maxSourceBytes: 100, allowedEffects: ['spawn'] } },
      }));
    }),
  ]);
  assert.equal(a.ok, true, a.err);
  assert.match(a.out, /self-gate pass/);
  assert.equal(b.ok, false);
  assert.match(b.err, /bootstrap-scanner-no-exec/);
  assert.match(b.err, /child_process/);
  assert.match(b.err, /src\/core\/git\.ts/);
  assert.equal(c.ok, false);
  assert.match(c.err, /self\/test-budget-baseline/);
  assert.equal(d.ok, false);
  assert.match(d.err, /newUnitDefaults\.allowedEffects must be empty/);
});
