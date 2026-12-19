export const topics = {
  health: "開発プロセスの健全性は？",
  overview: "前期間と比べてどう変わった？",
  failures: "失敗が多かったタスクは？",
  quality: "初回合格率",
  duration: "リードタイム",
  checks: "CI の状況は？",
  cost: "コスト",
  backlog: "どこで滞留している？",
  pace: "目標ペース",
  slow: "遅いタスク",
  unknown: "",
};

export function normalizeTopic(value) {
  const key = value?.trim();
  return Object.hasOwn(topics, key) && topics[key] ? topics[key] : "";
}

const timeframe = "(?:(?:今|いま|最近|現在|直近|現時点)(?:の|は|では)?)?";
const projectContext = "(?:(?:開発全体|プロジェクト全体|開発|プロジェクト|全体)(?:の|は)?|全体的に)?";
const status = "(?:状況|調子|進捗|進み具合)";
const questionEnding = "(?:なの(?:ですか)?|ですか|でしょうか|かな)?";
const statusQuestion = `(?:どう|どんな(?:感じ|状況)|いかが)${questionEnding}`;
const statusRequest = "(?:ざっくりと?)?教えて(?:ください|もらえますか)?";
const overallJapanese = new RegExp(
  `^${timeframe}${projectContext}(?:${statusQuestion}|` +
  `${status}(?:は?(?:${statusQuestion})?|を${statusRequest})|` +
  `ざっくりと?教えて(?:ください)?)$`,
  "u",
);

export function isOverallQuestion(question) {
  const text = question.normalize("NFKC").toLowerCase()
    .replace(/[’‘]/g, "'").trim().replace(/[!?。.、,\s]+$/u, "");
  const japanese = text.replace(/\s+/gu, "");
  return overallJapanese.test(japanese)
    || /^(?:how(?:'s| is) it going|how are (?:we|things) doing|what(?:'s| is) the (?:overall |current )?status|give me a quick (?:update|summary))$/.test(text.replace(/\s+/g, " "));
}

export async function classify(question, model, request = fetch) {
  if (!model || isOverallQuestion(question) || /task-\d+/i.test(question)) return question;
  try {
    const response = await request(
      "http://127.0.0.1:11434/v1/chat/completions",
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(8000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: 12,
          messages: [
            {
              role: "system",
              content:
                "Return exactly one topic key for the following question. No prose. Use unknown for an unsupported request. " +
                JSON.stringify(topics),
            },
            { role: "user", content: question },
          ],
        }),
      },
    );
    if (response.ok) {
      const result = normalizeTopic((await response.json()).choices?.[0]?.message?.content);
      if (result) return result;
    }
  } catch {}
  return question;
}
