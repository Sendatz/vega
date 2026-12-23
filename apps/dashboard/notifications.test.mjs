import test from "node:test";
import assert from "node:assert/strict";
import { buildFactory } from "./factory.mjs";
import { buildNotifications } from "./notifications.mjs";
import { buildSlo } from "./series-v2.mjs";

const now = Date.parse("2026-01-10T00:00:00.000Z");
const alerting = {
  slo: { objectives: [{ id: "burning", fastBurn: true }, { id: "spent", remainingPct: 0 }, { id: "ok", remainingPct: null }] },
  factory: { hold: { active: true }, staleCount: 2 },
  evolution: { structuralFixes: { recurredAfterFix: 1 } },
};
const summary = (options) => buildNotifications({ enabled: true, now, ...options }).items.map(({ severity, kind }) => severity + " " + kind);

test("notifications stay empty unless explicitly enabled", () => {
  const off = { enabled: false, generatedAt: new Date(now).toISOString(), items: [] };
  for (const enabled of [undefined, false, "true", 1]) assert.deepEqual(buildNotifications({ ...alerting, enabled, now }), off);
  assert.deepEqual(summary({}), []);
});

test("enabled notifications are severity sorted, linked and bounded", () => {
  assert.deepEqual(summary(alerting), [
    "critical slo-burn", "critical automation-hold", "warning slo-burn", "warning fix-recurrence", "info stale-tasks",
  ]);
  const { items } = buildNotifications({ ...alerting, enabled: true, now });
  assert.deepEqual(items.map(({ href }) => href), [
    "#/analytics?section=health", "#/tasks", "#/analytics?section=health", "#/analytics?section=evolution", "#/tasks",
  ]);
  const alerts = Array.from({ length: 30 }, (_, index) => ({ id: "a" + index, exhausted: true }));
  assert.equal(summary({ slo: { alerts } }).length, 20);
});

test("summaries built by the dashboard raise the same alerts", () => {
  const factory = buildFactory({
    now, holds: { items: [{ id: "h1", featureId: "f", recordedAt: new Date(now).toISOString() }] },
    rows: [{ id: "task-1", active: true, stage: "in-progress", stageMinutes: 9000 }],
  });
  const slo = (failed) => buildSlo({ ci: { success: 10, failed }, now });
  assert.deepEqual(summary({ factory, slo: slo(1) }), ["critical slo-burn", "critical automation-hold", "info stale-tasks"]);
  assert.deepEqual(summary({ slo: slo(0) }), []);
});
