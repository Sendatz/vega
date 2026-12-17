import { dirname, join } from 'node:path';
import { economicsSamplesPath } from './economics-store.js';

export function executionCostsPath(cacheRoot: string, repoId: string): string {
  if (typeof repoId !== 'string') throw new Error(`Invalid repository ID: expected a string, got ${typeof repoId}`);
  const samplesPath = economicsSamplesPath(cacheRoot, repoId);
  if (samplesPath === economicsSamplesPath(cacheRoot)) throw new Error(`Invalid repository ID: ${repoId} is reserved for global samples`);
  return join(dirname(samplesPath), `${repoId}.executions.json`);
}
