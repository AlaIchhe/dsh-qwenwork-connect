import { useCallback, useLayoutEffect, useRef } from 'react';

export interface AbortableActions {
  /** Create a signal aborted automatically when the owning component unmounts. */
  readonly nextSignal: () => { readonly signal: AbortSignal; readonly release: () => void };
  readonly isMounted: () => boolean;
}

/**
 * Tracks all in-flight AbortControllers for a mounted component (or site panel)
 * and aborts them synchronously on unmount so stale requests never mutate state.
 */
export function useAbortableActions(): AbortableActions {
  const controllersRef = useRef<Set<AbortController>>(new Set());
  const mountedRef = useRef(true);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const controller of controllersRef.current) {
        controller.abort();
      }
      controllersRef.current.clear();
    };
  }, []);

  const nextSignal = useCallback(() => {
    const controller = new AbortController();
    controllersRef.current.add(controller);
    const release = () => {
      controllersRef.current.delete(controller);
    };
    return { signal: controller.signal, release };
  }, []);

  const isMounted = useCallback(() => mountedRef.current, []);

  return { nextSignal, isMounted };
}
