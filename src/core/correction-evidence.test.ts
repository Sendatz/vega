import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  groupByInvariant, nearestCorrectPaths, parseCorrectionTrailers, replayDetectors, type CorrectionEvidence, type ReplayExample,
} from './correction-evidence.js';

const fix = (ref: string, invariant: string | undefined, files: string[], extra: Partial<CorrectionEvidence> = {}): CorrectionEvidence =>
  ({ source: 'git-fix', ref, summary: `fix ${ref}`, files, ...(invariant === undefined ? {} : { invariant }), ...extra });

test('parses explicit trailers and rejects malformed ids', () => {
  assert.deepEqual(parseCorrectionTrailers('fix: x\n\nbody\n\nInvariant: money.rounding\nFeature: billing\nRepro: test/a.test.ts#case'),
    { invariant: 'money.rounding', feature: 'billing', repro: 'test/a.test.ts#case' });
  assert.deepEqual(parseCorrectionTrailers('Feature: billing\nRepro: x'), {});
  assert.deepEqual(parseCorrectionTrailers('Invariant: has spaces'), {});
  assert.deepEqual(parseCorrectionTrailers('Invariant: a\nInvariant: b'), { invariant: 'a' });
});

test('groups by invariant across directories and splits unrelated invariants', () => {
  const causes = groupByInvariant([
    fix('1', 'inv.a', ['x/a.ts']), fix('2', 'inv.a', ['y/b.ts']),
    fix('3', 'inv.b', ['x/c.ts']), fix('4', 'inv.b', ['x/d.ts']), fix('5', 'inv.c', ['x/e.ts']), fix('6', undefined, ['x/f.ts']),
  ], 2);
  assert.deepEqual(causes.map(({ id, count }) => [id, count]), [['inv.a', 2], ['inv.b', 2]]);
  assert.equal(causes[0]?.confidence, 'high');
  assert.equal(causes[0]?.recommendedLevel, 'architecture');
  assert.equal(causes[0]?.interventions.at(-1), 'prose');
});

test('deduplicates equivalent occurrences by repro and keeps every source ref', () => {
  const [cause] = groupByInvariant([
    fix('1', 'inv.a', ['a.ts'], { repro: 'r1', feature: 'f' }),
    { source: 'trail-reject', ref: 'job:1', summary: '', files: ['b.ts'], invariant: 'inv.a', repro: 'r1' },
    fix('2', 'inv.a', ['c.ts'], { repro: 'r2' }),
    fix('2', 'inv.a', ['c.ts'], { repro: 'r2' }),
  ], 2);
  assert.equal(cause?.count, 2);
  assert.deepEqual(cause?.repros, ['r1', 'r2']);
  assert.deepEqual(cause?.features, ['f']);
  assert.deepEqual(cause?.sourceRefs, ['git-fix:1', 'git-fix:2', 'trail-reject:job:1']);
  assert.deepEqual(cause?.occurrences[0]?.files, ['a.ts', 'b.ts']);
});

test('nearest correct paths prefer siblings then ancestors', () => {
  assert.deepEqual(nearestCorrectPaths(['db/m/a.sql'], ['db/m/a.sql', 'db/m/b.sql', 'db/c.sql', 'README.md']), ['db/m/b.sql']);
  assert.deepEqual(nearestCorrectPaths(['db/m/a.sql'], ['db/m/a.sql', 'db/c.sql', 'db/n/d.sql']), ['db/c.sql']);
  assert.deepEqual(nearestCorrectPaths(['db/m/a.sql'], ['db/m/a.sql', 'db/n/d.sql', 'db/n/x/e.sql']), ['db/n/d.sql']);
  assert.deepEqual(nearestCorrectPaths(['db/m/a.sql'], ['db/m/a.sql']), []);
});

test('nearest correct paths terminate on absolute and malformed paths', () => {
  assert.deepEqual(nearestCorrectPaths(['/outside/x.ts', '/', '', '..', '../x', './y'], ['a.ts']), ['a.ts']);
  assert.deepEqual(nearestCorrectPaths(['/outside/x.ts'], []), []);
});

test('a repeated repro keeps the features of every merged record', () => {
  const [cause] = groupByInvariant([
    fix('1', 'inv.a', ['a.ts'], { repro: 'r1' }),
    fix('2', 'inv.a', ['b.ts'], { repro: 'r1', feature: 'checkout' }),
    fix('3', 'inv.a', ['c.ts'], { repro: 'r1', feature: 'billing' }),
  ], 1);
  assert.equal(cause?.count, 1);
  assert.deepEqual(cause?.features, ['billing', 'checkout']);
  assert.deepEqual(cause?.occurrences[0]?.features, ['billing', 'checkout']);
});

const path = (text: string, violating: boolean): ReplayExample => ({ kind: 'path', text, violating });

test('replay distinguishes caught, missed, false-positive and inconclusive', () => {
  const guard = [{ kind: 'path' as const, pattern: 'db/migrations', matchMode: 'prefix' as const }];
  assert.equal(replayDetectors(guard, [path('db/migrations/a.sql', true), path('db/seeds/a.sql', false)]).verdict, 'caught');
  assert.equal(replayDetectors(guard, [path('db/other/a.sql', true), path('db/seeds/a.sql', false)]).verdict, 'missed');
  assert.equal(replayDetectors(guard, [path('db/migrations/a.sql', true), path('db/migrations/ok.sql', false)]).verdict, 'false-positive');
  assert.equal(replayDetectors(guard, [path('db/migrations/a.sql', true)]).verdict, 'inconclusive');
  assert.equal(replayDetectors([], [path('a', true), path('b', false)]).verdict, 'inconclusive');
  assert.equal(replayDetectors([{ kind: 'command', match: '(' }], [{ kind: 'command', text: 'x', violating: true }]).verdict, 'inconclusive');
});

test('replay only matches text and never executes it', () => {
  const evidence = replayDetectors([{ kind: 'command', match: String.raw`\bgit\s+reset\s+--hard\b` }], [
    { kind: 'command', text: 'touch /nonexistent-svega-marker; git reset --hard', violating: true },
    { kind: 'command', text: 'git status', violating: false },
  ]);
  assert.equal(evidence.verdict, 'caught');
  assert.deepEqual(evidence.results.map(({ verdict }) => verdict), ['caught', 'clean']);
});

test('coalesces entries sharing an origin or a repro, transitively, in either input order', () => {
  const run: CorrectionEvidence = { source: 'trail-reject', ref: 'run:job', summary: '', files: ['a.ts'], invariant: 'inv.a' };
  const entries: CorrectionEvidence[] = [
    run,
    { ...run, repro: 'r1', feature: 'f1' },
    { ...run, source: 'gate-fail', repro: 'r2' },
    fix('1', 'inv.a', ['b.ts'], { repro: 'r2', feature: 'f2' }),
    fix('2', 'inv.a', ['c.ts']),
  ];
  for (const ordered of [entries, [...entries].reverse()]) {
    const [cause] = groupByInvariant(ordered, 1);
    assert.equal(cause?.count, 2);
    assert.deepEqual(cause?.repros, ['r1', 'r2']);
    assert.deepEqual(cause?.features, ['f1', 'f2']);
    assert.deepEqual(cause?.sourceRefs, ['gate-fail:run:job', 'git-fix:1', 'git-fix:2', 'trail-reject:run:job']);
    assert.deepEqual(cause?.occurrences.map(({ repros }) => repros ?? []).sort(), [[], ['r1', 'r2']]);
  }
});
