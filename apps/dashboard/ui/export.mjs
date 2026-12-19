function cell(value) {
  const plain = String(value ?? "");
  const safe = /^[\s\u0000-\u001f]*[=+@-]/u.test(plain) ? "'" + plain : plain;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export function csv(records, reviews) {
  const keys = reviews
    ? ["id", "jobId", "attempt", "passed", "at", "model"]
    : [
        "id",
        "title",
        "titleJa",
        "stage",
        "pr",
        "minutes",
        "prMinutes",
        "stageMinutes",
        "failures",
        "ci",
        "owner",
        "model",
        "createdAt",
        "prCreatedAt",
        "mergedAt",
        "at",
      ];
  return (
    "\uFEFF" +
    [
      keys,
      ...records.map((row) =>
        keys.map((key) =>
          key === "title" ? (row.originalTitle ?? row.title) : row[key],
        ),
      ),
    ]
      .map((row) => row.map(cell).join(","))
      .join("\r\n") +
    "\r\n"
  );
}

export function downloadRows(table, reviews, scope) {
  const rows = table.getPrePaginationRowModel().rows.map((row) => row.original);
  const url = URL.createObjectURL(
    new Blob([csv(rows, reviews)], { type: "text/csv;charset=utf-8" }),
  );
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download =
    "vega-" + scope + "-" + new Date().toISOString().slice(0, 10) + ".csv";
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
