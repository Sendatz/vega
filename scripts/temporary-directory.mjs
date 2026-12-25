import { lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { inspect } from 'node:util';

export function errorText(error) {
  try {
    return String(error instanceof Error ? error.message : error);
  } catch {
    try {
      return inspect(error, { customInspect: false });
    } catch {
      return 'unprintable error';
    }
  }
}

export function acquireTemporaryDirectory(prefix, label) {
  const path = mkdtempSync(prefix);
  let created;
  try {
    created = lstatSync(path, { bigint: true });
    if (!created.isDirectory()) throw new Error('the new entry is not a real directory');
  } catch (error) {
    throw new Error(`${label} acquisition failed for ${path}; nothing was removed: ${errorText(error)}`, { cause: error });
  }
  return {
    path,
    remove() {
      try {
        const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        if (!current) throw new Error('the created directory is no longer at this path');
        if (!current.isDirectory() || current.dev !== created.dev || current.ino !== created.ino) {
          throw new Error('another entry replaced the created directory and was left intact');
        }
        rmSync(path, { recursive: true });
        if (lstatSync(path, { throwIfNoEntry: false })) throw new Error('an entry remains after removal');
      } catch (error) {
        throw new Error(`${label} cleanup failed for ${path}: ${errorText(error)}`, { cause: error });
      }
    },
  };
}
