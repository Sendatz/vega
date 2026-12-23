import { sanitizeUntrustedText } from "./ask-tools.mjs";

const MAX_ITEMS = 20;
const SEVERITY = { critical: 0, warning: 1, info: 2 };

function sloItems(slo) {
  const { failed, allowed, remaining } = slo ?? {};
  const overall = { id: "ci", exhausted: failed > 0 && Number.isFinite(allowed) && remaining <= 0 };
  return [...(slo?.objectives ?? []), ...(slo?.alerts ?? []), overall].flatMap((entry, index) => {
    const exhausted = entry.exhausted === true || (Number.isFinite(entry.remainingPct) && entry.remainingPct <= 0);
    if (!exhausted && entry.fastBurn !== true) return [];
    const name = sanitizeUntrustedText(entry.id ?? entry.name, 80) ?? String(index + 1);
    return [{
      id: "slo-burn:" + name, severity: exhausted ? "critical" : "warning", kind: "slo-burn",
      titleJa: exhausted ? "SLO のエラーバジェットを使い切りました" : "SLO のエラーバジェットが急速に減っています",
      detailJa: `対象: ${name}`, href: "#/analytics?section=health",
    }];
  });
}

export function buildNotifications({ enabled = false, slo = null, factory = null, evolution = null, now = Date.now() } = {}) {
  const generatedAt = new Date(now).toISOString();
  if (enabled !== true) return { enabled: false, generatedAt, items: [] };
  const blockers = (kind) => (factory?.blockers ?? []).filter((blocker) => blocker.kind === kind).length;
  const items = sloItems(slo);
  const add = (severity, kind, titleJa, detailJa, href) => items.push({ id: kind, severity, kind, titleJa, detailJa, href });
  if (factory?.hold?.active === true || blockers("automation-hold") > 0)
    add("critical", "automation-hold", "自動化が保留中です", "保留が解除されるまで自動マージは進みません。", "#/tasks");
  const recurred = evolution?.structuralFixes?.recurredAfterFix ?? 0;
  if (recurred > 0)
    add("warning", "fix-recurrence", "修正後に再発しています", `構造的な修正のうち${recurred}件で再発が記録されました。`, "#/analytics?section=evolution");
  const stale = factory?.staleCount ?? factory?.staleTasks?.length ?? blockers("stale");
  if (stale > 0) add("info", "stale-tasks", "停滞中のタスクがあります", `${stale}件のタスクが更新されていません。`, "#/tasks");
  items.sort((a, b) => SEVERITY[a.severity] - SEVERITY[b.severity]);
  const unique = items.filter((item, index) => items.findIndex(({ id }) => id === item.id) === index);
  return { enabled: true, generatedAt, items: unique.slice(0, MAX_ITEMS) };
}
