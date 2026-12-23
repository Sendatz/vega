import { isOverallQuestion } from "./intent.mjs";
import { explore, selectEvidence } from "./explore.mjs";
import { percentiles, round1 } from "./stats.mjs";
const DAY = 86400000;
const iso = (n) => new Date(n).toISOString();
const median = (a) => round1(percentiles(a).p50);
const taskPr = (x) => x.landing?.prNumber ?? x.prNumber ?? x.pr ?? null;
const taskMerged = (x) => x.landing?.mergedAt ?? null;
const failed = (x) => Number(x.failedVerdicts ?? x.failures ?? 0);
const minutes = (from, to) => {
  const n = (Date.parse(to) - Date.parse(from)) / 60000;
  return Number.isFinite(n) && n >= 0 ? n : null;
};

export function indexEvidence(items, samples, prs, runs, pullRequests) {
  const recordById = new Map();
  const recordByPr = new Map();
  for (const item of items) {
    recordById.set(item.id, item);
    const key = String(taskPr(item));
    if (!recordByPr.has(key)) recordByPr.set(key, item);
  }
  const ps = [
    ...items.filter(taskMerged).map((item) => ({
      number: taskPr(item),
      createdAt: item.prCreatedAt,
      mergedAt: taskMerged(item),
      mergeCommit: { oid: item.landing.mergeCommitSha },
    })),
    ...(prs ?? []),
  ];
  const unique = new Map(
    ps.filter((p) => p.number != null).map((p) => [String(p.number), p]),
  );
  const attemptsKey = (x) =>
    JSON.stringify([
      x.runId ?? x.taskId ?? x.prNumber,
      x.jobId,
      x.attempt,
      x.timestamp ?? x.createdAt,
      x.passed ?? x.conclusion,
    ]);
  const trials = [...new Map(samples.map((x) => [attemptsKey(x), x])).values()];
  const latestRunBySha = runs === null ? null : new Map();
  const time = (run) => Date.parse(run.completedAt ?? run.updatedAt ?? run.createdAt ?? 0);
  for (const run of runs ?? []) {
    const previous = latestRunBySha.get(run.headSha);
    if (run.headSha && (!previous || time(run) > time(previous)))
      latestRunBySha.set(run.headSha, run);
  }
  const evidence = explore({
    items, unique, latest: latestRunBySha, ss: trials, minutes, taskPr, pullRequests, recordById,
  });
  return { ...evidence, unique, trials, recordById, recordByPr, latestRunBySha };
}

