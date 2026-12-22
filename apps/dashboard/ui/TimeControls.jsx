import { liveHint, liveMode, parseRefreshChoice, refreshLabel } from "./live-refresh.js";
import { useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock3,
  RefreshCw,
  X,
} from "lucide-react";
import { resolveRange, shiftRange } from "../time-range.mjs";
import { tzOffsetMin, zoneName } from "./format.js";
import "./time.css";

const presets = [15, 60, 360, 1440, 10080, 43200];
const units = [
  [1440, "日"],
  [60, "時間"],
  [1, "分"],
];
const jstOffset = () => tzOffsetMin() * 60_000;

function duration(minutes) {
  const [size, label] = units.find(([size]) => minutes % size === 0);
  return minutes === 1440 ? "24時間" : minutes / size + label;
}

function jst(ms) {
  return new Date(ms + jstOffset()).toISOString().replace(/(:00)?(\.000)?Z$/, "");
}

export function rangeLabel(range) {
  if ("minutes" in range) return "直近" + duration(range.minutes);
  const from = jst(range.from).replace("T", " ");
  const to = jst(range.to).replace("T", " ");
  const sameDay = from.slice(0, 10) === to.slice(0, 10);
  const precision = from.slice(0, 16) === to.slice(0, 16) ? 23 : 16;
  return (
    from.slice(0, precision) +
    " 〜 " +
    to.slice(sameDay ? 11 : 0, precision) +
    " " + zoneName()
  );
}

function RangePicker({ range, apply }) {
  const [initial] = useState(() =>
    "minutes" in range
      ? resolveRange(range, Math.floor(Date.now() / 60_000) * 60_000)
      : range,
  );
  const [error, setError] = useState("");
  const minutes = range.minutes ?? 60;
  const [unit] = units.find(([size]) => minutes % size === 0);

  function submit(event) {
    event.preventDefault();
    const { amount, scale, from, to } = event.currentTarget.elements;
    const selection = amount
      ? { minutes: amount.valueAsNumber * Number(scale.value) }
      : {
          from: from.valueAsNumber - jstOffset(),
          to: to.valueAsNumber - jstOffset(),
        };
    try {
      resolveRange(selection, Date.now());
    } catch {
      setError(
        amount
          ? "期間に指定できる正の整数を入力してください。"
          : "開始を終了より前に、終了を現在以前に設定してください。",
      );
      return;
    }
    apply(selection);
  }

  return (
    <>
      <div className="time-title">
        <Dialog.Title>集計期間</Dialog.Title>
        <Dialog.Description>{zoneName()}</Dialog.Description>
        <Dialog.Close aria-label="閉じる">
          <X size={16} />
        </Dialog.Close>
      </div>
      <div className="time-presets">
        {presets.map((minutes) => (
          <button
            key={minutes}
            aria-pressed={range.minutes === minutes}
            onClick={() => apply({ minutes })}
          >
            直近{duration(minutes)}
          </button>
        ))}
      </div>
      <form
        className="time-duration"
        onSubmit={submit}
        onChange={() => setError("")}
      >
        直近
        <input
          aria-label="期間の長さ"
          type="number"
          name="amount"
          required
          min="1"
          defaultValue={minutes / unit}
        />
        <select name="scale" aria-label="期間の単位" defaultValue={unit}>
          {units.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <button type="submit" aria-label="直近の期間を適用">
          適用
        </button>
      </form>
      <form
        className="time-dates"
        onSubmit={submit}
        onChange={() => setError("")}
      >
        <label>
          開始
          <input
            type="datetime-local"
            name="from"
            required
            step="any"
            defaultValue={jst(initial.from)}
          />
        </label>
        <label>
          終了
          <input
            type="datetime-local"
            name="to"
            required
            step="any"
            defaultValue={jst(initial.to)}
          />
        </label>
        <button type="submit">指定した期間を適用</button>
      </form>
      {error && <p role="alert">{error}</p>}
    </>
  );
}

export function TimeWindow({ range, onRange }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef(null);
  const rolling = "minutes" in range;
  const label = rangeLabel(range);

  function shift(direction) {
    const next = shiftRange(range, direction, Date.now());
    if (next) onRange(next);
  }

  return (
      <div className="time-window" role="group" aria-label="集計期間">
        <button
          disabled={!shiftRange(range, -1, Date.now())}
          aria-label="前の期間"
          title="前の期間"
          onClick={() => shift(-1)}
        >
          <ChevronLeft size={16} />
        </button>
        <Dialog.Root open={open} onOpenChange={setOpen} modal={false}>
          <Dialog.Trigger
            ref={trigger}
            className="time-trigger"
            aria-label={label}
            title={label}
          >
            <Clock3 size={15} />
            <span className={rolling ? "" : "time-full"}>{label}</span>
            {!rolling && (
              <span className="time-short">
                {jst(range.from).slice(5, 16).replace("T", " ")}
                <br />
                {jst(range.to).slice(5, 16).replace("T", " ")}
              </span>
            )}
            <ChevronDown size={14} />
          </Dialog.Trigger>
          <Dialog.Content
            className="time-picker"
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              event.currentTarget.querySelector("button")?.focus({ preventScroll: true });
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              trigger.current?.focus({ preventScroll: true });
            }}
            onKeyDown={(e) => {
              if (e.key === "/") e.stopPropagation();
            }}
          >
            <RangePicker
              range={range}
              apply={(next) => {
                setOpen(false);
                onRange(next);
              }}
            />
          </Dialog.Content>
        </Dialog.Root>
        <button
          disabled={rolling}
          aria-label="次の期間"
          title={rolling ? "最新の期間を表示中" : "次の期間"}
          onClick={() => shift(1)}
        >
          <ChevronRight size={16} />
        </button>
        {!rolling && (
          <button
            title="現在までの同じ長さの期間"
            onClick={() => shift(0)}
          >
            現在
          </button>
        )}
      </div>
  );
}

export function RefreshControls({ interval, onInterval, refresh, status, choices }) {
  return (
      <div className="time-refresh" role="group" aria-label="更新">
        <button
          disabled={status === "loading"}
          aria-label="今すぐ更新"
          title="今すぐ更新"
          onClick={refresh}
        >
          <RefreshCw className={status === "loading" ? "spin" : ""} size={15} />
        </button>
        <label className="ctx-select">
          <span>自動更新</span>
          <select
            aria-label="自動更新の間隔"
            title={interval === liveMode ? liveHint : "自動更新の間隔"}
            value={interval}
            onChange={(event) => onInterval(parseRefreshChoice(event.target.value))}
          >
            {choices.map((value) => (
              <option key={value} value={value}>
                {refreshLabel(value)}
              </option>
            ))}
          </select>
        </label>
      </div>
  );
}
