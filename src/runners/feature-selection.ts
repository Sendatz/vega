import { featureOracle, type FeatureOracle } from '../core/feature-oracle.js';
import type { FeatureMapEntry, VerifyDriverSpec } from '../types.js';
import type { FeatureDriverOptions } from './feature-driver-types.js';
import { daemonRequest } from './foreground-start.js';

type FeatureSelection =
  | { readonly ok: false; readonly reason: string }
  | { readonly ok: true; readonly driver: VerifyDriverSpec; readonly oracle: FeatureOracle };

function ownValue(record: Readonly<Record<string, string>> | undefined, key: string): string | undefined {
  return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
}

function refused(reason: string): FeatureSelection {
  return { ok: false, reason };
}

export function selectFeatureDriver(
  entry: FeatureMapEntry,
  options: Pick<FeatureDriverOptions, 'drivers' | 'authorization' | 'expected'>,
  operation: 'baseline' | 'change',
  headMatches: boolean,
): FeatureSelection {
  if (!headMatches) return refused('Target worktree HEAD is not the evaluated head commit.');
  const [driver, ...others] = options.drivers.filter((candidate) => candidate.id === entry.driverId);
  if (driver === undefined) return refused(`No driver is defined for ${entry.driverId}.`);
  if (others.length > 0) return refused(`Driver ${entry.driverId} is defined more than once.`);
  if (options.authorization.trust !== 'trusted' || !options.authorization.approvedDriverIds.includes(driver.id)) {
    return refused(`Driver ${driver.id} is not authorized by trust policy.`);
  }
  const daemon = daemonRequest(driver.start ?? '');
  if (daemon !== undefined) {
    return refused(`Driver ${driver.id} start command requests background daemonization (${daemon}), which is unsupported. Remove it and run the service in the foreground so the runner can stop it.`);
  }
  const expectedRaw = ownValue(options.expected, entry.id) ?? ownValue(driver.envTemplate, 'SVEGA_EXPECTED_JSON');
  if (expectedRaw === undefined) return refused('No independent expected value is fixed in trusted policy.');
  const oracle = featureOracle(operation, expectedRaw, entry.scenario, ownValue(driver.envTemplate, 'SVEGA_BEFORE_JSON'));
  return typeof oracle === 'string' ? refused(oracle) : { ok: true, driver, oracle };
}
