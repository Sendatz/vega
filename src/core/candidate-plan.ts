import { selectMappedFeatures } from './feature-map.js';
import { planFeature, type FeaturePlanOptions, type PlannedFeature } from './feature-plan.js';

export interface CandidatePlanOptions extends FeaturePlanOptions {
  readonly ownerId: string;
  readonly verifierId: string;
  readonly signingKey?: string;
  readonly policyDigest: string;
}

export interface CandidatePlan {
  readonly features: readonly PlannedFeature[];
  readonly requiredFeatures: readonly string[];
  readonly uncoveredPaths: readonly string[];
  readonly reasons: readonly string[];
}

type Entry = CandidatePlanOptions['featureMap'][number];

function isText(value: string | undefined): boolean {
  return value !== undefined && value.trim() !== '';
}

function inputReasons(options: CandidatePlanOptions): readonly string[] {
  const { ownerId, verifierId, signingKey, policyDigest } = options;
  const reasons: string[] = [];
  if (!isText(signingKey)) reasons.push('A signing key is required.');
  if (!isText(ownerId) || !isText(verifierId) || ownerId.trim().toLowerCase() === verifierId.trim().toLowerCase()) {
    reasons.push('Owner and verifier must be two named identities.');
  }
  if (!/^[0-9a-f]{64}$/.test(policyDigest)) reasons.push('A SHA-256 policy digest is required.');
  return reasons;
}

export function planCandidateFeatures(
  checkout: readonly string[], reviewed: readonly string[], options: CandidatePlanOptions,
): CandidatePlan {
  const paths = [...new Set([...checkout, ...reviewed])].sort();
  const required = options.featureMap.filter((entry) => entry.required === true);
  const touches = (entry: Entry, changed: readonly string[]): boolean => selectMappedFeatures(changed, [entry]).length > 0;
  const selected = required.filter((entry) => touches(entry, paths));
  const uncoveredPaths = paths.filter((path) => !required.some((entry) => touches(entry, [path])));
  const requiredFeatures = selected.map((entry) => entry.id);
  const reasons = [...inputReasons(options)];
  if (options.featureMap.length === 0) reasons.push('No feature map is defined.');
  if (paths.length === 0) reasons.push('The candidate changes no paths.');
  if (uncoveredPaths.length > 0) reasons.push(`No required feature covers: ${uncoveredPaths.join(', ')}`);
  if (!selected.every((entry) => touches(entry, checkout) && touches(entry, reviewed))) {
    reasons.push('Required features differ between the reviewed change and the candidate checkout.');
  }
  if (new Set(requiredFeatures).size !== requiredFeatures.length) reasons.push('A required feature id is listed more than once.');
  const features: PlannedFeature[] = [];
  for (const entry of selected) {
    const planned = planFeature(entry, options);
    if (typeof planned === 'string') reasons.push(planned);
    else features.push(planned);
  }
  return { features, requiredFeatures, uncoveredPaths, reasons };
}
