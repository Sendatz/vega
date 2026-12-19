import { stat } from "node:fs/promises";

export const evidenceStamp = (path) => stat(path, { bigint: true }).then(
  ({ dev, ino, size, mtimeNs, ctimeNs }) => [dev, ino, size, mtimeNs, ctimeNs].join(":"),
  () => "-",
);

const invalidation = "event: invalidate\ndata: {}\n\n";

export function liveEvents(readStamp, { pollMs = 1000, heartbeatMs = 15000 } = {}) {
  const clients = new Set();
  let stop;

  function start() {
    let active = true;
    let timer;
    let previous;
    let heartbeat = Date.now();
    async function poll() {
      const stamp = await Promise.resolve().then(readStamp).catch(() => previous);
      if (!active) return;
      const changed = stamp !== previous;
      const now = Date.now();
      if (changed || now - heartbeat >= heartbeatMs) {
        const frame = changed ? invalidation : ": keepalive\n\n";
        for (const client of clients) {
          if (client.writableNeedDrain) client.destroy();
          else client.write(frame);
        }
        heartbeat = now;
      }
      previous = stamp;
      if (active) {
        timer = setTimeout(poll, pollMs);
        timer.unref();
      }
    }
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }

  return function subscribe(res) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "X-Accel-Buffering": "no",
    });
    res.write("retry: 5000\n\n");
    clients.add(res);
    res.once("close", () => {
      clients.delete(res);
      if (clients.size === 0) {
        stop();
        stop = undefined;
      }
    });
    stop ??= start();
  };
}
