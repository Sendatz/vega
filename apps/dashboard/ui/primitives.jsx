import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";

const focusable = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

export function focusablesIn(node) {
  return node ? [...node.querySelectorAll(focusable)].filter((el) => el.getClientRects().length > 0) : [];
}

export function menuKeys(event) {
  const items = [...event.currentTarget.querySelectorAll('[role="menuitem"]:not(:disabled)')];
  const index = items.indexOf(document.activeElement);
  const go = (i) => {
    event.preventDefault();
    items[(i + items.length) % items.length]?.focus();
  };
  if (event.key === "ArrowDown") go(index + 1);
  else if (event.key === "ArrowUp") go(index - 1);
  else if (event.key === "Home") go(0);
  else if (event.key === "End") go(items.length - 1);
}

export function Popover({ trigger, label, children, align = "end", className = "", triggerClass = "", panelClass = "", open: controlled, onOpenChange, triggerProps = {}, menu = false }) {
  const [inner, setInner] = useState(false);
  const open = controlled ?? inner;
  const root = useRef(null);
  const panel = useRef(null);
  const button = useRef(null);
  const id = useId();
  const set = (value, { restore = false } = {}) => {
    setInner(value);
    onOpenChange?.(value);
    if (!value && restore) button.current?.focus();
  };
  useEffect(() => {
    if (!open) return undefined;
    const first = menu ? panel.current?.querySelector('[role="menuitem"]') : focusablesIn(panel.current)[0];
    (first ?? panel.current)?.focus({ preventScroll: true });
    const pointer = (event) => {
      if (!root.current?.contains(event.target)) set(false);
    };
    const key = (event) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        set(false, { restore: true });
      }
    };
    const leave = (event) => {
      if (event.relatedTarget && !root.current?.contains(event.relatedTarget)) set(false);
    };
    const node = root.current;
    document.addEventListener("pointerdown", pointer);
    document.addEventListener("keydown", key);
    node?.addEventListener("focusout", leave);
    return () => {
      document.removeEventListener("pointerdown", pointer);
      document.removeEventListener("keydown", key);
      node?.removeEventListener("focusout", leave);
    };
  }, [open]);
  useLayoutEffect(() => {
    const node = panel.current;
    if (!open || !node) return undefined;
    const fit = () => {
      node.style.translate = "";
      const rect = node.getBoundingClientRect();
      const right = document.documentElement.clientWidth - 8;
      const shift = Math.max(rect.right > right ? right - rect.right : 0, 8 - rect.left);
      if (shift) node.style.translate = shift + "px 0";
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [open]);
  const close = () => set(false, { restore: true });
  return (
    <div className={"popover " + className} ref={root}>
      <button
        ref={button}
        type="button"
        className={triggerClass}
        aria-haspopup={menu ? "menu" : "dialog"}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => set(!open)}
        {...triggerProps}
      >
        {trigger}
      </button>
      {open && (
        <div
          id={id}
          ref={panel}
          tabIndex={-1}
          {...(menu ? { role: "menu", "aria-label": label, onKeyDown: menuKeys } : { role: "dialog", "aria-label": label })}
          className={"popover-panel " + align + " " + panelClass}
        >
          {typeof children === "function" ? children(close) : children}
        </div>
      )}
    </div>
  );
}

export function Segmented({ value, options, onChange, label, className = "" }) {
  const group = useRef(null);
  const index = Math.max(0, options.findIndex(([key]) => key === value));
  function keys(event) {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    const target = step ? (index + step + options.length) % options.length : event.key === "Home" ? 0 : event.key === "End" ? options.length - 1 : null;
    if (target == null) return;
    event.preventDefault();
    onChange(options[target][0]);
    group.current?.querySelectorAll('[role="radio"]')[target]?.focus();
  }
  return (
    <div className={"segmented " + className} role="radiogroup" aria-label={label} ref={group} onKeyDown={keys}>
      {options.map(([key, text], i) => (
        <button
          type="button"
          key={key}
          role="radio"
          aria-checked={value === key}
          tabIndex={i === index ? 0 : -1}
          onClick={() => onChange(key)}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

export function Badge({ tone = "neutral", children, title }) {
  return (
    <span className={"badge " + tone} title={title}>
      {children}
    </span>
  );
}

export function Panel({ title, badge, actions, children, className = "", as: Tag = "section", headingLevel = 2, ...rest }) {
  const Heading = "h" + headingLevel;
  return (
    <Tag className={"panel " + className} {...rest}>
      {(title || actions || badge) && (
        <div className="panel-head">
          {title && <Heading>{title}</Heading>}
          {badge}
          <div className="panel-actions">{actions}</div>
        </div>
      )}
      {children}
    </Tag>
  );
}

export function Empty({ children }) {
  return <p className="empty-state">{children}</p>;
}
