"use client";

import { type CSSProperties, useCallback, useEffect, useRef, useState } from "react";

import { cn } from "@/lib/utils";

const KEY = "th.casesSidebarWidth";
export const SIDEBAR_DEFAULT = 280;
const MIN = 220;
const MAX = 640;
const STEP = 16;

/** Never wider than 60% of the window, so the cases keep room. */
function clamp(width: number) {
  const max = typeof window === "undefined" ? MAX : Math.min(MAX, Math.round(window.innerWidth * 0.6));
  return Math.round(Math.max(MIN, Math.min(max, width)));
}

/** The cases sidebar's width, remembered per browser (storage may be unavailable). */
export function useSidebarWidth() {
  const [width, setWidthState] = useState(SIDEBAR_DEFAULT);
  useEffect(() => {
    try {
      const saved = Number(localStorage.getItem(KEY));
      if (saved) setWidthState(clamp(saved));
    } catch {
      // ignore
    }
  }, []);
  const setWidth = useCallback((w: number) => {
    const next = clamp(w);
    setWidthState(next);
    try {
      if (next === SIDEBAR_DEFAULT) localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, String(next));
    } catch {
      // ignore
    }
  }, []);
  return [width, setWidth] as const;
}

/** Grid style for the sidebar and the content; the handle moves `--sidebar-w` itself while dragging.
 * Pair it with `sidebarGridClass`: below `lg` there is no sidebar column (the sections open in a drawer). */
export const sidebarGrid = (width: number) => ({ "--sidebar-w": `${width}px` }) as CSSProperties;
export const sidebarGridClass = "grid grid-cols-1 lg:grid-cols-[var(--sidebar-w)_minmax(0,1fr)]";

/** Drag handle on the sidebar's right edge: drag, arrow keys, double-click to reset.
 * While dragging it only sets `--sidebar-w` on the grid (no React render per frame); the width is saved on release. */
export function SidebarResizeHandle({ width, onResize }: { width: number; onResize: (w: number) => void }) {
  const drag = useRef<{ x: number; w: number; grid: HTMLElement | null } | null>(null);
  const [dragging, setDragging] = useState(false);
  // Keep the resize cursor and stop text selection while the pointer is anywhere on the page.
  useEffect(() => {
    if (!dragging) return;
    const body = document.body.style;
    body.cursor = "col-resize";
    body.userSelect = "none";
    return () => {
      body.cursor = "";
      body.userSelect = "";
    };
  }, [dragging]);

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize sections panel"
      aria-valuenow={width}
      aria-valuemin={MIN}
      aria-valuemax={MAX}
      tabIndex={0}
      title="Drag to resize · double-click to reset"
      className={cn(
        "group/resize absolute inset-y-0 -right-1.5 z-10 w-3 cursor-col-resize touch-none outline-none",
        "after:absolute after:inset-y-0 after:left-1/2 after:w-0.5 after:-translate-x-1/2 after:transition-colors",
        "hover:after:bg-primary/40 focus-visible:after:bg-primary",
        dragging && "after:bg-primary",
      )}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX, w: width, grid: e.currentTarget.parentElement?.parentElement ?? null };
        setDragging(true);
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (d?.grid) d.grid.style.setProperty("--sidebar-w", `${clamp(d.w + e.clientX - d.x)}px`);
      }}
      onPointerUp={(e) => {
        if (!drag.current) return;
        onResize(drag.current.w + e.clientX - drag.current.x);
        drag.current = null;
        setDragging(false);
      }}
      onPointerCancel={() => {
        drag.current?.grid?.style.setProperty("--sidebar-w", `${width}px`);
        drag.current = null;
        setDragging(false);
      }}
      onDoubleClick={() => onResize(SIDEBAR_DEFAULT)}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") onResize(width - STEP);
        else if (e.key === "ArrowRight") onResize(width + STEP);
        else if (e.key === "Home") onResize(SIDEBAR_DEFAULT);
        else return;
        e.preventDefault();
      }}
    />
  );
}
