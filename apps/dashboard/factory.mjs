import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";

const STAGES = ["created", "base-result-recorded", "in-progress", "checks-passed", "review-passed"];
const CLOSED = new Set(["merged", "stopped"]);
const HELD = new Set(["reserved", "issued", "unknown", "confirmed"]);
const SEVERITY = { critical: 0, high: 1, medium: 2 };
const APP_CLI = "Applications/Orca.app/Contents/Resources/bin/orca";

const list = (value) => (Array.isArray(value) ? value.filter((item) => item && typeof item === "object") : []);
const epoch = (value) => {
  const time = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(time) ? time : null;
};

function orcaCommand({ env, platform, exists }) {
  if (env.ORCA_CLI_COMMAND) return env.ORCA_CLI_COMMAND;
  if (platform === "linux") return "orca-ide";
  if (platform !== "darwin") return null;
  const installed = ["/" + APP_CLI, join(env.HOME || homedir(), APP_CLI)].find((path) => exists(path));
  return installed ?? "orca";
}

const unavailable = (reason) => ({ available: false, reason, syncedAt: null, worktrees: [], workers: [] });

function parseWorktrees(stdout, { checkout, repo }) {
  const payload = JSON.parse(stdout);
  if (payload?.ok !== true || !Array.isArray(payload.result?.worktrees)) throw new Error("Invalid Orca response");
  const name = basename(repo || checkout || "");
  const matching = list(payload.result.worktrees)
    .filter((wt) => !wt.isArchived && (wt.repo === name || wt.path === checkout))
    .map((wt) => ({ wt, branch: String(wt.branch ?? "").replace(/^refs\/heads\//, ""), agents: list(wt.agents) }));
  return {
    worktrees: matching.map(({ wt, branch, agents }) => ({
      displayName: wt.displayName ?? null,
      path: wt.path ?? null,
      branch,
      status: wt.status ?? null,
      workspaceStatus: wt.workspaceStatus ?? null,
      linkedPR: wt.linkedPR ?? null,
      linkedIssue: wt.linkedIssue ?? null,
      lastActivityAt: wt.lastActivityAt ?? null,
      agentCount: agents.length,
    })),
    workers: matching.flatMap(({ wt, branch, agents }) => agents.map((agent) => ({
      sessionId: agent.orcaSessionId ?? agent.address ?? agent.paneKey ?? null,
      agent: agent.agentType ?? "unknown",
      state: agent.state ?? "idle",
      workspace: wt.displayName ?? wt.repo ?? null,
      worktreePath: wt.path ?? null,
      branch,
      title: agent.taskTitle ?? agent.displayName ?? agent.conversationName ?? null,
      hasLivePty: Boolean(agent.hasLivePty),
      updatedAt: agent.updatedAt ?? null,
    }))),
  };
}

export function createOrcaReader({
  checkout, repo, env = process.env, platform = process.platform,
  execFileImpl = promisify(execFile), exists = existsSync, ttlMs = 15_000, timeoutMs = 2500,
} = {}) {
  let cached;
  async function collect() {
    const command = orcaCommand({ env, platform, exists });
    if (!command) return unavailable("not-installed");
    try {
      const { stdout } = await execFileImpl(
        command,
        ["worktree", "ps", "--environment", "local", "--limit", "200", "--json"],
        { env, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024 },
      );
      return { available: true, reason: null, syncedAt: new Date().toISOString(), ...parseWorktrees(stdout, { checkout, repo }) };
    } catch (error) {
      return unavailable(error?.code === "ENOENT" ? "not-installed" : "unavailable");
    }
  }
  return ({ force = false } = {}) => {
    if (env.VEGA_OFFLINE === "1") return Promise.resolve(unavailable("offline"));
    if (force || !cached || Date.now() - cached.at >= ttlMs) cached = { at: Date.now(), value: collect() };
    return cached.value;
  };
}

function openTasks(records, rows) {
  const rowById = new Map(list(rows).map((row) => [row.id, row]));
  const tasks = new Map();
  for (const record of list(records)) {
    const row = rowById.get(record.id);
    if (!CLOSED.has(record.stage) && row?.active !== false) tasks.set(record.id, { record, row });
  }
  const known = new Set(list(records).map((record) => record.id));
  for (const [id, row] of rowById) if (row.active && !known.has(id)) tasks.set(id, { record: row, row });
  return [...tasks.values()].map(({ record, row }) => ({
    record,
    row,
    id: record.id,
    title: record.title ?? row?.title ?? record.id,
    stage: record.stage,
    prNumber: row?.pr ?? record.pr ?? null,
    minutes: Number.isFinite(row?.stageMinutes) ? row.stageMinutes : null,
  }));
}

function stageQueue(tasks) {
  return STAGES.map((stage) => {
    const queued = tasks.filter((task) => task.stage === stage);
    const ages = queued.map((task) => task.minutes).filter((minutes) => minutes !== null);
    return {
      stage,
      count: queued.length,
      activeRuns: queued.filter((task) => task.record.activeRun ?? task.row?.activeRun).length,
      oldestMinutes: ages.length ? Math.max(...ages) : null,
    };
  }).filter((entry) => entry.count > 0 || entry.stage !== "base-result-recorded");
}

function dependencyQueue(records, tasks) {
  const byId = new Map(list(records).map((record) => [record.id, record]));
  const open = new Set(tasks.map((task) => task.id));
  return [...byId.values()].flatMap((record) => {
    const parentId = record.splitFrom?.parentId ?? null;
    const childIds = record.splitInto?.childIds ?? [];
    const openChildren = childIds.filter((id) => open.has(id));
    if (!parentId && !childIds.length) return [];
    if (!open.has(record.id) && !open.has(parentId) && !openChildren.length) return [];
    return [{
      id: record.id,
      title: record.title ?? record.id,
      stage: record.stage,
      parentId,
      childIds,
      openChildCount: openChildren.length,
      blocked: openChildren.length > 0,
    }];
  });
}

function dispatchQueue(dispatch, now) {
  const available = Array.isArray(dispatch?.requests);
  return {
    available,
    owner: available ? (dispatch.owner ?? null) : null,
    generation: available ? (dispatch.generation ?? null) : null,
    activeLeases: list(dispatch?.requests)
      .filter((request) => HELD.has(request.status))
      .map(({ requestId, taskId, stage, status, observedHead, expiresAt }) =>
        ({ requestId, taskId, stage, status, observedHead, expiresAt, expired: expiresAt <= now })),
  };
}

function taskBlockers(task, dependency, staleMinutes, now) {
  const found = [];
  const add = (kind, severity, since, summary) => found.push({
    id: kind + ":" + task.id, kind, severity, taskId: task.id, prNumber: task.prNumber,
    title: task.title, stage: task.stage, since, summary,
  });
  const { record, row } = task;
  if (row?.ci === "failure") add("ci-failure", "high", epoch(row.at ?? record.updatedAt), "CI is failing");
  if (row ? row.currentGate : task.stage === "in-progress" && record.lastGate) {
    const failing = (row?.lastGate ?? record.lastGate)?.failing;
    add("gate-failure", "high", epoch(record.history?.at(-1)?.at ?? record.updatedAt),
      Array.isArray(failing) && failing.length ? "Gate failing: " + failing.join(", ") : "Gate is failing");
  }
  if (dependency?.blocked) {
    const children = new Set(dependency.childIds);
    add("dependency-blocked", "medium", epoch(record.updatedAt),
      "Waiting on " + dependency.openChildCount + " of " + children.size + " split tasks");
  }
  if (task.minutes !== null && task.minutes >= staleMinutes)
    add("stale", "medium", now - task.minutes * 60_000, "No stage change for " + Math.floor(task.minutes) + " minutes");
  return found;
}

function blockerList({ tasks, dependencies, holds, interventions, staleMinutes, now }) {
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  const evidence = (kind, severity, key, taskId, since, title, summary) => {
    const task = taskById.get(taskId);
    return {
      id: kind + ":" + key, kind, severity, taskId: taskId ?? null, prNumber: task?.prNumber ?? null,
      title: task?.title ?? title, stage: task?.stage ?? null, since, summary,
    };
  };
  const held = list(holds?.items)
    .filter((hold) => !hold.resolved && !hold.resolvedAt)
    .map((hold) => evidence("automation-hold", "critical", hold.id,
      /^task-\d+$/.test(hold.featureId) ? hold.featureId : null, epoch(hold.recordedAt),
      hold.featureId ?? "Automation hold", "Automation held: " + (hold.reason ?? "unreadable hold record")));
  const open = list(interventions?.items)
    .filter((item) => item.endedAt === undefined)
    .map((item) => evidence("human-intervention", "high", item.id, item.taskId, epoch(item.startedAt),
      item.taskId, item.reason ?? "Human intervention in progress"));
  const byDependency = new Map(dependencies.map((entry) => [entry.id, entry]));
  return [...held, ...open, ...tasks.flatMap((task) => taskBlockers(task, byDependency.get(task.id), staleMinutes, now))]
    .map(({ summary, since, ...blocker }) => ({
      ...blocker,
      since,
      ageMinutes: since === null ? null : Math.max(0, Math.floor((now - since) / 60_000)),
      summary,
    }))
    .sort((a, b) => SEVERITY[a.severity] - SEVERITY[b.severity] || (a.since ?? Infinity) - (b.since ?? Infinity));
}

export function buildFactory({
  records = [], rows = [], dispatch, holds, interventions, orca, staleMinutes = 240, now = Date.now(),
} = {}) {
  const tasks = openTasks(records, rows);
  const dependencies = dependencyQueue(records, tasks);
  const worktrees = list(orca?.worktrees);
  const workers = list(orca?.workers);
  const inState = (state) => workers.filter((worker) => worker.state === state).length;
  return {
    now,
    orca: {
      available: orca?.available === true,
      reason: orca ? (orca.reason ?? null) : "unavailable",
      syncedAt: orca?.syncedAt ?? null,
      summary: {
        worktrees: worktrees.length,
        workers: workers.length,
        working: inState("working"),
        idle: inState("idle"),
        done: inState("done"),
      },
      worktrees,
      workers,
    },
    queues: { stages: stageQueue(tasks), dependencies, dispatch: dispatchQueue(dispatch, now) },
    blockers: blockerList({ tasks, dependencies, holds, interventions, staleMinutes, now }),
  };
}
