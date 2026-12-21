import { createHash } from 'node:crypto';

import { realpath } from 'node:fs/promises';

import { join } from 'node:path';

import { pathToFileURL } from 'node:url';

import type { TestExecutionEvidence } from '../types.js';

import { classifyTestExecution } from './test-evidence.js';

import { nodeReproSpecTargets } from './repro-spec-targets.js';

export const SAMPLE_ROOT = await realpath(process.cwd());

export const SAMPLE_FRAME = pathToFileURL(join(SAMPLE_ROOT, 'sample.cjs')).href;

export const SAMPLE_DIGEST = createHash('sha256').update(SAMPLE_ROOT, 'utf8').digest('hex');

export const SAMPLE_FAILURE = String.raw`✖ answer is 42 (0.570708ms)
﹣ not executed (0.082958ms) # SKIP
✔ first #a \ name (0.049417ms)
ℹ tests 3
ℹ suites 0
ℹ pass 1
ℹ fail 1
ℹ cancelled 0
ℹ skipped 1
ℹ todo 0
ℹ duration_ms 32.603375

✖ failing tests:

test at sample.cjs:2:1
✖ answer is 42 (0.570708ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

  41 !== 42

      at TestContext.<anonymous> (${SAMPLE_FRAME}:2:32)
      at Test.runInAsyncScope (node:async_hooks:214:14)
      at Test.run (node:internal/test_runner/test:1047:25)
      at Test.start (node:internal/test_runner/test:944:17)
      at startSubtestAfterBootstrap (node:internal/test_runner/harness:296:17) {
    generatedMessage: true,
    code: 'ERR_ASSERTION',
    actual: 41,
    expected: 42,
    operator: 'strictEqual'
  }
`;

export const SAMPLE_PASS = String.raw`✔ answer is 42 (0.387041ms)
✔ unrelated (0.091166ms)
ℹ tests 2
ℹ suites 0
ℹ pass 2
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 48.388292
`;

export const SAMPLE_FAILURE_24 = String.raw`✖ answer is 42 (1.2225ms)
﹣ not executed (0.087834ms) # SKIP
✔ first #a \ name (0.089958ms)
ℹ tests 3
ℹ suites 0
ℹ pass 1
ℹ fail 1
ℹ cancelled 0
ℹ skipped 1
ℹ todo 0
ℹ duration_ms 62.290708

✖ failing tests:

test at sample.cjs:2:1
✖ answer is 42 (1.2225ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

  41 !== 42

      at TestContext.<anonymous> (${SAMPLE_FRAME}:2:32)
      at Test.runInAsyncScope (node:async_hooks:214:14)
      at Test.run (node:internal/test_runner/test:1432:25)
      at Test.start (node:internal/test_runner/test:1292:17)
      at startSubtestAfterBootstrap (node:internal/test_runner/harness:358:17) {
    generatedMessage: true,
    code: 'ERR_ASSERTION',
    actual: 41,
    expected: 42,
    operator: 'strictEqual',
    diff: 'simple'
  }
`;

export function evidence(output: string, exitCode: number): TestExecutionEvidence {
  const workspace = { cwd: process.cwd(), root: process.cwd() };
  return classifyTestExecution({ exitCode, stdout: output, stderr: '', workspace });
}

export function targets(
  output: string,
  execution: TestExecutionEvidence,
  namesFile: Parameters<typeof nodeReproSpecTargets>[2],
  workspaceDigest: string | undefined,
): readonly string[] | undefined {
  return nodeReproSpecTargets(output, execution, namesFile, workspaceDigest);
}
