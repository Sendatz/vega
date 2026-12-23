import { useApp } from "../app-context.jsx";
import { Badge } from "../primitives.jsx";
import ChartFrame from "../charts/ChartFrame.jsx";
import { backtestView, fixesView, normalizationView, pyramidView, recurringView } from "./evolution-view.js";

const Link = ({ href, children }) => (href ? <a className="link" href={href}>{children}</a> : <span>{children}</span>);
const Status = ({ status }) => <Badge tone={status.tone}>{status.label}</Badge>;
const Facts = ({ facts }) => (
  <dl className="slo-facts">
    {facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
  </dl>
);

function Pyramid({ data, pending, params }) {
  const view = pyramidView(data, params);
  return (
    <ChartFrame
      id="evolution-pyramid"
      title="逆ピラミッド防御層帰属"
      definition={{ text: "選択期間に各防御層が問題を捕捉した回数です。上の層ほど早い段階で止めています。", formula: "シフトレフト率 = 設計・契約と機械チェックの捕捉 ÷ マージ前の捕捉。" }}
      columns={[{ key: "label", label: "防御層" }, { key: "countText", label: "件数", num: true }, { key: "share", label: "割合", num: true }]}
      rows={view.rows}
      height="auto"
      empty={pending}
    >
      {() => (
        <>
          <Facts facts={view.facts} />
          {view.regressionNote && <p><Badge tone="neutral">{view.regressionNote}</Badge></p>}
          <ol className="evolution-pyramid" aria-label="逆ピラミッド防御層帰属">
            {view.rows.map((row) => (
              <li key={row.layer} data-layer={row.layer}>
                <span>{row.label}</span>
                <span className="hbar" aria-hidden="true"><b style={{ width: row.width + "%" }} /></span>
                <strong>{row.countText}</strong>
                <span className="evolution-drill">
                  {row.href && <Link href={row.href}>{"タスク " + row.taskCount + " 件" + (row.linked ? "（先頭 " + row.linked + " 件）" : "")}</Link>}
                </span>
              </li>
            ))}
          </ol>
        </>
      )}
    </ChartFrame>
  );
}

function Recurring({ data, pending, params }) {
  const rows = recurringView(data, params);
  return (
    <ChartFrame
      id="evolution-recurring"
      title="再発修正と推奨防御層"
      definition={{ text: "回帰・介入・git の fix / Revert / Invariant: コミットに現れた原因と、次に守るべき層です。" }}
      columns={[{ key: "id", label: "原因" }, { key: "count", label: "件数", num: true }, { key: "layer", label: "推奨防御層" }, { key: "breakdown", label: "内訳" }]}
      rows={rows}
      height="auto"
      empty={pending ?? (rows.length ? null : "この期間に記録された再発原因はありません。")}
    >
      {() => (
        <ul className="economics-list" aria-label="再発修正と推奨防御層">
          {rows.map((row) => (
            <li key={row.id}>
              <Link href={row.href}>{row.id}</Link>
              <strong>{row.count} 回</strong>
              <Badge tone="neutral">推奨: {row.layer}</Badge>
              <Status status={row.status} />
              <span className="secondary">{row.breakdown}{row.href ? " · タスク " + row.taskCount + " 件" : ""}</span>
              {row.summary && <small>{row.summary}</small>}
            </li>
          ))}
        </ul>
      )}
    </ChartFrame>
  );
}

function Backtests({ data, pending }) {
  const view = backtestView(data);
  return (
    <ChartFrame
      id="evolution-backtests"
      title="検出器バックテストと誤検知"
      definition={{ text: "新しい検出ルールを既知の例で試した結果です。", formula: "誤検知率 = 誤検知 ÷ 正例でないサンプル。見逃し率 = 見逃し ÷ 違反サンプル。" }}
      columns={[{ key: "ruleId", label: "ルール" }, { key: "at", label: "実行日時" }, { key: "detail", label: "結果" }]}
      rows={view.items}
      height="auto"
      empty={pending ?? (view.measured ? null : <><Badge tone="neutral">未計測</Badge> バックテストはまだ記録されていません。<code>svega pack synth-rule --id &lt;rule-id&gt; --pattern &lt;text&gt; --reason &lt;text&gt; --samples &lt;path&gt;</code> で計測します。</>)}
    >
      {() => (
        <>
          <Facts facts={view.facts} />
          {view.items.length === 0 && <p className="note">この期間のバックテストはありません。</p>}
          <ul className="economics-list" aria-label="最近のバックテスト">
            {view.items.map((item) => (
              <li key={item.key}>
                <span>{item.ruleId}</span>
                <Badge tone={item.passed ? "good" : "bad"}>{item.passed ? "合格" : "不合格"}</Badge>
                {item.promoted && <Badge tone="good">昇格済</Badge>}
                <span className="secondary">{item.at}{item.causeId ? " · " + item.causeId : ""}</span>
                <small>{item.detail}</small>
              </li>
            ))}
          </ul>
        </>
      )}
    </ChartFrame>
  );
}

function Fixes({ data, pending, params }) {
  const view = fixesView(data, params);
  return (
    <ChartFrame
      id="evolution-fixes"
      title="構造的修正の定着"
      definition={{ text: "記録した構造的修正のあとに、同じ原因が再発したかどうかです。" }}
      columns={[{ key: "causeId", label: "原因" }, { key: "layer", label: "防御層" }, { key: "at", label: "記録日時" }]}
      rows={view.items}
      height="auto"
      empty={pending ?? (view.measured ? null : <><Badge tone="neutral">未計測</Badge> 構造的修正はまだ記録されていません。<code>svega pack record-fix --cause &lt;cause-id&gt; --layer &lt;layer&gt; --by &lt;operator&gt; --summary &lt;text&gt;</code> で記録します。</>)}
    >
      {() => (
        <>
          <Facts facts={view.facts} />
          {view.items.length === 0 && <p className="note">記録された構造的修正はありません。</p>}
          <ul className="economics-list" aria-label="構造的修正">
            {view.items.map((item) => (
              <li key={item.id}>
                <Link href={item.href}>{item.causeId}</Link>
                <Badge tone="neutral">{item.layer}</Badge>
                <Status status={item.held} />
                <span className="secondary">{item.at}</span>
                {item.summary && <small>{item.summary}</small>}
                <span className="economics-tasks">{item.tasks.map((task) => <Link key={task.id} href={task.href}>{task.id}</Link>)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </ChartFrame>
  );
}

function Normalization({ data }) {
  const view = normalizationView(data);
  if (!view) return null;
  return (
    <footer className="evolution-normalization" data-normalization>
      <p><Status status={view.comparable} /> <span className="secondary">プロジェクト間の比較は定義を正規化してから行ってください。</span></p>
      <Facts facts={view.facts} />
      <p className="note">欠けている記録: {view.missing}</p>
      <p className="note">打ち切られた記録: {view.truncated}</p>
    </footer>
  );
}

export function EvolutionSection({ evolution, layout }) {
  const { params } = useApp();
  const data = evolution.current;
  const failed = evolution.status === "error" || evolution.status === "missing";
  const pending = data ? null : failed ? "防御層データを取得できませんでした。" : "読み込み中…";
  return (
    <>
      <div className="chart-grid">
        {layout.cards("evolution", {
          pyramid: <div className="chart-lead"><Pyramid data={data?.pyramid} pending={pending} params={params} /></div>,
          recurring: <div className="chart-lead"><Recurring data={data?.recurring} pending={pending} params={params} /></div>,
          backtests: <Backtests data={data?.backtests} pending={pending} />,
          fixes: <Fixes data={data?.structuralFixes} pending={pending} params={params} />,
        })}
      </div>
      <Normalization data={data?.normalization} />
    </>
  );
}
