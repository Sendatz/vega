const previewLimit = 100;
const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });

export function excerpt(body) {
  if (typeof body !== "string" || !body) return "";
  const text = body
    .replace(/^\s*(?:`{3,}|~{3,}).*$/gm, "")
    .replace(/^\s*(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/!?\[([^\]]*)\]\([^\n)]*\)/g, "$1")
    .replace(/(\*{1,3}|~{2}|`+)(\S(?:.*?\S)?)\1/g, "$2")
    .replace(/\s+/g, " ")
    .trim();
  let preview = "";
  let used = 0;
  for (const { segment } of sentences.segment(text)) {
    const candidate = (preview + segment).trimEnd();
    if (Array.from(candidate.slice(0, 2 * (previewLimit + 1))).length > previewLimit) break;
    preview += segment;
    if (++used === 2) break;
  }
  if (preview) return preview.trimEnd();
  const chars = Array.from(text.slice(0, 2 * previewLimit));
  let end = previewLimit - 1;
  const identifierChar = /[\w.$/@:+-]/;
  if (identifierChar.test(chars[end]))
    while (end > 0 && identifierChar.test(chars[end - 1])) end--;
  return text ? chars.slice(0, end).join("").trimEnd() + "…" : "";
}
