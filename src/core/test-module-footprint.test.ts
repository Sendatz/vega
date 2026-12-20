import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { computeTestModuleFootprints, MODULE_FOOTPRINT_BOUNDARY } from './test-module-footprint.js';

const posixOnly = { skip: process.platform === 'win32' };

async function createFootprintFixture(
  t: TestContext,
  files: Readonly<Record<string, string>>,
): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'svega-footprint-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    await mkdir(join(abs, '..'), { recursive: true });
    await writeFile(abs, content);
  }
  return dir;
}

test('computeTestModuleFootprints deduplicates diamonds and cycles, normalizes CRLF, and erases type-only imports', async (t) => {
  assert.equal(MODULE_FOOTPRINT_BOUNDARY, 'literal-import-closure-v1');
  const sharedLf = 'export const sharedValue = 42;\nexport const label = "deterministic";\n';
  const hugeTypeOnly = `export interface HugeShape {\n${Array.from({ length: 200 }, (_, i) => `  readonly f${i}: string;`).join('\n')}\n}\n`;
  const aSource = 'import { sharedValue } from "./shared.js";\nimport { bVal } from "./b.js";\nexport const aVal = () => sharedValue + bVal();\n';
  const bSource = 'import { sharedValue } from "./shared.js";\nimport { aVal } from "./a.js";\nexport const bVal = () => sharedValue + (typeof aVal === "function" ? 1 : 0);\n';
  const rootSource = [
    'import type { HugeShape } from "./huge-types.js";',
    'import { type HugeShape as AliasedHuge } from "./huge-types.js";',
    'import { aVal } from "./a.js";',
    'import { bVal } from "./b.js";',
    'export type { HugeShape } from "./huge-types.js";',
    'export const total = aVal() + bVal();',
    'export type Pair = [HugeShape, AliasedHuge];',
    '',
  ].join('\n');

  const dirLf = await createFootprintFixture(t, {
    'src/shared.ts': sharedLf,
    'src/huge-types.ts': hugeTypeOnly,
    'src/a.ts': aSource,
    'src/b.ts': bSource,
    'src/diamond.test.ts': rootSource,
  });

  const dirCrlf = await createFootprintFixture(t, {
    'src/shared.ts': sharedLf.replaceAll('\n', '\r\n'),
    'src/huge-types.ts': hugeTypeOnly.replaceAll('\n', '\r\n'),
    'src/a.ts': aSource.replaceAll('\n', '\r\n'),
    'src/b.ts': bSource.replaceAll('\n', '\r\n'),
    'src/diamond.test.ts': rootSource.replaceAll('\n', '\r\n'),
  });

  const lfMap = computeTestModuleFootprints({
    worktreeRoot: dirLf,
    units: [{ unitPath: 'src/diamond.test.ts' }],
  });
  const crlfMap = computeTestModuleFootprints({
    worktreeRoot: dirCrlf,
    units: [{ unitPath: 'src/diamond.test.ts' }],
  });

  const lfInfo = lfMap.get('src/diamond.test.ts');
  const crlfInfo = crlfMap.get('src/diamond.test.ts');
  assert.ok(lfInfo !== undefined);
  assert.ok(crlfInfo !== undefined);
  assert.equal(lfInfo.moduleCount, 4);
  assert.deepEqual(lfInfo.unresolvedSpecifiers, []);
  assert.equal(lfInfo.moduleBytes, crlfInfo.moduleBytes);
  const expectedBytes = Buffer.byteLength(sharedLf, 'utf8')
    + Buffer.byteLength(aSource, 'utf8')
    + Buffer.byteLength(bSource, 'utf8')
    + Buffer.byteLength(rootSource, 'utf8');
  assert.equal(lfInfo.moduleBytes, expectedBytes);
});

test('computeTestModuleFootprints resolves NodeNext extensions and flags missing, query-aliased, data-URL, or root-escaping imports', posixOnly, async (t) => {
  const outsideDir = await realpath(await mkdtemp(join(tmpdir(), 'svega-outside-')));
  t.after(() => rm(outsideDir, { recursive: true, force: true }));
  await writeFile(join(outsideDir, 'secret.ts'), 'export const s = 1;\n');

  const dir = await createFootprintFixture(t, {
    'src/helper.mts': 'import fs from "node:fs";\nexport const hasFs = Boolean(fs);\n',
    'src/clean.test.ts': 'import { hasFs } from "./helper.mjs";\nexport const ok = hasFs;\n',
    'src/suspicious.test.ts': [
      'import "./missing.js";',
      'import "./helper.mjs?bust=1";',
      'import "data:text/javascript,export default 1";',
      'import "./escaped.js";',
      '',
    ].join('\n'),
  });
  await symlink(join(outsideDir, 'secret.ts'), join(dir, 'src', 'escaped.ts'));

  const footprints = computeTestModuleFootprints({
    worktreeRoot: dir,
    units: [
      { unitPath: 'src/clean.test.ts' },
      { unitPath: 'src/suspicious.test.ts' },
    ],
  });

  const clean = footprints.get('src/clean.test.ts');
  assert.ok(clean !== undefined);
  assert.equal(clean.moduleCount, 2);
  assert.deepEqual(clean.unresolvedSpecifiers, []);

  const suspicious = footprints.get('src/suspicious.test.ts');
  assert.ok(suspicious !== undefined);
  assert.deepEqual(suspicious.unresolvedSpecifiers, [
    './helper.mjs?bust=1',
    './missing.js',
    'data:text/javascript,export default 1',
    'escaped-root:./escaped.js',
  ]);
});
