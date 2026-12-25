import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const INTERRUPTS = ['SIGINT', 'SIGTERM'];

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
  const path = mkdtempSync(join(parent, 'run-'));
  const owned = lstatSync(path, { bigint: true });
  const inspect = () => lstatSync(path, { bigint: true, throwIfNoEntry: false });
  const remove = () => {
    const current = inspect();
    if (!current?.isDirectory() || current.dev !== owned.dev || current.ino !== owned.ino) {
      throw new Error('the directory was replaced or removed during the run');
    }
    rmSync(path, { recursive: true });
    if (inspect() !== undefined) throw new Error('the directory still exists after removal');
  };
  return { path, remove };
}

export async function runWithCache({ cacheRoot, projectRoot, items, limit, start, signals = process }) {
  const cache = createCache(cacheRoot, projectRoot);
  const active = new Set();
  const failures = [];
  const results = new Array(items.length).fill(undefined);
  let interrupted;
  let cursor = 0;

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

  for (const signal of INTERRUPTS) signals.on(signal, interrupt);
  try {
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, drain));
  } finally {
    try {
      cache.remove();
    } catch (error) {
      failures.push(new Error(`could not remove test run cache ${cache.path}: ${error.message}`, { cause: error }));
    }
    for (const signal of INTERRUPTS) signals.off(signal, interrupt);
  }
  return { results, interrupted, failures };
}
