import type { FeatureMapEntry, TrustStatus, VerifyDriverSpec } from '../types.js';
import type { ReadinessClock } from './feature-ready.js';

export interface FeatureDriverAuthorization {
  readonly trust: TrustStatus;
  readonly approvedDriverIds: readonly string[];
}

export interface FeatureDriverArtifact {
  readonly path: string;
  readonly sha256: string;
}

export interface FeatureDriverOptions {
  readonly repoRoot: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly cacheRoot: string;
  readonly featureMap: readonly FeatureMapEntry[];
  readonly drivers: readonly VerifyDriverSpec[];
  readonly authorization: FeatureDriverAuthorization;
  readonly expected?: Readonly<Record<string, string>>;
  readonly readinessClock?: ReadinessClock;
}
