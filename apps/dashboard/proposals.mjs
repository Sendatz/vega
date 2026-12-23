import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { draftHypothesisProposal, sanitizeUntrustedText } from "./ask-tools.mjs";
import { fileStamp, readJsonFile, serialized, writeJsonFile } from "./json-store.mjs";

export const MAX_PROPOSALS = 200;
export const PROPOSAL_STATUSES = Object.freeze(["draft", "approved", "rejected"]);
export const TASK_KINDS = Object.freeze(["change", "bug"]);
const HOUR = 3_600_000;
const LAYERS_BY_STRENGTH = ["review", "design", "runtime-checks", "static-rules", "types", "formal-models"];

// The svega argument parser reads a leading dash as an option even inside shell quotes, and a control character can hide that dash.
const stripLeadingDashes = (text) => text.replace(/^[\s-]+/, "");
const stripC1 = (value) => typeof value === "string" ? value.replace(/[\u0080-\u009f]/g, "") : null;
const cleanOperand = (value, max) => stripLeadingDashes(sanitizeUntrustedText(stripC1(value), max) ?? "") || null;

function shellOperand(value) {
  const text = stripLeadingDashes(String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, ""));
  if (!text) throw new RangeError("Handoff operand is empty");
  return "'" + text.replaceAll("'", "'\\''") + "'";
}

export function buildCliHandoff({ title, kind = "change", acceptanceTest }) {
  return `svega task add ${shellOperand(title)} --${kind === "bug" ? "bug" : "change"} --expected-result ${shellOperand(acceptanceTest)}`;
}

const isTaskId = (value) => typeof value === "string" && /^task-\d{1,10}$/.test(value);
const isIso = (value) => typeof value === "string" && Number.isFinite(Date.parse(value));

function parseProposal(input) {
  const { kind = "change", causeId = null } = input ?? {};
  const files = input?.targetFiles ?? input?.files ?? [];
  const draft = draftHypothesisProposal({
    ...input, files, targetLayer: input?.recommendedLayer ?? input?.targetLayer,
    acceptanceTest: cleanOperand(input?.acceptanceTest, 1000),
  });
  if (!draft) throw new RangeError("Proposal requires a hypothesis, a recommended layer and an acceptance test");
  if (draft.files.length !== files.length) throw new RangeError("Invalid targetFiles");
  if (draft.causeId !== causeId) throw new RangeError("Invalid causeId");
  if (kind !== "change" && kind !== "bug") throw new RangeError("Invalid kind");
  const title = cleanOperand(input.title ?? draft.hypothesis, 120);
  if (!title) throw new RangeError("Invalid title");
  const { hypothesis, acceptanceTest, citations } = draft;
  return { title, kind, hypothesis, acceptanceTest, targetFiles: draft.files, causeId, recommendedLayer: draft.targetLayer, citations };
}

function present(proposal) {
  const cliHandoff = buildCliHandoff(proposal);
  return { ...proposal, cliHandoff, executableHandoff: proposal.status === "approved" ? cliHandoff : null };
}

function restore(entry) {
  const fields = parseProposal(entry);
  const { id, status, createdAt, updatedAt, decidedAt, linkedTaskId } = entry;
  const decided = status === "draft" ? decidedAt === null : isIso(decidedAt);
  const linked = linkedTaskId === null || (status === "approved" && isTaskId(linkedTaskId));
  if (!/^prop_[0-9a-f-]{12}$/.test(id) || !PROPOSAL_STATUSES.includes(status) || !isIso(createdAt) || !isIso(updatedAt) || !decided || !linked)
    throw new RangeError("Invalid stored proposal");
  const decisionNote = sanitizeUntrustedText(entry.decisionNote, 500);
  return present({ id, ...fields, status, createdAt, updatedAt, decidedAt, decisionNote, linkedTaskId });
}

function stored(raw) {
  return (Array.isArray(raw) ? raw : []).flatMap((entry) => {
    try {
      return [restore(entry)];
    } catch {
      return [];
    }
  }).slice(0, MAX_PROPOSALS);
}

