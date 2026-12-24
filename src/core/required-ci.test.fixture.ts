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
  if (commandArgs.length >= 2 && commandArgs[commandArgs.length - 2] === '--hostname') {
    const hostname = commandArgs[commandArgs.length - 1];
    if (hostname === undefined || hostname.trim().length === 0 || hostname !== hostname.trim() ||
        /[\p{Cc}\s]/u.test(hostname) || hostname.startsWith('-')) return undefined;
    commandArgs = commandArgs.slice(0, -2);
  }
  if (commandArgs.some(argument => argument === '--hostname' || argument.startsWith('--hostname='))) return undefined;

  const branchRoute = `repos/${owner}/${repository}/branches/${encodeURIComponent(input.branch)}`;
  const rulesRoute = `repos/${owner}/${repository}/rules/branches/${encodeURIComponent(input.branch)}?per_page=100`;
  if (commandArgs.length === 2 && commandArgs[0] === 'api' && commandArgs[1] === branchRoute) {
    return {
      name: input.branch,
      commit: { sha: input.trunk },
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
  const expectedQuery = `query($owner:String!, $repo:String!, $oid:GitObjectID!, $endCursor:String) { repository(owner:$owner,name:$repo) { object(oid:$oid) { ... on Commit { oid statusCheckRollup { contexts(first:100,after:$endCursor) { totalCount nodes { __typename ... on CheckRun { name status conclusion checkSuite { app { databaseId } } } ... on StatusContext { context state } } pageInfo { hasNextPage endCursor } } } } } } }`;
  if (query.replace(/\s+/g, ' ').trim() !== expectedQuery) return undefined;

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

export interface RepositoryQueueFixtureInput {
  readonly repo: string;
  readonly branch: string;
  readonly trunk: string;
  readonly host?: string;
}

export function repositoryQueueFixture(args: readonly string[], input: RepositoryQueueFixtureInput): unknown {
  const [owner, repository, extra] = input.repo.split('/');
  if (!owner || !repository || extra !== undefined) return undefined;
  const { host } = input;
  if (host !== undefined && (host === '' || host.startsWith('-') || /[\p{Cc}\s]/u.test(host))) return undefined;

  const query = 'query($owner:String!,$name:String!,$branch:String!,$qualified:String!)' +
    '{repository(owner:$owner,name:$name){nameWithOwner ref(qualifiedName:$qualified){name target{oid}} mergeQueue(branch:$branch){id}}}';
  const expected = [
    'api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${repository}`,
    '-f', `branch=${input.branch}`, '-f', `qualified=refs/heads/${input.branch}`,
    ...(host === undefined ? [] : ['--hostname', host]),
  ];
  if (args.length !== expected.length || expected.some((argument, index) => args[index] !== argument)) return undefined;
  return { data: { repository: {
    nameWithOwner: input.repo,
    ref: { name: input.branch, target: { oid: input.trunk } },
    mergeQueue: null,
  } } };
}
