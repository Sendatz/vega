import { useLayoutEffect, useRef } from "react";

export function useLoadingHeight(loading) {
  const ref = useRef(null);
  const height = useRef(0);
  useLayoutEffect(() => {
    const node = ref.current;
    if (loading || !node) return;
    const measure = () => { height.current = node.offsetHeight; };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [loading]);
  return { ref, style: loading && height.current ? { minHeight: height.current } : undefined };
}
