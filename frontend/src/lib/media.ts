"use client";

import { useSyncExternalStore } from "react";

/** Whether a CSS media query matches; `fallback` on the server and before hydration. */
export function useMediaQuery(query: string, fallback = false) {
  return useSyncExternalStore(
    (onChange) => {
      const m = window.matchMedia(query);
      m.addEventListener("change", onChange);
      return () => m.removeEventListener("change", onChange);
    },
    () => window.matchMedia(query).matches,
    () => fallback,
  );
}

/** Tailwind's `lg` breakpoint: wide enough for side panels next to the content. */
export const WIDE = "(min-width: 1024px)";
