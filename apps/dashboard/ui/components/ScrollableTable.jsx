import { useLayoutEffect, useRef, useState } from "react";

export default function ScrollableTable({ children }) {
  const viewport = useRef(null);
  const [overflow, setOverflow] = useState(false);
  useLayoutEffect(() => {
    const node = viewport.current;
    const measure = () => setOverflow(node.scrollWidth > node.clientWidth);
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    observer.observe(node.firstElementChild);
    measure();
    return () => observer.disconnect();
  }, []);

  return (
    <div className="table-region">
      <div ref={viewport} className="table-wrap" data-overflow={overflow || undefined}>
        {children}
      </div>
    </div>
  );
}
