export interface RequiredCiFixtureInput {
  readonly repo: string;
  readonly branch: string;
  readonly trunk: string;
  readonly head: string;
  readonly conclusion?: string;
  readonly appId?: number;
}

export function requiredCiFixture(args: readonly string[], input: RequiredCiFixtureInput): unknown {
  const [owner, repository, extra] = input.repo.split('/');
  if (owner === undefined || repository === undefined || extra !== undefined || owner.length === 0 || repository.length === 0) return undefined;

  let commandArgs = args;
  if (commandArgs.length >= 2 && commandArgs[commandArgs.length - 2] === '--hostname' &&
      commandArgs[commandArgs.length - 1] !== undefined && commandArgs[commandArgs.length - 1] !== '') {
    commandArgs = commandArgs.slice(0, -2);
  }
  if (commandArgs.some(argument => argument === '--hostname' || argument.startsWith('--hostname='))) return undefined;

  const branchRoute = `repos/${owner}/${repository}/branches/${encodeURIComponent(input.branch)}`;
  const rulesRoute = `repos/${owner}/${repository}/rules/branches/${encodeURIComponent(input.branch)}?per_page=100`;
  if (commandArgs.length === 2 && commandArgs[0] === 'api' && commandArgs[1] === branchRoute) {
    return {
      name: input.branch,
      commit: { sha: input.head },
      protection: { required_status_checks: { contexts: ['unit'], checks: [{ context: 'unit', app_id: 15368 }] } },
    };
  }
  if (commandArgs.length === 4 && commandArgs[0] === 'api' && commandArgs[1] === rulesRoute &&
      commandArgs[2] === '--paginate' && commandArgs[3] === '--slurp') return [[]];

  if (commandArgs.length !== 12 || commandArgs[0] !== 'api' || commandArgs[1] !== 'graphql' ||
      commandArgs[2] !== '--paginate' || commandArgs[3] !== '--slurp' ||
      commandArgs[4] !== '-f' || commandArgs[5] === undefined || !commandArgs[5].startsWith('query=') ||
      commandArgs[6] !== '-f' || commandArgs[7] !== `owner=${owner}` ||
      commandArgs[8] !== '-f' || commandArgs[9] !== `repo=${repository}` ||
      commandArgs[10] !== '-f' || commandArgs[11] !== `oid=${input.head}`) return undefined;

  const query = commandArgs[5]?.slice('query='.length) ?? '';
  if (!/^\s*query\b/.test(query) || /\bmutation\b|mergeQueueEntry/i.test(query) || !/\bstatusCheckRollup\b/.test(query) ||
      !/\bcontexts\b/.test(query) || !/\bcheckSuite\b/.test(query) ||
      !/repository\s*\(\s*owner\s*:\s*\$owner\s*,\s*name\s*:\s*\$repo\s*\)/.test(query) ||
      !/object\s*\(\s*oid\s*:\s*\$oid\s*\)/.test(query)) return undefined;

  return [{
    data: {
      repository: {
        object: {
          oid: input.head,
          statusCheckRollup: {
            contexts: {
              nodes: [{
                __typename: 'CheckRun',
                name: 'unit',
                status: 'COMPLETED',
                conclusion: input.conclusion ?? 'SUCCESS',
                checkSuite: { app: { databaseId: input.appId ?? 15368 } },
              }],
              totalCount: 1,
              pageInfo: { hasNextPage: false },
            },
          },
        },
      },
    },
  }];
}
