type RepositoryTarget = {
  host: string;
  owner: string;
  name: string;
};

const verificationError = 'Hold operator verification failed';
const repositoryQuery = 'query($owner:String!,$name:String!){viewer{login} repository(owner:$owner,name:$name){nameWithOwner viewerCanAdminister}}';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDnsHost(host: string): boolean {
  if (host.length > 253 || !host.split('.').every(label =>
    label.length > 0 && label.length <= 63 && /^[a-z\d](?:[a-z\d-]*[a-z\d])?$/i.test(label))) return false;
  const labels = host.split('.');
  const topLevelLabel = labels.at(-1);
  if (topLevelLabel === undefined || /^\d+$/.test(topLevelLabel)) return false;
  try {
    const normalizedHost = new URL(`http://${host}`).hostname;
    return !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(normalizedHost);
  } catch {
    return false;
  }
}

function isAccountLogin(login: string): boolean {
  return /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i.test(login);
}

function isRepositoryName(name: string): boolean {
  return name.length <= 100 && name !== '.' && name !== '..' && /^(?!-)[a-z\d._-]+$/i.test(name);
}

function parseRemote(remote: string): RepositoryTarget | undefined {
  if (/[\s\u0000-\u001f\u007f\\]/.test(remote)) return undefined;
  let host: string;
  let owner: string | undefined;
  let name: string | undefined;

  const https = /^https:\/\/([^/?#]+)\/([^/?#]+)\/([^/?#]+)$/.exec(remote);
  if (https !== null) {
    const authority = https[1];
    const authorityMatch = authority === undefined ? null : /^([a-z\d.-]+)(?::([1-9]\d{0,4}))?$/i.exec(authority);
    if (authorityMatch === null) return undefined;
    host = authorityMatch[1] ?? '';
    const port = authorityMatch[2];
    if (!isDnsHost(host) || (port !== undefined && Number(port) > 65535)) return undefined;
    if (port !== undefined && Number(port) !== 443) host = `${host}:${port}`;
    owner = https[2];
    name = https[3];
  } else {
    const scp = /^git@([^/:]+):([^/:]+)\/([^/:]+)$/.exec(remote);
    const ssh = /^ssh:\/\/git@([^/:]+)\/([^/:]+)\/([^/:]+)$/.exec(remote);
    const match = scp ?? ssh;
    if (match === null) return undefined;
    host = match[1] ?? '';
    owner = match[2];
    name = match[3];
    if (!isDnsHost(host)) return undefined;
  }

  if (owner === undefined || name === undefined) return undefined;
  if (name.endsWith('.git')) name = name.slice(0, -4);
  if (!isAccountLogin(owner) || !isRepositoryName(name)) return undefined;
  return { host, owner, name };
}

function isAuthorizedResponse(response: unknown, target: RepositoryTarget, operator: string): boolean {
  if (!isRecord(response)) return false;
  if (response.errors !== undefined && (!Array.isArray(response.errors) || response.errors.length !== 0)) return false;
  if (!isRecord(response.data) || !isRecord(response.data.viewer) || !isRecord(response.data.repository)) return false;
  const viewer = response.data.viewer.login;
  const nameWithOwner = response.data.repository.nameWithOwner;
  return typeof viewer === 'string' && viewer.toLowerCase() === operator.toLowerCase() &&
    typeof nameWithOwner === 'string' && nameWithOwner.toLowerCase() === `${target.owner}/${target.name}`.toLowerCase() &&
    response.data.repository.viewerCanAdminister === true;
}

export async function assertHoldOperator(remote: string, operator: string, gh: (...args: string[]) => Promise<string>): Promise<void> {
  try {
    if (typeof remote !== 'string' || typeof operator !== 'string') throw new Error(verificationError);
    const target = parseRemote(remote);
    if (target === undefined || !isAccountLogin(operator)) throw new Error(verificationError);
    const result = await gh('api', 'graphql', '--hostname', target.host, '-f', `query=${repositoryQuery}`, '-f', `owner=${target.owner}`, '-f', `name=${target.name}`);
    const response: unknown = JSON.parse(result);
    if (!isAuthorizedResponse(response, target, operator)) throw new Error(verificationError);
  } catch {
    throw new Error(verificationError);
  }
}
