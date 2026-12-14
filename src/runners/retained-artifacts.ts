import type { FeatureDriverArtifact } from './feature-driver-types.js';

interface ArtifactSnapshot {
  readonly artifacts: readonly FeatureDriverArtifact[];
  readonly absent: readonly string[];
}

export function artifactFailures(exercised: ArtifactSnapshot, final: ArtifactSnapshot): readonly string[] {
  const kept = new Map(final.artifacts.map(({ path, sha256 }) => [path, sha256]));
  const stillAbsent = new Set(final.absent);
  const failures = final.absent.map((glob) => `Required artifact is absent: ${glob}`);
  for (const glob of exercised.absent) {
    if (!stillAbsent.has(glob)) failures.push(`Required artifact was absent after the exercise: ${glob}`);
  }
  for (const { path, sha256 } of exercised.artifacts) {
    const digest = kept.get(path);
    if (digest === undefined) failures.push(`Required artifact was removed after the exercise: ${path}`);
    else if (digest !== sha256) failures.push(`Required artifact changed after the exercise: ${path}`);
  }
  return failures;
}
