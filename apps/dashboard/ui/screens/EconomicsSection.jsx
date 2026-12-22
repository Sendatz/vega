import { useApp } from "../app-context.jsx";
import { Badge, Segmented } from "../primitives.jsx";
import { useChartPref } from "../use-chart-pref.js";
import ChartFrame from "../charts/ChartFrame.jsx";
import ScrollableTable from "../components/ScrollableTable.jsx";
import { causeRows, cohortOptions, interventionView, isCohort, modelRows, regressionView } from "./economics-view.js";

const windows = [["window7d", "7日観測コホート"], ["window30d", "30日観測コホート"]];

const modelColumns = [
  { key: "model", label: "モデル" },
  { key: "harness", label: "ハーネス" },
  { key: "attempts", label: "試行", num: true },
  { key: "successfulOutcomes", label: "成功成果", num: true },
  { key: "failedRetries", label: "失敗リトライ", num: true },
  { key: "costed", label: "原価計測", num: true },
  { key: "total", label: "総原価", num: true },
  { key: "failed", label: "失敗原価", num: true },
  { key: "perSuccess", label: "成功単価（失敗分込）", num: true },
];

const TaskLink = ({ href, children }) => (href ? <a className="link" href={href}>{children}</a> : <span>{children}</span>);

function Models({ models, pending, params }) {
  const [cohort, setCohort] = useChartPref("economicsCohort", "all", isCohort);
  const rows = modelRows(models, cohort, params);
  return (
    <ChartFrame
      id="economics-models"
      title="モデル別の原価と成功単価"
      definition={{ text: "選択期間の試行をモデルごとに集計します。", formula: "成功単価 = 失敗分を含む総原価 ÷ 成功成果。原価が一部でも欠ける場合は未計測です。" }}
      columns={modelColumns}
      rows={rows}
      height="auto"
      controls={<Segmented label="対象タスク" value={cohort} options={cohortOptions} onChange={setCohort} />}
      empty={pending ?? (rows.length ? null : "この期間に記録された試行はありません。")}
    >
      {() => (
        <ScrollableTable>
          <table className="data-table compact" aria-label="モデル別の原価と成功単価">
            <thead>
              <tr>{modelColumns.filter((c) => c.key !== "harness").map((c) => <th key={c.key} className={c.num ? "num" : ""}>{c.label}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key}>
                  <td><TaskLink href={row.href}>{row.model}</TaskLink>{row.harness && <small> {row.harness}</small>}</td>
                  <td className="num">{row.attempts}</td>
                  <td className="num">{row.successfulOutcomes}</td>
                  <td className="num">{row.failedRetries}</td>
                  <td className="num">{row.costed}</td>
                  <td className="num">{row.total}</td>
                  <td className="num">{row.failed}</td>
                  <td className="num"><strong>{row.perSuccess}</strong></td>
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollableTable>
      )}
    </ChartFrame>
  );
}

function Interventions({ data, pending, params }) {
  const view = interventionView(data, params);
  return (
    <ChartFrame
      id="economics-interventions"
      title="人間の介入"
      definition={{ text: "人間が介入を記録したタスクの割合と所要時間です。" }}
      columns={[{ key: "taskId", label: "タスク" }, { key: "operator", label: "担当" }, { key: "startedAt", label: "開始" }, { key: "duration", label: "時間" }, { key: "note", label: "内容" }]}
      rows={view.recent}
      height="auto"
      empty={pending ?? (view.measured ? null : <><Badge tone="neutral">未計測</Badge> 人間の介入はまだ記録されていません。<code>svega task intervention start &lt;task-id&gt; --by &lt;operator&gt;</code> で計測を開始します。</>)}
    >
      {() => (
        <>
          <dl className="slo-facts">
            {view.facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
          </dl>
          <ul className="economics-list" aria-label="最近の介入">
            {view.recent.map((item) => (
              <li key={item.id}>
                <TaskLink href={item.href}>{item.taskId}</TaskLink>
                <span className="secondary">{item.operator} · {item.startedAt} · {item.duration}</span>
                {item.note && <small>{item.note}</small>}
              </li>
            ))}
          </ul>
        </>
      )}
    </ChartFrame>
  );
}

function Regressions({ data, pending, params }) {
  const views = windows.map(([key, label]) => ({ key, label, ...regressionView(data?.[key], params) }));
  return (
    <ChartFrame
      id="economics-regressions"
      title="7日・30日コホート回帰"
      definition={{ text: "マージから観測期間が経過した（成熟した）タスクのうち、期間内に回帰が記録された割合です。" }}
      columns={[{ key: "label", label: "コホート" }, { key: "value", label: "回帰率" }, { key: "detail", label: "母数" }]}
      rows={views.map((view) => ({ label: view.label, value: view.rate ?? view.badge, detail: view.detail }))}
      height="auto"
      empty={pending}
    >
      {() => views.map((view) => (
        <section key={view.key} className="economics-window" aria-label={view.label}>
          <h4>{view.label}</h4>
          <p>
            {view.badge ? <Badge tone="neutral">{view.badge}</Badge> : <strong>{view.rate}</strong>}{" "}
            <span className="secondary">{view.detail}</span>
          </p>
          {view.badge === "未計測" && <p className="note">回帰は <code>svega task record-regression &lt;task-id&gt; --by &lt;operator&gt;</code> で記録します。</p>}
          {view.items.length > 0 && (
            <ul className="economics-list">
              {view.items.map((item) => <li key={item.id}><TaskLink href={item.href}>{item.label}</TaskLink><small>{item.summary}</small></li>)}
            </ul>
          )}
        </section>
      ))}
    </ChartFrame>
  );
}

function Causes({ causes, pending, params }) {
  const rows = causeRows(causes, params);
  return (
    <ChartFrame
      id="economics-causes"
      title="再発原因 ID"
      definition={{ text: "介入・回帰・タスク履歴に記録された原因 ID の出現回数です。" }}
      columns={[{ key: "causeId", label: "原因 ID" }, { key: "count", label: "合計", num: true }, { key: "breakdown", label: "内訳" }]}
      rows={rows}
      height="auto"
      empty={pending ?? (rows.length ? null : "この期間に記録された原因 ID はありません。")}
    >
      {() => (
        <ul className="economics-list" aria-label="再発原因 ID">
          {rows.map((row) => (
            <li key={row.causeId}>
              <TaskLink href={row.searchHref}>{row.causeId}</TaskLink>
              <strong>{row.count} 回</strong>
              <span className="secondary">{row.breakdown}</span>
              <span className="economics-tasks">{row.tasks.map((task) => <TaskLink key={task.id} href={task.href}>{task.id}</TaskLink>)}</span>
            </li>
          ))}
        </ul>
      )}
    </ChartFrame>
  );
}

export function EconomicsSection({ economics, layout }) {
  const { params } = useApp();
  const data = economics.current;
  const failed = economics.status === "error" || economics.status === "missing";
  const pending = data ? null : failed ? "経済性データを取得できませんでした。" : "読み込み中…";
  return (
    <div className="chart-grid">
      {layout.cards("economics", {
        models: <div className="chart-lead"><Models models={data?.models} pending={pending} params={params} /></div>,
        interventions: <Interventions data={data?.interventions} pending={pending} params={params} />,
        regressions: <Regressions data={data?.regressions} pending={pending} params={params} />,
        causes: <div className="chart-lead"><Causes causes={data?.causes} pending={pending} params={params} /></div>,
      })}
    </div>
  );
}