export function overview({
  repo,
  now,
  days,
  range,
  observedAt = now,
  items = [],
  samples = [],
  prs = null,
  runs = null,
  warnings = [],
  pullRequests = null,
  index = indexEvidence(items, samples, prs, runs, pullRequests),
}) {
  if (range) {
    now = range.to;
    days = (range.to - range.from) / DAY;
    if (!(Number.isFinite(days) && days > 0))
      throw new RangeError("invalid interval");
  } else if (![1, 7, 30].includes(days))
    throw new RangeError("days must be 1, 7, or 30");
  const start = range?.from ?? now - days * DAY,
    width = now - start,
    prevStart = start - width;
  const { unique, trials, recordByPr } = index;
  const runJobKey = (x, fallback) =>
    JSON.stringify([x.runId ?? fallback, x.jobId]);
  const merged = [...unique.values()].filter(
    (p) =>
      p.mergedAt &&
      Date.parse(p.mergedAt) >= prevStart &&
      Date.parse(p.mergedAt) < now,
  );
  const calc = (lo, hi) => {
    const p = merged.filter(
      (x) => Date.parse(x.mergedAt) >= lo && Date.parse(x.mergedAt) < hi,
    );
    const ss = trials.filter((x) => {
      const t = Date.parse(x.createdAt ?? x.at ?? x.timestamp);
      return t >= lo && t < hi;
    });
    const attempts = new Map();
    for (const x of ss) {
      const n = Number(x.attempt ?? 0),
        key = runJobKey(
          x,
          String(
            x.prNumber ?? x.pr ?? x.taskId ?? `${x.createdAt}:${x.conclusion}`,
          ),
        ),
        t = Date.parse(x.createdAt ?? x.at ?? x.timestamp);
      if (
        n === 1 &&
        Number.isFinite(t) &&
        (!attempts.has(key) || t < attempts.get(key).t)
      )
        attempts.set(key, {
          t,
          ok: x.conclusion === "success" || x.passed === true,
        });
    }
    const first = [...attempts.values()],
      min = first.filter((x) => x.ok).length;
    const cycles = p
      .map((pr) => {
        const item = recordByPr.get(String(pr.number));
        return minutes(item?.createdAt, pr.mergedAt);
      })
      .filter((n) => n !== null);
    const lead = p
      .map((x) => minutes(x.createdAt, x.mergedAt))
      .filter((n) => n !== null);
    return {
      merged: p.length,
      firstPass: first.length
        ? Number(((min * 100) / first.length).toFixed(1))
        : null,
      firstTotal: first.length,
      passed: ss.filter((x) => x.conclusion === "success" || x.passed === true)
        .length,
      attempts: ss.length,
      cycle: median(cycles),
      prMinutes: median(lead),
      reviewed: new Set(ss.map((x) => runJobKey(x, x.taskId ?? x.prNumber)))
        .size,
      firstPassed: min,
    };
  };
  const current = calc(start, now),
    previous = calc(prevStart, start),
    bins = Math.max(
      1,
      Math.min(width, days <= 1 ? 12 : days <= 30 ? Math.ceil(days) : 30),
    );
  const tick = (i) => start + Math.floor((width * i) / bins);
  const formatter = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    ...(width > DAY ? { month: "numeric", day: "numeric" } : {}),
    ...(width % DAY !== 0 || width <= DAY
      ? { hour: "2-digit", minute: "2-digit" }
      : {}),
    ...(width < bins * 60000 ? { second: "2-digit" } : {}),
  });
  const series = Array.from({ length: bins }, (_, i) => {
    const t = tick(i),
      end = tick(i + 1);
    const selected = calc(t, end),
      before = calc(t - width, end - width);
    return {
      start: iso(t),
      end: iso(end),
      firstPass: selected.firstPass,
      previousFirstPass: before.firstPass,
      cycle: selected.cycle,
      previousCycle: before.cycle,
      label: formatter.format(t),
      merged: selected.merged,
      previous: before.merged,
    };
  });
  const tasks = items
    .filter((x) => {
      const t = Date.parse(x.updatedAt ?? x.createdAt ?? 0);
      return t >= start && t < now;
    })
    .map((x) => ({
      id: String(x.id ?? ""),
      title: String(x.title ?? ""),
      stage: String(x.stage ?? ""),
      pr: taskPr(x),
      minutes: minutes(
        x.createdAt,
        unique.get(String(taskPr(x)))?.mergedAt ?? taskMerged(x),
      ),
      failures: failed(x),
      at: iso(Date.parse(x.updatedAt ?? x.createdAt ?? now)),
    }))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const evidence = selectEvidence(index, start, now, observedAt);
  const merges = evidence.rows.filter((r) => r.inWindow && r.pr != null);
  const ci =
    runs !== null && merges.length
      ? {
          success: merges.filter((r) => r.ci === "success").length,
          failed: merges.filter((r) => r.ci === "failure").length,
          pending: merges.filter((r) => r.ci === "pending").length,
        }
      : null;
  const prevMerges = selectEvidence(index, start - width, start, observedAt).rows.filter((r) => r.inWindow && r.pr != null);
  const previousCi =
    runs !== null && prevMerges.length
      ? {
          success: prevMerges.filter((r) => r.ci === "success").length,
          failed: prevMerges.filter((r) => r.ci === "failure").length,
          pending: prevMerges.filter((r) => r.ci === "pending").length,
        }
      : null;
  const ciWarning = merges.some((r) => r.ciReason)
    ? "一部のマージは CI 結果が未取得またはキャンセル済みです。"
    : null;
  return {
    repo,
    explore: evidence,
    range: { from: iso(start), to: iso(now) },
    updatedAt: iso(observedAt),
    days,
    warnings: ciWarning ? [...warnings, ciWarning] : warnings,
    ciWarning,
    current,
    previous,
    series,
    tasks,
    ci,
    previousCi,
  };
}
export function ask(snapshot, q) {
  const s = snapshot.current ?? snapshot,
    p = snapshot.previous ?? {},
    text = String(q ?? ""),
    tasks = snapshot.tasks ?? [],
    sources = ["選択期間と直前の同期間 · Vega / GitHub"];
  const rows = snapshot.explore?.rows ?? tasks;
  const links = (list) =>
    list.map((r) =>
      r.pr && /^[\w.-]+\/[\w.-]+$/.test(snapshot.repo)
        ? `https://github.com/${snapshot.repo}/pull/${r.pr}`
        : "task:" + r.id,
    );
  const taskId = text.match(/task-[a-z0-9_-]+/i)?.[0].toLowerCase();
  if (taskId) {
    const task = rows.find((row) => row.id === taskId);
    if (!task)
      return { answer: taskId + " はこの表示範囲にありません。", sources: [] };
    const opened = task.createdAt
      ? new Date(task.createdAt).toLocaleString("ja-JP", {
          timeZone: "Asia/Tokyo",
        }) + " JST"
      : "不明";
    const brief = task.descriptionJa || task.description;
    return {
      answer: [
        taskId + " " + (task.titleJa || task.title || ""),
        "作成日時 " + opened + "、失敗 " + task.failures + " 回。",
        brief ? brief.slice(0, 240) + (brief.length > 240 ? "…" : "") : "",
      ]
        .join(" ")
        .trim(),
      sources: ["task:" + taskId],
    };
  }
  if (snapshot.health && /健全|健康|SRE|P95|パーセンタイル/i.test(text)) {
    const { cycle, ci, wip, merged } = snapshot.health;
    const duration = cycle.count
      ? cycle.p95.toLocaleString("ja-JP", { maximumFractionDigits: 2 }) +
        " 分（計測 " +
        cycle.count +
        " 件）"
      : "不明";
    const failure = ci.completed
      ? ci.failureRate.toFixed(1) +
        "%（失敗 " +
        ci.failed +
        " / 確定 " +
        ci.completed +
        " 件）"
      : "不明";
    return {
      answer:
        "期間内のマージは " +
        merged +
        " 件。タスク作成からマージまでの P95 は " +
        duration +
        "、CI 失敗率は " +
        failure +
        "。現在の未完了 " +
        wip.total +
        " 件のうち、24時間以上の滞留は " +
        wip.stale +
        " 件（計測 " +
        wip.measured +
        " 件）です。",
      sources: ["#health"],
    };
  }
  if (/滞留|ボトルネック|詰ま|待ち|進行中|止まって/.test(text)) {
    const active = rows.filter((x) => x.active);
    const oldest = active
      .filter((x) => x.stageMinutes != null)
      .sort((a, b) => b.stageMinutes - a.stageMinutes)
      .slice(0, 3);
    const counts = new Map();
    for (const r of active) counts.set(r.stage, (counts.get(r.stage) ?? 0) + 1);
    const summary = [...counts]
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => k + " " + v + "件")
      .join("、");
    return {
      answer: active.length
        ? `Vegaに未完了として残るのは全期間で${active.length}件（${summary}）。現工程での経過時間が長い順に、${oldest.map((r) => r.id + " " + Math.round(r.stageMinutes) + "分").join("、")}。実際の稼働状況はPRで確認してください。`
        : "未完了の記録はありません。",
      sources: links(oldest),
    };
  }
  if (/目標|ペース|3000|3,000/.test(text)) {
    const pace = Math.round((s.merged * 30) / snapshot.days);
    return {
      answer: `選択期間は${s.merged}件。30日換算は${pace}件で、目標3,000件の${(pace / 30).toFixed(1)}%です。本番投入数は未計測です。`,
      sources,
    };
  }
  if (/遅い|長かった|時間がかか/.test(text)) {
    const slow = rows
      .filter((r) => r.inWindow && r.minutes != null)
      .sort((a, b) => b.minutes - a.minutes)
      .slice(0, 3);
    return {
      answer: slow.length
        ? "作成からマージまで長かったタスクは " +
          slow
            .map((r) => r.id + " " + Math.round(r.minutes) + "分")
            .join("、") +
          " です。"
        : "所要時間が分かるタスクはありません。",
      sources: links(slow),
    };
  }
  if (/コスト|cost/i.test(text))
    return { answer: "コスト情報は集計されていません。", sources: [] };
  if (/失敗が多|手戻り|再試行|差し戻し/.test(text)) {
    const top = tasks
      .filter((t) => t.failures > 0)
      .sort((a, b) => b.failures - a.failures)
      .slice(0, 3);
    return {
      answer: top.length
        ? top.map((t) => `${t.id} ${t.failures}回`).join("、")
        : "対象タスクはありません。",
      sources: links(top),
    };
  }
  if (/CI/i.test(text))
    return {
      answer: snapshot.ci
        ? `CIは成功 ${snapshot.ci.success} 件、失敗 ${snapshot.ci.failed} 件、進行中 ${snapshot.ci.pending} 件です。`
        : "CIの状況は不明です。",
      sources: ["GitHub Actions · main / CI"],
    };
  if (/初回合格率|初回通過率|品質|quality/i.test(text))
    return {
      answer:
        s.firstPass == null
          ? "初回合格率は不明です。"
          : `初回合格率は ${s.firstPass}%（${s.firstPassed}/${s.firstTotal}）です。`,
      sources,
    };
  if (/リードタイム|サイクル|cycle/i.test(text))
    return {
      answer:
        s.cycle == null
          ? "リードタイムは不明です。"
          : `リードタイム中央値は ${s.cycle} 分です。`,
      sources,
    };
  if (isOverallQuestion(text)) {
    const summary = [];
    const evidence = [];
    if (Number.isFinite(s.merged)) {
      const comparison = Number.isFinite(p.merged) ? `（前期間は ${p.merged} 件）` : "";
      summary.push(`選択期間のマージは ${s.merged} 件${comparison}です。`);
      evidence.push(Number.isFinite(p.merged) ? sources[0] : "選択期間 · Vega / GitHub");
    }
    if (Number.isFinite(s.firstPass)) {
      summary.push(`選択期間の初回合格率は ${s.firstPass}%です。`);
      if (!evidence.length) evidence.push("選択期間のチェック記録 · Vega");
    }
    const active = snapshot.explore?.rows?.filter((row) => row.active);
    const ages = active?.map((row) => row.stageMinutes).filter((age) => Number.isFinite(age) && age >= 0);
    const wip = snapshot.health?.wip ?? (active && {
      total: active.length,
      measured: ages.length,
      stale: ages.filter((age) => age >= 1440).length,
    });
    if (Number.isFinite(wip?.total)) {
      const stale = wip.measured > 0 && Number.isFinite(wip.stale)
        ? `（経過時間を計測できた ${wip.measured} 件のうち、24時間以上の滞留は ${wip.stale} 件）`
        : "";
      summary.push(`現在、Vegaの未完了タスクは ${wip.total} 件${stale}です。`);
      evidence.push(snapshot.health?.wip ? "#health" : "現在のタスク記録 · Vega");
    }
    return {
      answer: summary.join(" ") || "選択期間の集計と現在の未完了件数は取得できていません。",
      sources: evidence,
    };
  }
  if (
    /前期間と比べて|前期間との差|あれからどうなった|進捗|マージ|どう変わった/.test(
      text,
    )
  )
    return {
      answer: `マージは ${s.merged ?? 0} 件で、前期間の ${p.merged ?? 0} 件から ${Number((s.merged ?? 0) - (p.merged ?? 0)) >= 0 ? "+" : ""}${(s.merged ?? 0) - (p.merged ?? 0)} 件です。${s.firstPass == null ? "" : " 初回合格率は " + s.firstPass + "%（" + s.firstPassed + "/" + s.firstTotal + "）。"}${s.cycle == null ? "" : " タスク開始からマージまでの中央値は " + s.cycle + " 分です。"}`,
      sources,
    };
  return { answer: "たとえば「今どんな感じ？」「前期間と比べてどう変わった？」「CI の状況は？」と聞けます。", sources: [] };
}
