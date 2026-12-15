type CheckPagesResult =
  | { readonly kind: 'rollup'; readonly nodes: readonly unknown[] }
  | { readonly kind: 'unreadable'; readonly reason: string };

function asRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Readonly<Record<string, unknown>>;
}

function unreadable(reason: string): CheckPagesResult {
  return { kind: 'unreadable', reason };
}

export function readCheckPages(
  pages: unknown,
  headSha: string,
  names: readonly string[],
  sources: readonly { readonly name: string; readonly appId: number }[],
): CheckPagesResult {
  if (!Array.isArray(pages) || pages.length === 0) return unreadable('Missing check result pages');

  const requiredNames = new Set(names);
  const seenRequiredNames = new Set<string>();
  const nodes: unknown[] = [];
  let expectedCount: number | undefined;

  for (let index = 0; index < pages.length; index++) {
    const page = asRecord(pages[index]);
    if (!page) return unreadable('Malformed check result page');
    const errors = page.errors;
    if (errors !== undefined && (!Array.isArray(errors) || errors.length !== 0)) {
      return unreadable('GraphQL errors in check result page');
    }

    const data = asRecord(page.data);
    const repository = asRecord(data?.repository);
    const commit = asRecord(repository?.object);
    if (!commit || commit.oid !== headSha) return unreadable('Check result page does not match the head commit');
    if (commit.statusCheckRollup === null && pages.length === 1) return { kind: 'rollup', nodes: [] };

    const rollup = asRecord(commit.statusCheckRollup);
    const contexts = asRecord(rollup?.contexts);
    const totalCount = contexts?.totalCount;
    if (typeof totalCount !== 'number' || !Number.isSafeInteger(totalCount) || totalCount < 0) {
      return unreadable('Invalid check result total count');
    }
    expectedCount ??= totalCount;
    if (totalCount !== expectedCount) return unreadable('Inconsistent check result total counts');

    const pageInfo = asRecord(contexts?.pageInfo);
    const morePages = index < pages.length - 1;
    if (pageInfo?.hasNextPage !== morePages) return unreadable('Inconsistent check result pagination');
    if (morePages && (typeof pageInfo.endCursor !== 'string' || pageInfo.endCursor.length === 0)) {
      return unreadable('Missing check result continuation cursor');
    }

    const pageNodes = contexts?.nodes;
    if (!Array.isArray(pageNodes)) return unreadable('Missing check result nodes');
    for (const rawNode of pageNodes) {
      const node = asRecord(rawNode);
      if (!node) return unreadable('Malformed check result node');
      const type = node.__typename;
      if (type !== 'CheckRun' && type !== 'StatusContext') return unreadable('Unknown check result node type');
      const name = type === 'CheckRun' ? node.name : node.context;
      if (typeof name !== 'string' || name.trim().length === 0) return unreadable('Malformed check result name');

      if (requiredNames.has(name)) {
        if (seenRequiredNames.has(name)) return unreadable('Duplicate required check result name');
        seenRequiredNames.add(name);
      }

      const suite = asRecord(node.checkSuite);
      const app = asRecord(suite?.app);
      if (sources.some(source => source.name === name && (type !== 'CheckRun' || app?.databaseId !== source.appId))) {
        return unreadable('Check result does not match its required publishing app');
      }
      nodes.push(rawNode);
    }
  }

  if (nodes.length !== expectedCount) return unreadable('Check results do not match the total count');
  return { kind: 'rollup', nodes };
}
