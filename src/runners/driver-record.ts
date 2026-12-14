import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalValue, type PlannedFeature } from '../core/feature-plan.js';
import type { FeatureArtifactBytes, FeatureRecord } from '../core/feature-receipt.js';
import type { FeatureDriverEvidence } from './driver-evidence.js';

function sha256(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function isArtifactPath(path: string): boolean {
  return !/^[A-Za-z]:/.test(path)
    && path.split(/[/\\]/).every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

async function readSingleLinkFile(file: string, refusal: string): Promise<Buffer> {
  const handle = await open(file);
  try {
    const requireSingleLink = async (): Promise<void> => {
      if ((await handle.stat()).nlink !== 1) throw new Error(refusal);
    };
    await requireSingleLink();
    const bytes = await handle.readFile();
    await requireSingleLink();
    return bytes;
  } finally {
    await handle.close();
  }
}

async function readArtifacts({ featureId, workdir, artifacts }: FeatureDriverEvidence): Promise<readonly FeatureArtifactBytes[]> {
  if (!workdir) throw new Error(`Feature ${featureId} has no evidence directory.`);
  return Promise.all(artifacts.map(async ({ path, sha256: digest }) => {
    if (!isArtifactPath(path)) throw new Error(`Feature ${featureId} artifact path is not allowed: ${path}`);
    const file = join(await realpath(workdir), 'evidence', path);
    if ((await realpath(file)) !== file || !(await lstat(file)).isFile()) {
      throw new Error(`Feature ${featureId} artifact is not a regular file: ${path}`);
    }
    const bytes = await readSingleLinkFile(file, `Feature ${featureId} artifact has more than one link: ${path}`);
    if (sha256(bytes) !== digest) throw new Error(`Feature ${featureId} artifact changed after the run: ${path}`);
    return { path, bytes };
  }));
}

export async function featureRecord(evidence: FeatureDriverEvidence, { requirement }: PlannedFeature): Promise<FeatureRecord> {
  const { exercise } = evidence.steps;
  if (exercise === undefined || exercise.exitCode === null || exercise.timedOut || evidence.observed === undefined) {
    throw new Error(`Feature ${evidence.featureId} has no complete observation.`);
  }
  const { featureId, driverId, scenario, expected, command } = requirement;
  if (evidence.featureId !== featureId || evidence.driverId !== driverId || evidence.scenario !== scenario
    || exercise.command !== command) {
    throw new Error(`Feature ${evidence.featureId} evidence does not match its requirement.`);
  }
  return {
    featureId, driverId, expected, ...(scenario === undefined ? {} : { scenario }),
    observed: canonicalValue(evidence.observed),
    command,
    exitCode: exercise.exitCode,
    stdoutSha256: exercise.stdoutSha256,
    stderrSha256: exercise.stderrSha256,
    artifacts: await readArtifacts(evidence),
  };
}
