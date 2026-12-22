import { createContext, useContext, useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, GripVertical, ListRestart, Pencil } from "lucide-react";
import { readObject, writeObject } from "../storage.js";
import "./card-layout.css";

const CardPlacement = createContext(null);
const gridSelector = ".live-board, .kpi-grid, .chart-grid, .compare-grid";

function visibleTop() {
  const chrome = document.querySelector(".context-bar")?.getBoundingClientRect().bottom ?? 0;
  const nav = document.querySelector(".analytics-nav")?.getBoundingClientRect();
  return nav && nav.top <= chrome + 12 ? Math.max(chrome, nav.bottom) : Math.max(0, chrome);
}

export function CardLayoutContent({ children }) {
  return <CardPlacement.Provider value={null}>{children}</CardPlacement.Provider>;
}

export function CardTitle({ as: Tag = "span", children, className, grip = true, ...props }) {
  const card = useContext(CardPlacement);
  return <>
    <Tag {...props} className={card ? [className, "card-move-title"].filter(Boolean).join(" ") : className}
      onPointerDown={card && ((event) => event.pointerType === "mouse" && card.start(event))}>{children}</Tag>
    {grip && <CardGrip />}
  </>;
}

export function CardGrip() {
  const card = useContext(CardPlacement);
  if (!card) return null;
  return <button className="card-move-grip" type="button" data-layout-card={card.id}
    aria-label={card.name + "を移動"} aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight"
    onPointerDown={card.start} onKeyDown={(event) => {
      const offset = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[event.key];
      if (!offset) return;
      event.preventDefault();
      card.step(offset, event.currentTarget);
    }}><GripVertical size={16} aria-hidden="true" /></button>;
}

