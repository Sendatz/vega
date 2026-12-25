import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

type GateResult = { ok: boolean; out: string; err: string };

const legalGraph = {
  'cli.ts': "import './runners/run.js';\n",
  'cli.test.ts': "import './cli.js';\n",
  'runners/run.ts': "import '../core/used.js';\n",
  'runners/run.test.ts': "import '../adapters/hook.js';\n",
  'adapters/hook.ts': 'export {};\n',
  'core/used.ts': "import '../types.js';\n",
  'core/doctor.ts': "import '../runners/run.js';\nimport '../adapters/hook.js';\n",
};

const violationGraph = {
  'types.ts': "import './leaf-target.js';\n",
  'leaf-target.ts': 'export {};\n',
  'cli.ts': 'export {};\n',
  'stray.ts': "import './cli.js';\n",
  'stray.test.ts': "import './cli.js';\n",
  'cycle-a.ts': "import './cycle-b.js';\n",
  'cycle-b.ts': "import './cycle-a.js';\n",
  'loop-a.test.ts': "import './loop-b.test.js';\n",
  'loop-b.test.ts': "import './loop-a.test.js';\n",
  'core/git.ts': 'export const g = 1;\n',
  'core/pack-bootstrap.ts': "import { execFile } from 'node:child_process';\nimport { g } from './git.js';\nexport const x = [execFile, g];\n",
  'core/upper.ts': "import '../runners/run.js';\n",
  'runners/run.ts': 'export {};\n',
  'runners/reach.ts': "import '../adapters/hook.js';\n",
  'adapters/hook.ts': 'export {};\n',
  'adapters/reach.ts': "import '../runners/run.js';\n",
};

const violatingEdges = [
  'types-is-leaf src/types.ts -> src/leaf-target.ts',
  'core-no-upper-layers src/core/upper.ts -> src/runners/run.ts',
  'bootstrap-scanner-no-exec src/core/pack-bootstrap.ts -> child_process',
  'bootstrap-scanner-no-exec src/core/pack-bootstrap.ts -> src/core/git.ts',
  'runners-no-adapters-or-cli src/runners/reach.ts -> src/adapters/hook.ts',
  'adapters-no-runners-or-cli src/adapters/reach.ts -> src/runners/run.ts',
  'no-cli-imports src/stray.ts -> src/cli.ts',
  'no-cli-imports src/stray.test.ts -> src/cli.ts',
  'no-circular src/cycle-a.ts -> src/cycle-b.ts',
  'no-circular src/loop-a.test.ts -> src/loop-b.test.ts',
];

async function writeGraph(dir: string, graph: Record<string, string>) {
  await Promise.all(Object.entries(graph).map(async ([rel, text]) => {
    const file = join(dir, 'src', rel);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  }));
}

function namedEdges(err: string) {
  const finding = /\[depcruise\/([\w-]+)\] (\S+) -> (\S+) violates layer rule \1\./g;
  return Array.from(err.matchAll(finding), ([, rule, from = '', to = '']) => {
    const ends = rule === 'no-circular' ? [from, to].sort() : [from, to];
    return `${rule} ${ends.join(' -> ')}`;
  });
}

export const writeLegalGraph = (dir: string) => writeGraph(dir, legalGraph);

export const writeViolationGraph = (dir: string) => writeGraph(dir, violationGraph);

export function assertLegalGraph(result: GateResult) {
  assert.equal(result.ok, true, result.err);
  assert.match(result.out, /self-gate pass \(6 files/);
}

export function assertViolationGraph(result: GateResult) {
  assert.equal(result.ok, false);
  assert.deepEqual(namedEdges(result.err).sort(), [...violatingEdges].sort(), result.err);
  assert.match(result.err, /self-gate fail \(10 findings/);
}
