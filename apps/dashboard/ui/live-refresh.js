export const liveMode = "live";
export const refreshSeconds = (choice) => choice === liveMode ? 60 : choice || 60;
export const parseRefreshChoice = (value) => value === liveMode ? liveMode : Number(value);
export const refreshLabel = (value) =>
  value === liveMode ? "ライブ" : value === 0 ? "オフ" : value >= 60 ? value / 60 + "分" : value + "秒";
export const liveHint = "ライブは表示中にローカルの変更を反映します。GitHub は通常の取得間隔で更新し、接続できない場合は1分ごとに確認します。";

export function startLiveRefresh(refresh) {
  let stream;
  let timer;
  let pending;

  function queueRefresh() {
    pending ??= setTimeout(() => {
      pending = undefined;
      refresh();
    }, 250);
  }

  function disconnect() {
    stream?.close();
    stream = undefined;
    clearInterval(timer);
    clearTimeout(pending);
    pending = undefined;
  }

  function visibilityChanged() {
    disconnect();
    if (document.hidden) return;
    queueRefresh();
    timer = setInterval(queueRefresh, refreshSeconds(liveMode) * 1000);
    if (typeof EventSource === "function") {
      stream = new EventSource("/api/v2/stream");
      stream.addEventListener("open", queueRefresh);
      stream.addEventListener("invalidate", queueRefresh);
    }
  }

  document.addEventListener("visibilitychange", visibilityChanged);
  visibilityChanged();
  return () => {
    document.removeEventListener("visibilitychange", visibilityChanged);
    disconnect();
  };
}
