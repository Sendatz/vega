interface CallerEntry {
  readonly path: string;
  readonly record: string;
}

interface CallerRecords {
  readonly head: string;
  readonly branch: string;
  readonly entries: readonly CallerEntry[];
}

const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ordinaryStatus = /^(?:\.[MADT]|[MAT][.MDT]|D\.)$/;
const conflictStatus = /^(?:DD|AU|UD|UA|DU|AA|UU)$/;

function entryPath(record: string): string {
  if (record.startsWith('? ')) return record.slice(2);
  const conflict = record.startsWith('u ');
  if (!conflict && !record.startsWith('1 ')) throw new Error('Unsupported Git status record');

  const fieldCount = conflict ? 10 : 8;
  const fields = record.split(' ', fieldCount);
  const firstObject = conflict ? 7 : 6;
  const status = conflict ? conflictStatus : ordinaryStatus;
  if (
    fields.length !== fieldCount || !status.test(fields[1] ?? '') ||
    !/^(?:N\.\.\.|S[.C][.M][.U])$/.test(fields[2] ?? '') ||
    !fields.slice(3, firstObject).every((mode) => /^[0-7]{6}$/.test(mode)) ||
    !fields.slice(firstObject).every((id) => objectId.test(id) && id.length === fields[firstObject]?.length)
  ) throw new Error('Malformed Git status record');
  return record.slice(fields.join(' ').length + 1);
}

export function decodeCallerRecords(raw: string): CallerRecords {
  if (!raw.endsWith('\0')) throw new Error('Truncated Git status');
  let head: string | undefined;
  let branch: string | undefined;
  const entries: CallerEntry[] = [];
  for (const record of raw.slice(0, -1).split('\0')) {
    if (record.startsWith('# branch.oid ')) {
      if (head !== undefined) throw new Error('Duplicate Git branch oid');
      head = record.slice('# branch.oid '.length);
      if (head !== '(initial)' && !objectId.test(head)) throw new Error('Invalid Git branch oid');
    } else if (record.startsWith('# branch.head ')) {
      if (branch !== undefined) throw new Error('Duplicate Git branch head');
      branch = record.slice('# branch.head '.length);
      if (
        /[\x00-\x20\x7f\ufffd~^:?*\[\\]/.test(branch) ||
        branch.includes('..') || branch.includes('@{') || branch.endsWith('.') ||
        branch.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.lock'))
      ) throw new Error('Invalid Git branch head');
    } else if (/^# branch\.(?:upstream [^\x00-\x20]+|ab \+(?:\d+|\?) -(?:\d+|\?))$/.test(record)) {
      continue;
    } else {
      const path = entryPath(record);
      if (path.includes('\ufffd') || path.split('/').some((part) => !part || part === '.' || part === '..')) {
        throw new Error('Invalid Git status path');
      }
      entries.push({ path, record });
    }
  }
  if (head === undefined || branch === undefined) throw new Error('Missing Git branch identity');
  return { head, branch, entries };
}
