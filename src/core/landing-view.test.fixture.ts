export type LandingView = 'before' | 'rollup' | 'after' | 'auto';

const landingFields = {
  before: 'state,mergedAt,baseRefName,headRefOid,baseRefOid',
  rollup: 'state,mergedAt,baseRefName,headRefOid,baseRefOid,statusCheckRollup',
  after: 'state,mergedAt,baseRefName,headRefOid,mergeCommit',
  auto: 'state,mergedAt,baseRefName,headRefOid,mergeCommit,autoMergeRequest',
} as const satisfies Readonly<Record<LandingView, string>>;

export function isLandingRepoView(args: readonly string[]): boolean {
  return args.length === 4
    && args[0] === 'repo'
    && args[1] === 'view'
    && args[2] === '--json'
    && args[3] === 'defaultBranchRef,nameWithOwner,url';
}

export function isLandingPrView(args: readonly string[], pr: number, allowed: readonly LandingView[]): boolean {
  return Number.isSafeInteger(pr)
    && pr > 0
    && args.length === 5
    && args[0] === 'pr'
    && args[1] === 'view'
    && args[2] === String(pr)
    && args[3] === '--json'
    && allowed.some((view) => landingFields[view] === args[4]);
}
