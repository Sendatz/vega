import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { acquireTemporaryDirectory, errorText } from './temporary-directory.mjs';

const INTERRUPTS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

function contains(parent, child) {
  const path = relative(parent, child);
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function nearestRealPath(path) {
  try {
    return realpathSync.native(path);
  } catch (error) {
    const parent = dirname(path);
    const absent = error.code === 'ENOENT' && lstatSync(path, { throwIfNoEntry: false }) === undefined;
    if (!absent || parent === path) throw error;
    return nearestRealPath(parent);
  }
}

export function refuseProjectCache(cacheRoot, projectRoot) {
  if (contains(realpathSync.native(projectRoot), nearestRealPath(resolve(cacheRoot)))) {
    throw new Error(`test run cache must be outside the project: ${cacheRoot}`);
  }
}

export function workerTempEnv(cacheDir) {
  return { TMPDIR: cacheDir, TMP: cacheDir, TEMP: cacheDir };
}

function createCache(cacheRoot, projectRoot) {
  const parent = realpathSync.native(cacheRoot);
  refuseProjectCache(parent, projectRoot);
  return acquireTemporaryDirectory(join(parent, 'run-'), 'test run cache');
}

export async function runWithCache({ cacheRoot, projectRoot, items, limit, start, signals = process }) {
  const active = new Set();
  const failures = [];
  const results = new Array(items.length).fill(undefined);
  let interrupted;
  let cursor = 0;
  const cache = createCache(cacheRoot, projectRoot);

  const interrupt = (signal) => {
    interrupted ??= signal;
    for (const worker of active) worker.kill(signal);
  };
  const drain = async () => {
    while (cursor < items.length && interrupted === undefined && failures.length === 0) {
      const index = cursor++;
      let worker;
      const track = (started) => {
        worker = started;
        active.add(started);
      };
      try {
        results[index] = await start(items[index], cache.path, track);
      } catch (error) {
        failures.push(error);
      } finally {
        active.delete(worker);
      }
    }
  };

  try {
    for (const signal of INTERRUPTS) signals.on(signal, interrupt);
  } catch (error) {
    failures.push(new Error(`could not listen for interrupts: ${errorText(error)}`, { cause: error }));
  }
  try {
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, drain));
  } finally {
    try {
      cache.remove();
    } catch (error) {
      failures.push(error);
    }
    for (const signal of INTERRUPTS) {
      try {
        signals.off(signal, interrupt);
      } catch (error) {
        failures.push(new Error(`could not stop listening for ${signal}: ${errorText(error)}`, { cause: error }));
      }
    }
  }
  return { results, interrupted, failures };
}
