import { minutesBetween, stageSpans, stoppedAt } from "./series-v2.mjs";
import { classifyHistoryGate, parentPullRequest } from "./gate-evidence.mjs";

const at = (value) =>
  Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const outcome = (run) => {
  if (!run) return null;
  if (run.status !== "completed" || !run.conclusion) return "pending";
  if (run.conclusion === "success") return "success";
  return [
    "failure",
    "timed_out",
    "action_required",
    "startup_failure",
  ].includes(run.conclusion)
    ? "failure"
    : null;
};

function missingReason(sha, run) {
  if (!sha) return "マージコミット不明";
  if (!run) return "一致する CI 実行なし";
  if (run.conclusion === "cancelled") return "キャンセル済み";
  if (run.conclusion === "skipped") return "スキップ済み";
  return "判定なし（" + run.conclusion + "）";
}

export function explore({
  items,
  unique,
  latest,
  ss,
  recordById,
  minutes,
  taskPr,
  pullRequests = null,
}) {
  const rows = [];
  const prByNumber = new Map((pullRequests ?? []).map((pr) => [pr.number, pr]));
  const represented = new Set();
  function record(item, pr) {
    const number = pr?.number ?? taskPr(item);
    const mergedAt = at(pr?.mergedAt ?? item.landing?.mergedAt);
    const active = !mergedAt && !["merged", "stopped"].includes(item.stage);
    const updated = at(item.updatedAt ?? item.createdAt ?? mergedAt);
    const history = (item.history ?? [])
      .map(({ at: time, from, to, cause, note, noteJa, noteOriginal }) => ({
        at: at(time),
        from,
        to,
        cause,
        note,
        ...(noteJa ? { noteJa } : {}),
        ...(noteOriginal ? { noteOriginal } : {}),
      }))
      .filter((x) => x.at);
    const stopTime = item.stage === "stopped" ? stoppedAt({ ...item, history }) : null;
    const currentSpan = active ? stageSpans({
      createdAt: item.createdAt,
      history: history.filter(({ from, to }) => from !== to),
    }).at(-1) : null;
    const stageStartedAt = currentSpan && currentSpan.stage === item.stage ? currentSpan.from
      : history.length === 0 && updated === at(item.createdAt) ? Date.parse(updated) : null;
    const latestHistory = history.at(-1);
    const currentGate = active && item.stage === "in-progress" && latestHistory?.cause === "gate" && latestHistory.to === "in-progress" ? latestHistory : null;
    const gate = currentGate
      ? classifyHistoryGate(currentGate, { failing: item.lastGate?.failing })
      : { labels: [], reasons: [] };
    const pullRequest = prByNumber.get(number);
    const parentPr = active ? parentPullRequest(pullRequest, pullRequests) : null;
    const sha = pr?.mergeCommit?.oid;
    const run = latest?.get(sha);
    const ci = outcome(run);
    const row = {
      id: item.id ?? "pr-" + number,
      title: item.title ?? pr?.title ?? "PR #" + number,
      description: typeof item.contract === "string" ? item.contract : null,
      titleJa: item.titleJa ?? null,
      descriptionJa: item.descriptionJa ?? null,
      prCreatedAt: at(pr?.createdAt ?? item.prCreatedAt),
      stage: mergedAt ? "merged" : item.stage,
      pr: number,
      minutes: minutes(item.createdAt, mergedAt),
      failures: item.failedVerdicts ?? 0,
      ...(item.lastGate?.failing ? { lastGate: { failing: item.lastGate.failing } } : {}),
      gateLabels: gate.labels,
      gateReasons: gate.reasons,
      currentGate: Boolean(currentGate),
      ...(Number.isSafeInteger(parentPr) && parentPr > 0 ? { parentPr } : {}),
      ...(item.stop?.reason ? { stop: { reason: item.stop.reason, note: item.stop.note, ...(item.stop.at ? { at: item.stop.at } : {}) } } : {}),
      at: updated ?? mergedAt,
      model: item.model ?? null,
      owner: item.ownerId ?? null,
      createdAt: at(item.createdAt),
      mergedAt,
      prMinutes: minutes(pr?.createdAt, mergedAt),
      ci,
      ...(latest && mergedAt && number != null && ci === null
        ? { ciReason: missingReason(sha, run), prTitle: pr?.title }
        : {}),
      history,
      active,
      inWindow: Boolean(mergedAt),
      stageMinutes: null,
      stageStartedAt,
      totalMinutes: active ? null : minutesBetween(item.createdAt, mergedAt ?? stopTime),
    };
    rows.push(row);
  }
  for (const item of items) {
    const key = String(taskPr(item));
    const pr = unique.get(key);
    if (pr && represented.has(key)) continue;
    if (pr) represented.add(key);
    record(item, pr);
  }
  for (const [key, pr] of unique) {
    if (!represented.has(key) && at(pr.mergedAt)) record({}, pr);
  }
  const attempts = ss.map((x) => ({
    id: x.runId ?? x.taskId ?? String(x.prNumber),
    jobId: x.jobId ?? x.runId ?? x.taskId ?? String(x.prNumber),
    attempt: x.attempt ?? null,
    passed: x.passed === true || x.conclusion === "success",
    at: at(x.timestamp ?? x.createdAt ?? x.at),
    model: x.model ?? recordById.get(x.runId)?.model ?? null,
  }));
  return {
    rows: rows.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)),
    attempts: attempts.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)),
  };
}

export function selectEvidence(index, start, end, observedAt) {
  const within = (value) => {
    const time = Date.parse(value);
    return time >= start && time < end;
  };
  const rows = [];
  for (const { stageStartedAt, ...row } of index.rows) {
    if (row.active) {
      rows.push({
        ...row,
        stageMinutes: minutesBetween(stageStartedAt, observedAt),
        totalMinutes: minutesBetween(row.createdAt, observedAt),
      });
    } else if (within(row.mergedAt)) {
      rows.push(row);
    } else if (within(row.at)) {
      const { ciReason, prTitle, ...rest } = row;
      rows.push({ ...rest, inWindow: false, ci: null });
    }
  }
  return { rows, attempts: index.attempts.filter((attempt) => within(attempt.at)) };
}