export function useCardLayout(screen, groups) {
  const key = "vega.card-layout.v1." + screen;
  const [saved, setSaved] = useState(() => readObject(key));
  const drag = useRef(null);
  const clickGuard = useRef(null);
  const focus = useRef(null);
  const status = useRef(null);
  useLayoutEffect(() => () => {
    drag.current?.abort();
    clickGuard.current?.abort();
  }, []);
  useLayoutEffect(() => {
    const button = focus.current;
    if (!button) return;
    focus.current = null;
    button.focus({ preventScroll: true });
    const box = button.getBoundingClientRect();
    const top = visibleTop() + 8;
    const bottom = innerHeight - 8;
    const delta = box.top < top ? box.top - top : Math.max(0, box.bottom - bottom);
    if (delta) window.scrollBy({ top: delta, behavior: "instant" });
  });

  const order = (group) => {
    const defaults = Object.keys(groups[group].cards);
    const stored = Array.isArray(saved[group]) ? saved[group] : [];
    return [...new Set([...stored.filter((id) => defaults.includes(id)), ...defaults])];
  };
  function move(group, from, to) {
    const ids = order(group);
    if (from === to || !ids.includes(from) || !ids.includes(to)) return;
    const index = ids.indexOf(to);
    ids.splice(ids.indexOf(from), 1);
    ids.splice(index, 0, from);
    const next = { ...saved, [group]: ids };
    setSaved(next);
    writeObject(key, next);
    if (status.current) status.current.textContent = groups[group].cards[from] + "を" + (index + 1) + "番目に移動しました";
  }

  function start(event, group, id, ids, name) {
    if (!event.isPrimary || event.button !== 0 || drag.current) return;
    const handle = event.currentTarget;
    const grid = handle.closest(gridSelector);
    if (!grid) return;
    const source = [...grid.children].find((card) => card.contains(handle));
    const pointer = event.pointerId;
    const session = new AbortController();
    const options = { signal: session.signal };
    const origin = { x: event.clientX, y: event.clientY };
    let point = origin;
    let chip;
    let marker;
    let frame;
    let destination;

    function hitTest() {
      const hit = document.elementFromPoint(point.x, point.y);
      const card = [...grid.children].find((child) => child.contains(hit));
      const target = card?.querySelector("[data-layout-card]")?.dataset.layoutCard;
      destination = target !== id && ids.includes(target) ? target : undefined;
      marker.hidden = !destination;
      if (!destination) return;
      const box = card.getBoundingClientRect();
      const from = source.getBoundingClientRect();
      const after = ids.indexOf(id) < ids.indexOf(destination);
      const across = Math.min(from.bottom, box.bottom) - Math.max(from.top, box.top) > 1
        && (from.right <= box.left + 1 || box.right <= from.left + 1);
      Object.assign(marker.style, across ? {
        left: (after ? box.right : box.left) + "px", top: box.top + "px", width: "3px", height: box.height + "px",
      } : {
        left: box.left + "px", top: (after ? box.bottom : box.top) + "px", width: box.width + "px", height: "3px",
      });
    }

    function tick() {
      if (!source.isConnected) return session.abort();
      const top = visibleTop();
      const bottom = window.innerHeight;
      if (point.x >= 0 && point.x < innerWidth && point.y >= 0 && point.y < bottom) {
        const speed = Math.min(24, Math.max(0, (point.y - bottom + 56) / 2))
          - Math.min(24, Math.max(0, (top + 56 - point.y) / 2));
        if (speed) window.scrollBy({ top: speed, behavior: "instant" });
      }
      hitTest();
      frame = requestAnimationFrame(tick);
    }

    function update(input) {
      point = { x: input.clientX, y: input.clientY };
      if (!chip) {
        if (Math.hypot(point.x - origin.x, point.y - origin.y) < 7) return;
        const guard = new AbortController();
        clickGuard.current = guard;
        window.addEventListener("pointerdown", () => guard.abort(), { capture: true, once: true, signal: guard.signal });
        window.addEventListener("click", (click) => {
          if (!click.detail) return;
          click.preventDefault();
          click.stopPropagation();
          guard.abort();
        }, { capture: true, signal: guard.signal });
        chip = document.createElement("div");
        chip.className = "card-move-chip";
        chip.textContent = name;
        marker = document.createElement("div");
        marker.className = "card-move-marker";
        for (const indicator of [chip, marker]) indicator.setAttribute("aria-hidden", "true");
        document.body.append(marker, chip);
        source.dataset.cardMoving = "";
        frame = requestAnimationFrame(tick);
      }
      chip.style.left = Math.max(4, Math.min(point.x + 12, innerWidth - chip.offsetWidth - 4)) + "px";
      chip.style.top = Math.max(4, Math.min(point.y + 12, innerHeight - chip.offsetHeight - 4)) + "px";
      hitTest();
    }

    session.signal.addEventListener("abort", () => {
      drag.current = null;
      cancelAnimationFrame(frame);
      chip?.remove();
      marker?.remove();
      delete source.dataset.cardMoving;
      if (handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer);
    });
    drag.current = session;
    handle.setPointerCapture(pointer);
    handle.addEventListener("lostpointercapture", () => session.abort(), options);
    window.addEventListener("pointercancel", (input) => {
      if (input.pointerId === pointer) session.abort();
    }, options);
    window.addEventListener("dragstart", (input) => input.preventDefault(), options);
    window.addEventListener("blur", () => session.abort(), options);
    window.addEventListener("keydown", (input) => {
      if (input.key !== "Escape") return;
      input.preventDefault();
      session.abort();
    }, options);
    window.addEventListener("pointermove", (input) => {
      if (input.pointerId === pointer) update(input);
    }, options);
    window.addEventListener("pointerup", (input) => {
      if (input.pointerId !== pointer) return;
      if (chip && source.isConnected) update(input);
      else destination = undefined;
      session.abort();
      if (destination) move(group, id, destination);
    }, options);
  }

  return {
    groups,
    order,
    move,
    status: <span ref={status} className="sr-only" role="status" />,
    cards(group, cards) {
      const ids = order(group);
      return ids.map((id, index) => {
        const name = groups[group].cards[id];
        return <CardPlacement.Provider key={id} value={{
          id, name,
          start: (event) => start(event, group, id, ids, name),
          step(offset, button) {
            const to = ids[index + offset];
            if (!to || drag.current) return;
            focus.current = button;
            move(group, id, to);
          },
        }}>{cards[id]}</CardPlacement.Provider>;
      });
    },
    reset() {
      setSaved({});
      writeObject(key, {});
    },
  };
}

