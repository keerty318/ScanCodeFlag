"use client";

import { useSyncExternalStore } from "react";

const subscribe = () => () => undefined;

/**
 * False during server rendering and before hydration, true afterwards. Forms
 * that handle credentials keep their submit button disabled until then, so a
 * click before React takes over can't trigger a native form submission.
 */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
}
