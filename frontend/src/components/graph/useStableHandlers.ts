import { useLayoutEffect, useRef, useState } from "react";

/**
 * Handlers that keep their identity across renders but always run the newest
 * version, so that passing them down does not redraw memoized components.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useStableHandlers<T extends { [K in keyof T]: (...args: any[]) => void }>(handlers: T): T {
  const latest = useRef(handlers);
  useLayoutEffect(() => {
    latest.current = handlers;
  });
  const [stable] = useState(
    () =>
      Object.fromEntries(
        Object.keys(handlers).map((key) => [
          key,
          (...args: unknown[]) => latest.current[key as keyof T](...args),
        ])
      ) as T
  );
  return stable;
}
