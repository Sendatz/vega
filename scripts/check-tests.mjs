import { glob, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { sep } from 'node:path';

const phase5File = 'dist/phase5-mutants.test.js';

const fail = (message) => {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
};

const globPatterns = {
  '[': '[[]',
  ']': '[]]',
  '*': '[*]',
  '?': '[?]',
  '{': '[{}]',
  '}': '[{}]',
  '(': '[(]',
  ')': '[)]',
};

const runGroup = (files) => spawnSync(process.execPath, ['--test', ...files], {
  cwd: process.cwd(),
  shell: false,
  stdio: 'inherit',
});

const discoverInventory = async () => {
  const discovered = [...await Array.fromAsync(glob('dist/**/*.test.js'))].sort();
  const inventory = [];
  for (const file of discovered) {
    if (!(await stat(file)).isFile()) {
      throw new Error(`test inventory entry is not a file: ${file}`);
    }
    inventory.push(file.split(sep).join('/'));
  }
  if (new Set(inventory).size !== inventory.length) {
    throw new Error('test inventory contains duplicate paths');
  }
  return inventory;
};

const nodeTestPattern = (file) => [...file].map((character) => {
  if (character === '\\') {
    throw new Error(`test file path cannot be represented as a Node test pattern: ${file}`);
  }
  return globPatterns[character] ?? character;
}).join('');

const matchesForPattern = async (pattern) => [...await Array.fromAsync(glob(pattern))]
  .map((match) => match.split(sep).join('/'))
  .sort();

const patternsForInventory = async (files) => {
  const patterns = [...new Set(files.map(nodeTestPattern))];
  const matches = (await Promise.all(patterns.map(matchesForPattern))).flat().sort();
  if (!sameInventory(matches, [...files].sort())) {
    throw new Error('test file patterns do not match the requested inventory exactly');
  }
  return patterns;
};

const sameInventory = (left, right) => left.length === right.length
  && left.every((file, index) => file === right[index]);

const propagateResult = (result) => {
  if (result.error !== undefined) {
    fail(`could not start test runner: ${result.error.message}`);
  } else if (result.status !== null && result.status !== 0) {
    process.exitCode = result.status;
  } else if (result.signal === null && result.status === null) {
    fail('test runner exited without a status');
  }
};

if (process.argv.length !== 2) {
  fail('scripts/check-tests.mjs does not accept arguments');
} else {
  try {
    const inventory = await discoverInventory();
    if (!inventory.includes(phase5File)) {
      throw new Error(`required test file is missing: ${phase5File}`);
    }

    const remaining = inventory.filter((file) => file !== phase5File);
    if (remaining.length === 0) {
      throw new Error('test inventory has no files after the Phase 5 suite');
    }

    const phase5Patterns = await patternsForInventory([phase5File]);
    const remainingPatterns = await patternsForInventory(remaining);
    const phase5Result = runGroup(phase5Patterns);
    const afterPhase5 = await discoverInventory();
    if (!sameInventory(inventory, afterPhase5)) {
      throw new Error('test inventory changed during the Phase 5 suite');
    }

    const remainingResult = runGroup(remainingPatterns);
    const results = [phase5Result, remainingResult];
    const signaled = results.find((result) => result.signal !== null)?.signal;
    if (signaled !== undefined) {
      process.kill(process.pid, signaled);
    }

    for (const result of results) propagateResult(result);

    const afterRemaining = await discoverInventory();
    if (!sameInventory(inventory, afterRemaining)) {
      fail('test inventory changed during the ordinary suite');
    }
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}
