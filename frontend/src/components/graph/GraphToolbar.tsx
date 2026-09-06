import {
  ChevronDown,
  Eye,
  EyeOff,
  LayoutGrid,
  Maximize2,
  MoreVertical,
  Minimize2,
  Minus,
  Plus,
  Scissors,
} from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import type { GraphLayoutMode } from "../../types";

const layoutLabelMap: Record<GraphLayoutMode, string> = {
  smart: "Manual",
  horizontal: "Horizontal",
  vertical: "Vertical",
  radial: "Radial",
  planning: "Planning",
};

const selectableLayoutModes: GraphLayoutMode[] = [
  "horizontal",
  "vertical",
  "radial",
  "planning",
];

interface GraphToolbarProps {
  showPanel: boolean;
  isCutMode: boolean;
  isFullscreen: boolean;
  layoutMode: GraphLayoutMode;
  onTogglePanel: () => void;
  onToggleCutMode: () => void;
  onToggleFullscreen: () => void;
  onApplyLayout: (mode: GraphLayoutMode) => void;
  onZoomOut: () => void;
  onZoomIn: () => void;
  onQuickAdd?: () => void;
}

function GraphToolbar({
  showPanel,
  isCutMode,
  isFullscreen,
  layoutMode,
  onTogglePanel,
  onToggleCutMode,
  onToggleFullscreen,
  onApplyLayout,
  onZoomOut,
  onZoomIn,
  onQuickAdd,
}: GraphToolbarProps) {
  const [isLayoutMenuOpen, setIsLayoutMenuOpen] = useState(false);
  const layoutMenuRef = useRef<HTMLDivElement>(null);
  // Below `sm`, the always-visible button column (layout + quick-add + panel
  // toggle + cut mode + fullscreen + zoom) can stack tall enough to cover a
  // meaningful fraction of a phone screen. Fold the secondary actions
  // (legend toggle, cut mode, zoom) behind one "more" popover there instead.
  const [isMoreMenuOpen, setIsMoreMenuOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isLayoutMenuOpen && !isMoreMenuOpen) return;

    // 'click' (not 'pointerdown') so a tap ON a menu item always finishes its
    // own onClick first — pointerdown fires before click, so using it here
    // risked this outside-close effect and the item's own tap resolving in
    // an order that could vary by browser/touch stack.
    const onOutsideClick = (event: MouseEvent) => {
      if (isLayoutMenuOpen && !layoutMenuRef.current?.contains(event.target as Node)) {
        setIsLayoutMenuOpen(false);
      }
      if (isMoreMenuOpen && !moreMenuRef.current?.contains(event.target as Node)) {
        setIsMoreMenuOpen(false);
      }
    };

    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setIsLayoutMenuOpen(false);
        setIsMoreMenuOpen(false);
      }
    };

    window.addEventListener("click", onOutsideClick);
    window.addEventListener("keydown", onEscape);
    return () => {
      window.removeEventListener("click", onOutsideClick);
      window.removeEventListener("keydown", onEscape);
    };
  }, [isLayoutMenuOpen, isMoreMenuOpen]);

  const buttonClassName =
    "pointer-events-auto flex h-9 w-9 items-center justify-center rounded-xl border border-slate-200 bg-white/80 shadow-md backdrop-blur-sm transition-all duration-150 hover:bg-white hover:shadow-lg dark:border-slate-700 dark:bg-slate-900/80 dark:hover:bg-slate-800 sm:h-8 sm:w-8 touch-manipulation";

  return (
    // pointer-events-none here, restored to pointer-events-auto on each
    // interactive child below: this wrapper's bounding box (gaps between
    // buttons included) used to silently absorb every touch inside it, even
    // where nothing was drawn — blocking any node that scrolled underneath
    // this floating overlay from ever being reachable. Now only the actual
    // buttons/menus block touches; the empty space between them passes
    // through to whatever node is behind it.
    <div
      className={`pointer-events-none absolute right-4 z-30 flex flex-col items-end gap-2 sm:flex-row sm:items-center ${
        isFullscreen ? "top-8" : "top-3"
      }`}
    >
      <div ref={layoutMenuRef} className="pointer-events-auto relative">
        <button
          type="button"
          onClick={() => setIsLayoutMenuOpen((value) => !value)}
          aria-label="Current auto layout"
          aria-haspopup="menu"
          aria-expanded={isLayoutMenuOpen}
          className="flex h-9 items-center gap-2 rounded-xl border border-slate-200 bg-white/85 px-2.5 shadow-md backdrop-blur-sm transition-all duration-150 hover:bg-white hover:shadow-lg focus-visible:border-indigo-300 focus-visible:ring-2 focus-visible:ring-indigo-200/70 dark:border-slate-700 dark:bg-slate-900/85 dark:hover:bg-slate-800 dark:focus-visible:border-indigo-500/60 dark:focus-visible:ring-indigo-500/25 sm:h-8 touch-manipulation"
        >
          <LayoutGrid size={12} className="text-indigo-500" />
          <span className="min-w-[72px] text-left text-[11px] font-medium text-slate-700 dark:text-slate-100">
            {layoutLabelMap[layoutMode]}
          </span>
          <ChevronDown
            size={14}
            className={`text-slate-500 transition-transform duration-150 dark:text-slate-300 ${
              isLayoutMenuOpen ? "rotate-180" : "rotate-0"
            }`}
          />
        </button>

        {isLayoutMenuOpen && (
          <div
            role="menu"
            className="absolute left-0 top-[calc(100%+0.35rem)] z-40 min-w-full overflow-hidden rounded-xl border border-slate-200 bg-white/98 p-1 shadow-xl backdrop-blur-md dark:border-slate-700 dark:bg-slate-900/95"
          >
            {selectableLayoutModes.map((mode) => {
              const isActive = mode === layoutMode;
              return (
                <button
                  key={mode}
                  type="button"
                  role="menuitemradio"
                  aria-checked={isActive}
                  onClick={() => {
                    onApplyLayout(mode);
                    setIsLayoutMenuOpen(false);
                  }}
                  className={`flex w-full items-center rounded-lg px-2.5 py-1.5 text-left text-[12px] font-medium transition-colors touch-manipulation ${
                    isActive
                      ? "bg-indigo-500 text-white"
                      : "text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
                  }`}
                >
                  {layoutLabelMap[mode]}
                </button>
              );
            })}
          </div>
        )}
      </div>
      {onQuickAdd && (
        <button
          onClick={onQuickAdd}
          title="Quick add task"
          aria-label="Quick add task"
          className={buttonClassName}
        >
          <Plus size={14} className="text-slate-600 dark:text-slate-300" />
        </button>
      )}
      {/* Secondary actions (legend toggle, cut mode, zoom) stay inline at
          sm+ but fold behind a "more" popover on phones so the always-visible
          column doesn't stack tall enough to cover the canvas. */}
      <div className="hidden sm:contents">
        <button
          onClick={onTogglePanel}
          title={showPanel ? "Hide controls" : "Show controls"}
          aria-label={showPanel ? "Hide graph controls" : "Show graph controls"}
          aria-pressed={showPanel}
          className={buttonClassName}
        >
          {showPanel ? (
            <EyeOff size={14} className="text-slate-600 dark:text-slate-300" />
          ) : (
            <Eye size={14} className="text-slate-600 dark:text-slate-300" />
          )}
        </button>
        <button
          onClick={onToggleCutMode}
          title={isCutMode ? "Exit cut mode" : "Cut edges"}
          aria-label={isCutMode ? "Exit cut mode" : "Enter cut mode"}
          aria-pressed={isCutMode}
          className={`pointer-events-auto flex h-9 w-9 items-center justify-center rounded-xl border shadow-md backdrop-blur-sm transition-all duration-150 hover:shadow-lg sm:h-8 sm:w-8 touch-manipulation ${
            isCutMode
              ? "bg-rose-500 text-white border-rose-400"
              : "bg-white/80 dark:bg-slate-900/80 border-slate-200 dark:border-slate-700 hover:bg-white dark:hover:bg-slate-800"
          }`}
        >
          <Scissors size={14} className={isCutMode ? "text-white" : "text-slate-600 dark:text-slate-300"} />
        </button>
        {isFullscreen && (
          <>
            <button onClick={onZoomOut} title="Zoom out" className={buttonClassName}>
              <span className="sr-only">Zoom out</span>
              <Minus size={14} className="text-slate-600 dark:text-slate-300" />
            </button>
            <button onClick={onZoomIn} title="Zoom in" className={buttonClassName}>
              <span className="sr-only">Zoom in</span>
              <Plus size={14} className="text-slate-600 dark:text-slate-300" />
            </button>
          </>
        )}
      </div>

      <button
        onClick={onToggleFullscreen}
        title={isFullscreen ? "Exit fullscreen" : "Open fullscreen"}
        aria-label={isFullscreen ? "Exit graph fullscreen" : "Open graph fullscreen"}
        className={buttonClassName}
      >
        {isFullscreen ? (
          <Minimize2 size={14} className="text-slate-600 dark:text-slate-300" />
        ) : (
          <Maximize2 size={14} className="text-slate-600 dark:text-slate-300" />
        )}
      </button>

      <div ref={moreMenuRef} className="pointer-events-auto relative sm:hidden">
        <button
          type="button"
          onClick={() => setIsMoreMenuOpen((value) => !value)}
          title="More graph controls"
          aria-label="More graph controls"
          aria-haspopup="menu"
          aria-expanded={isMoreMenuOpen}
          className={buttonClassName}
        >
          <MoreVertical size={14} className="text-slate-600 dark:text-slate-300" />
        </button>
        {isMoreMenuOpen && (
          <div
            role="menu"
            className="absolute right-0 top-[calc(100%+0.35rem)] z-40 min-w-[9.5rem] overflow-hidden rounded-xl border border-slate-200 bg-white/98 p-1 shadow-xl backdrop-blur-md dark:border-slate-700 dark:bg-slate-900/95"
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onTogglePanel();
                setIsMoreMenuOpen(false);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] font-medium text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800 touch-manipulation"
            >
              {showPanel ? <EyeOff size={14} /> : <Eye size={14} />}
              {showPanel ? "Hide controls" : "Show controls"}
            </button>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={isCutMode}
              onClick={() => {
                onToggleCutMode();
                setIsMoreMenuOpen(false);
              }}
              className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] font-medium touch-manipulation ${
                isCutMode
                  ? "bg-rose-500 text-white"
                  : "text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
              }`}
            >
              <Scissors size={14} />
              {isCutMode ? "Exit cut mode" : "Cut edges"}
            </button>
            {isFullscreen && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onZoomOut();
                    setIsMoreMenuOpen(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] font-medium text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800 touch-manipulation"
                >
                  <Minus size={14} />
                  Zoom out
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onZoomIn();
                    setIsMoreMenuOpen(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] font-medium text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800 touch-manipulation"
                >
                  <Plus size={14} />
                  Zoom in
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export default memo(GraphToolbar);