export function CardLayoutEditor({ layout }) {
  const titleId = useId();
  const hintId = useId();
  const dialog = useRef(null);
  const trigger = useRef(null);
  const drag = useRef(null);
  const pendingFocus = useRef(null);
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState(null);
  const [message, setMessage] = useState("");

  useLayoutEffect(() => {
    if (open) dialog.current.showModal();
  }, [open]);

  useLayoutEffect(() => {
    pendingFocus.current?.focus();
    pendingFocus.current = null;
  });

  function move(group, from, to, button) {
    if (!to || from === to) return;
    pendingFocus.current = button;
    const { cards } = layout.groups[group];
    setMessage(cards[from] + "を" + (layout.order(group).indexOf(to) + 1) + "番目に移動しました");
    layout.move(group, from, to);
  }

  function clearDrag() {
    drag.current = null;
    setTarget(null);
  }

  return (
    <>
      {layout.status}
      <button className="layout-trigger" type="button" ref={trigger} aria-label="配置を編集" aria-haspopup="dialog" onClick={() => {
        setMessage("");
        setOpen(true);
      }}><Pencil size={14} aria-hidden="true" /><span>配置を編集</span></button>
      {open && <dialog className="layout-dialog" ref={dialog} aria-labelledby={titleId} aria-describedby={hintId} onClose={() => {
        clearDrag();
        setOpen(false);
        trigger.current?.focus();
      }}>
        <header>
          <h2 id={titleId}>カードの配置</h2>
          <button type="button" autoFocus onClick={() => dialog.current.close()}>完了</button>
        </header>
        <div className="layout-scroll">
          <p id={hintId}>ハンドルをドラッグするか、上下ボタンで移動できます。配置はこのブラウザーに保存されます。</p>
          {Object.entries(layout.groups).map(([group, { title, cards }]) => {
            const ids = layout.order(group);
            if (ids.length < 2) return null;
            return (
              <section key={group}>
                <h3>{title}</h3>
                <ol>
                  {ids.map((id, index) => (
                    <li key={id} data-drop-target={target?.group === group && target.id === id ? "" : undefined}
                      onDragOver={(event) => {
                        if (drag.current?.group !== group) return;
                        event.preventDefault();
                        event.dataTransfer.dropEffect = "move";
                        setTarget({ group, id });
                      }}
                      onDrop={(event) => {
                        if (drag.current?.group !== group) return;
                        event.preventDefault();
                        move(group, drag.current.id, id);
                        clearDrag();
                      }}>
                      <span className="layout-handle" aria-hidden="true" draggable
                        onDragStart={(event) => {
                          drag.current = { group, id };
                          event.dataTransfer.setData("text/plain", cards[id]);
                          event.dataTransfer.effectAllowed = "move";
                        }}
                        onDragEnd={clearDrag}><GripVertical size={18} /></span>
                      <span>{cards[id]}</span>
                      <button type="button" aria-label={cards[id] + "を上へ"} aria-disabled={index === 0}
                        onClick={(event) => move(group, id, ids[index - 1], event.currentTarget)}><ArrowUp size={17} aria-hidden="true" /></button>
                      <button type="button" aria-label={cards[id] + "を下へ"} aria-disabled={index === ids.length - 1}
                        onClick={(event) => move(group, id, ids[index + 1], event.currentTarget)}><ArrowDown size={17} aria-hidden="true" /></button>
                    </li>
                  ))}
                </ol>
              </section>
            );
          })}
        </div>
        <footer>
          <button type="button" onClick={() => {
            layout.reset();
            setMessage("配置を初期状態に戻しました");
          }}><ListRestart size={16} aria-hidden="true" />初期配置に戻す</button>
        </footer>
        <span className="sr-only" role="status">{message}</span>
      </dialog>}
    </>
  );
}