export function createProposals({ root, now = () => Date.now() }) {
  const file = join(root, "proposals.json");
  const exclusive = serialized();
  let cached;
  const load = async () => {
    const stamp = await fileStamp(file);
    if (cached?.stamp !== stamp) cached = { stamp, proposals: readJsonFile(file).then(stored) };
    return cached.proposals;
  };
  const save = async (proposals) => {
    await writeJsonFile(file, proposals);
    cached = undefined;
  };
  const update = (id, change) => exclusive(async () => {
    const proposals = await load();
    const current = proposals.find((proposal) => proposal.id === id);
    if (!current) throw new RangeError("Proposal not found");
    const updatedAt = new Date(now()).toISOString();
    const next = present({ ...current, ...change(current, updatedAt), updatedAt });
    await save(proposals.map((proposal) => (proposal === current ? next : proposal)));
    return next;
  });
  return {
    list: async () => [...await load()],
    create: (input) => exclusive(async () => {
      const at = new Date(now()).toISOString();
      const proposal = present({
        id: "prop_" + randomUUID().slice(0, 12), ...parseProposal(input), status: "draft",
        createdAt: at, updatedAt: at, decidedAt: null, decisionNote: null, linkedTaskId: null,
      });
      await save([proposal, ...await load()].slice(0, MAX_PROPOSALS));
      return proposal;
    }),
    decide: async (id, { decision, note = null } = {}) => {
      if (decision !== "approved" && decision !== "rejected") throw new RangeError("Invalid decision");
      return update(id, ({ linkedTaskId }, decidedAt) => ({
        status: decision, decidedAt, decisionNote: sanitizeUntrustedText(note, 500),
        linkedTaskId: decision === "approved" ? linkedTaskId : null,
      }));
    },
    linkTask: async (id, { taskId } = {}) => update(id, ({ status }) => {
      if (status !== "approved") throw new RangeError("Proposal must be approved before linking a task");
      if (!isTaskId(taskId)) throw new RangeError("Invalid taskId");
      return { linkedTaskId: taskId };
    }),
  };
}

export function compareProposalRollout(proposal, { records = [], occurrences, regressions, windowMs = 7 * 86_400_000, now = Date.now() } = {}) {
  const pending = { mergedAt: null, preCount: null, postCount: null, feedbackLayer: null };
  if (!proposal?.linkedTaskId)
    return { status: "unlinked", ...pending, summaryJa: "未リンク（承認後に svega task add で実行タスクを紐付けるとロールアウト比較が開始されます）" };
  const task = records.find((record) => record.id === proposal.linkedTaskId);
  const mergedAtMs = task?.stage === "merged" ? Date.parse(task.landing?.mergedAt ?? task.updatedAt) : NaN;
  if (!Number.isFinite(mergedAtMs))
    return { status: "in-flight", taskStage: task?.stage ?? "unknown", ...pending, summaryJa: "ロールアウト待ち（タスク未マージ）" };
  const { causeId } = proposal;
  const mergedAt = new Date(mergedAtMs).toISOString();
  if (!Array.isArray(occurrences) && !Array.isArray(regressions))
    return { status: "unavailable", ...pending, mergedAt, summaryJa: "回帰データが利用できないため、再発は未測定です。" };
  if (!causeId)
    return { status: "unavailable", ...pending, mergedAt, summaryJa: "原因IDがないため、再発は測定できません。" };
  const spanMs = Math.min(windowMs, Math.max(0, now - mergedAtMs));
  const events = Array.isArray(occurrences) ? occurrences
    : regressions.map((row) => ({ causeId: row.causeId, taskId: row.taskId, at: Date.parse(row.detectedAt) }));
  const times = events
    .filter((entry) => entry.causeId === causeId && !(entry.taskId === task.id && Math.abs(entry.at - mergedAtMs) < 60_000))
    .map(({ at }) => at);
  const preCount = times.filter((at) => at >= mergedAtMs - spanMs && at < mergedAtMs).length;
  const postCount = times.filter((at) => at > mergedAtMs && at <= mergedAtMs + spanMs).length;
  const status = postCount > 0 ? "recurred" : now - mergedAtMs < HOUR ? "observing" : "holding";
  const strength = LAYERS_BY_STRENGTH.indexOf(proposal.recommendedLayer);
  const stronger = strength < 0 ? "types" : LAYERS_BY_STRENGTH[Math.min(strength + 1, LAYERS_BY_STRENGTH.length - 1)];
  const counts = `同じ長さの期間で比較した再発はマージ前${preCount}件、マージ後${postCount}件です。`;
  const conclusion = {
    recurred: `より強い防御層 ${stronger} での型・検査の追加を推奨します。`,
    observing: "マージから1時間未満のため観察中です。",
    holding: "マージ後の再発は記録されていません。",
  };
  return {
    status, mergedAt, preCount, postCount,
    feedbackLayer: status === "recurred" ? stronger : null,
    summaryJa: counts + conclusion[status],
  };
}
