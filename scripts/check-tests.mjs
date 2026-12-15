import { glob } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { stat } from 'node:fs/promises';

const phase5File = 'dist/phase5-mutants.test.js';

const fail = (message) => {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
};

const runGroup = (files) => spawnSync(process.execPath, ['--test', ...files], {
  cwd: process.cwd(),
  shell: false,
  stdio: 'inherit',
});

if (process.argv.length !== 2) {
  fail('scripts/check-tests.mjs does not accept arguments');
} else {
  try {
    const discovered = [...await Array.fromAsync(glob('dist/**/*.test.js'))].sort();
    const inventory = [];
    for (const file of discovered) {
      if (!(await stat(file)).isFile()) {
        throw new Error(`test inventory entry is not a file: ${file}`);
      }
      inventory.push(file);
    }

    if (new Set(inventory).size !== inventory.length) {
      throw new Error('test inventory contains duplicate paths');
    }
    if (!inventory.includes(phase5File)) {
      throw new Error(`required test file is missing: ${phase5File}`);
    }

    const remaining = inventory.filter((file) => file !== phase5File);
    if (remaining.length === 0) {
      throw new Error('test inventory has no files after the Phase 5 suite');
    }

    const results = [runGroup([phase5File]), runGroup(remaining)];
    const signaled = results.find((result) => result.signal !== null)?.signal;
    if (signaled !== undefined) {
      process.kill(process.pid, signaled);
    }

    const failed = results.find((result) => result.error !== undefined || result.status !== 0);
    if (failed !== undefined) {
      if (failed.error !== undefined) {
        fail(`could not start test runner: ${failed.error.message}`);
      } else if (failed.status !== null) {
        process.exitCode = failed.status;
      } else {
        fail('test runner exited without a status');
      }
    }
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}
