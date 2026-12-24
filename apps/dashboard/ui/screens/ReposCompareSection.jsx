import { useApi, useApp } from "../app-context.jsx";
import { Badge } from "../primitives.jsx";
import { duration, number, pct } from "../format.js";
import ChartFrame from "../charts/ChartFrame.jsx";
import ScrollableTable from "../components/ScrollableTable.jsx";

const count = (value) => number(value, "", 0);
const metricColumns = [
  { key: "merged", label: "マージ", format: count },
  { key: "throughputPerDay", label: "マージ / 日", format: (value) => number(value, "", 2) },
  { key: "cycleP50Minutes", label: "サイクル P50", format: duration },
  { key: "firstPassPercent", label: "初回合格率", format: (value) => pct(value) },
  { key: "ciSuccessRatePercent", label: "CI 成功率", format: (value) => pct(value) },
  { key: "sloBurnedPercent", label: "SLO 消費率", format: (value) => pct(value, 0) },
  { key: "activeWorkItems", label: "仕掛かり", format: count },
  { key: "staleWorkItems", label: "滞留", format: count },
  { key: "humanInterventionRatePercent", label: "人間介入率", format: (value) => pct(value) },
  { key: "shiftLeftRatePercent", label: "シフトレフト率", format: (value) => pct(value) },
].map((column) => ({ ...column, num: true }));
const columns = [{ key: "repo", label: "リポジトリ" }, { key: "settings", label: "設定" }, ...metricColumns];

const definitionFacts = ({ from, to, staleMinutes, sloWindowDays, sloTarget }) => [
  ["対象期間", duration((to - from) / 60_000)],
  ["滞留の基準", duration(staleMinutes)],
  ["SLO の集計窓", sloWindowDays + " 日"],
  ["CI 成功率の目標", pct(sloTarget)],
];

export function ReposCompareSection({ base, layout }) {
  const { repoId, defaultRepoId, setRepo } = useApp();
  const { step, tzOffsetMin, ...range } = base;
  const { current, status } = useApi("/api/v2/repos/compare", range);
  const failed = status === "error" || status === "missing";
  const selected = repoId ?? defaultRepoId;
  const rows = (current?.repos ?? []).map(({ id, repo, nativeSettingsDiffers, metrics }) => ({
    ...metrics, id, repo, nativeSettingsDiffers, settings: nativeSettingsDiffers ? "固有設定あり" : "共通",
  }));
  const table = (
    <ChartFrame
      id="repos-compare"
      title="リポジトリ別の比較"
      definition={{ text: "選択期間の指標を、すべてのリポジトリで同じ定義にそろえて集計します。", formula: "SLO 消費率 = 実際の CI 失敗率 ÷ 目標が許容する失敗率。" }}
      columns={columns}
      rows={rows}
      height="auto"
      empty={current ? null : failed ? "リポジトリ比較を取得できませんでした。" : "読み込み中…"}
      footer={<small className="secondary">「—」は必要な記録を取得できない、または対象がない指標です。0 とは区別しています。</small>}
    >
      {() => (
        <>
          <p className="note">全リポジトリに共通の定義で集計しています。</p>
          <dl className="slo-facts">
            {definitionFacts(current.normalization).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
          </dl>
          {rows.length === 1 && <p className="note">比較対象のリポジトリは 1 件だけです。<code>--repos</code> または <code>VEGA_REPOS</code> でリポジトリを追加すると横並びで比較できます。</p>}
          <ScrollableTable>
            <table className="data-table compact" aria-label="リポジトリ別の比較">
              <thead>
                <tr><th>リポジトリ</th>{metricColumns.map(({ key, label }) => <th key={key} className="num">{label}</th>)}</tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id} className={row.id === selected ? "selected" : undefined} aria-current={row.id === selected || undefined}>
                    <td>
                      {row.id === selected ? <strong>{row.repo}</strong> : <button type="button" className="link" onClick={() => setRepo(row.id)}>{row.repo}</button>}{" "}
                      {row.nativeSettingsDiffers && <Badge tone="warn" title="このリポジトリの設定は、比較に使う共通の定義と異なります。">固有設定あり</Badge>}
                    </td>
                    {metricColumns.map(({ key, format }) => <td key={key} className="num">{format(row[key])}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollableTable>
        </>
      )}
    </ChartFrame>
  );
  return <div className="chart-grid">{layout.cards("repos", { table: <div className="chart-lead">{table}</div> })}</div>;
}
