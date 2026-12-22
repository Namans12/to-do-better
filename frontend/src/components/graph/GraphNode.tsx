import { memo, type PointerEvent as ReactPointerEvent } from "react";
import { Check, ChevronDown, ChevronUp, Zap } from "lucide-react";
import type { Todo } from "../../types";
import { NODE_W, type PortSide } from "./geometry";

const PORT_ORDER: PortSide[] = ["top", "left", "right", "bottom"];

export interface GraphNodeHandlers {
  onCardPointerDown: (event: ReactPointerEvent<HTMLDivElement>, todoId: string) => void;
  onPressEnd: () => void;
  onDragStart: (event: ReactPointerEvent, todoId: string) => void;
  onPortPointerDown: (event: ReactPointerEvent, todoId: string, side: PortSide) => void;
  onOpen: (todoId: string) => void;
  onToggle: (todoId: string) => void;
  onToggleDescription: (todoId: string) => void;
}

interface GraphNodeProps {
  todo: Todo;
  x: number;
  y: number;
  nodeHeight: number;
  isDragging: boolean;
  isTarget: boolean;
  isConnected: boolean;
  isNext: boolean;
  isExpanded: boolean;
  badgeNumber: number;
  activePort: PortSide | null;
  /** Space-separated, so that an unchanged card is recognised as unchanged. */
  hiddenPorts: string;
  topColor?: string;
  leftColor?: string;
  rightColor?: string;
  bottomColor?: string;
  handlers: GraphNodeHandlers;
}

/** One task card. Memoized: while one card is dragged, the others stay as they are. */
export default memo(function GraphNode({
  todo,
  x,
  y,
  nodeHeight,
  isDragging,
  isTarget,
  isConnected,
  isNext,
  isExpanded,
  badgeNumber,
  activePort,
  hiddenPorts,
  topColor,
  leftColor,
  rightColor,
  bottomColor,
  handlers,
}: GraphNodeProps) {
  const isCompleted = todo.is_completed === 1;
  const canConnect = !isCompleted;
  const hasDescription = Boolean(todo.description?.trim());
  const hidden = hiddenPorts.split(" ");
  const hidePort = (side: PortSide) => hidden.includes(side);
  const portColors = { top: topColor, left: leftColor, right: rightColor, bottom: bottomColor };
  const nodeLayer = isDragging
    ? 80
    : isExpanded
    ? 70
    : hidePort("right") || hidePort("bottom")
    ? 40
    : hidePort("left") || hidePort("top")
    ? 20
    : 10;

  return (
    <div
      data-todo-id={todo.id}
      className="absolute select-none"
      style={{
        left: x,
        top: y,
        width: NODE_W,
        height: nodeHeight,
        zIndex: nodeLayer,
        transition: isDragging ? "none" : "height 0.16s ease-out, box-shadow 0.14s ease-out",
      }}
    >
      {/* Glow ring when targeted */}
      {isTarget && (
        <div
          className="absolute -inset-3 rounded-2xl pointer-events-none"
          style={{
            background: "radial-gradient(ellipse, rgba(99,102,241,0.15) 0%, transparent 70%)",
            border: "2px solid rgba(99,102,241,0.4)",
            borderRadius: "16px",
            animation: "pulse 1.5s ease-in-out infinite",
            zIndex: -1,
          }}
        />
      )}

      {/* Card */}
      <div
        onPointerDown={(e) => handlers.onCardPointerDown(e, todo.id)}
        onPointerUp={handlers.onPressEnd}
        onPointerCancel={handlers.onPressEnd}
        onPointerLeave={handlers.onPressEnd}
        onDoubleClick={() => {
          if (!isDragging) {
            handlers.onOpen(todo.id);
          }
        }}
        className={`relative h-full rounded-xl border-2 transition-shadow duration-150 touch-none ${
          todo.high_priority === 1 ? "priority-warning" : ""
        } ${
          isDragging
            ? "shadow-2xl shadow-indigo-500/20 scale-[1.04]"
            : isTarget
            ? "shadow-xl shadow-indigo-400/30 scale-[1.02]"
            : "shadow-md hover:shadow-lg"
        } ${
          isCompleted
            ? isConnected
              ? "bg-emerald-50 dark:bg-emerald-950/20 border-emerald-500/70"
              : "bg-slate-50 dark:bg-slate-900/80 border-emerald-400/50 opacity-70"
            : isNext
            ? "bg-gradient-to-br from-indigo-50 to-white dark:from-indigo-950/50 dark:to-slate-800 border-indigo-500 ring-2 ring-indigo-400/20"
            : isConnected
            ? "bg-white dark:bg-slate-800 border-indigo-400/50"
            : "bg-white dark:bg-slate-800 border-slate-200 dark:border-slate-700"
        }`}
      >
        {/* Drag handle + toggle */}
        <div className="flex flex-col h-full">
          <div
            onPointerDown={(e) => handlers.onDragStart(e, todo.id)}
            className={`flex gap-2 px-3 py-2.5 cursor-grab active:cursor-grabbing touch-none transition-colors ${
              isExpanded
                ? "items-start rounded-t-[10px] hover:bg-slate-50 dark:hover:bg-slate-700/40"
                : "h-full items-center rounded-[10px]"
            }`}
          >
            <button
              onPointerDown={(e) => {
                e.preventDefault();
                e.stopPropagation();
              }}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                handlers.onToggle(todo.id);
              }}
              className={`mt-0.5 flex-shrink-0 w-4 h-4 rounded border-2 flex items-center justify-center transition-colors duration-150 ${
                isCompleted
                  ? "bg-emerald-500 border-emerald-500 text-white"
                  : "border-slate-300 dark:border-slate-600 hover:border-indigo-400"
              }`}
              title="Toggle completion"
            >
              {isCompleted && <Check size={9} strokeWidth={3} />}
            </button>
            <div className="min-w-0 flex-1">
              <p
                className={`text-[13px] font-medium leading-tight whitespace-pre-wrap break-words ${
                  isCompleted
                    ? "line-through text-slate-400 dark:text-slate-500"
                    : "text-slate-800 dark:text-slate-100"
                }`}
              >
                {todo.title}
              </p>
              {isNext && !isCompleted && (
                <span className="mt-1 inline-flex items-center gap-0.5 rounded-md bg-indigo-500/10 px-1.5 py-0.5 text-[9px] font-bold text-indigo-600 dark:text-indigo-400 animate-pulse">
                  <Zap size={8} /> NEXT
                </span>
              )}
            </div>
            <div className="flex flex-col items-end gap-1 self-start">
              {isCompleted && (
                <div className="mt-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-emerald-500 shadow-sm shadow-emerald-500/30">
                  <Check size={9} strokeWidth={3} className="text-white" />
                </div>
              )}
              {hasDescription && (
                <button
                  type="button"
                  onPointerDown={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                  }}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    handlers.onToggleDescription(todo.id);
                  }}
                  className="inline-flex h-5 w-5 items-center justify-center rounded-md border border-slate-200 bg-white/80 text-slate-500 transition-colors hover:border-indigo-300 hover:text-indigo-600 dark:border-slate-600 dark:bg-slate-800/80 dark:text-slate-300 dark:hover:border-indigo-500 dark:hover:text-indigo-400"
                  title={isExpanded ? "Hide description" : "Show description"}
                >
                  {isExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                </button>
              )}
            </div>
          </div>

          {isExpanded && hasDescription && (
            <div className="px-3 pb-3 pt-0">
              <div className="border-t border-slate-200/70 pl-6 pr-8 pt-3 dark:border-slate-700/70">
                <p className="text-[10px] leading-[1.35] whitespace-pre-line break-words text-slate-500 dark:text-slate-400">
                  {todo.description}
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Completed badge above own node boundary */}
        {isConnected && isCompleted && (
          <div
            className="absolute w-5 h-5 rounded-full text-white text-[9px] font-bold flex items-center justify-center shadow-sm pointer-events-none bg-emerald-500 shadow-emerald-500/30"
            style={{
              top: -10,
              right: hidePort("right") ? -3 : -10,
              zIndex: 60,
            }}
          >
            {badgeNumber}
          </div>
        )}

        {/* ── Ports ─────────────────────── */}
        {PORT_ORDER.map(
          (side) =>
            !hidePort(side) && (
              <Port
                key={side}
                side={side}
                canConnect={canConnect}
                isActive={activePort === side}
                onPointerDown={(e) => handlers.onPortPointerDown(e, todo.id, side)}
                edgeColor={portColors[side]}
              />
            )
        )}
      </div>
    </div>
  );
});

function Port({
  side,
  canConnect,
  isActive,
  onPointerDown,
  edgeColor,
}: {
  side: PortSide;
  canConnect: boolean;
  isActive: boolean;
  onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
  edgeColor?: string;
}) {
  const posClass =
    side === "left"
      ? "left-0 top-1/2 -translate-x-1/2 -translate-y-1/2"
      : side === "right"
      ? "right-0 top-1/2 translate-x-1/2 -translate-y-1/2"
      : side === "top"
      ? "top-0 left-1/2 -translate-x-1/2 -translate-y-1/2"
      : "bottom-0 left-1/2 -translate-x-1/2 translate-y-1/2";

  if (!canConnect && !isActive) {
    return (
      <div
        className={`absolute ${posClass} pointer-events-none`}
        style={{ zIndex: 30 }}
      >
        <div className="w-3.5 h-3.5 rounded-full flex items-center justify-center bg-white dark:bg-slate-800 border-2 border-slate-300 dark:border-slate-600 opacity-60">
          <div
            className="w-1.5 h-1.5 rounded-full bg-slate-300 dark:bg-slate-600"
            style={edgeColor ? { backgroundColor: edgeColor, opacity: 0.9 } : undefined}
          />
        </div>
      </div>
    );
  }

  return (
    <div
      onPointerDown={onPointerDown}
      className={`absolute ${posClass} group/port cursor-crosshair touch-none`}
      style={{ zIndex: 30 }}
    >
      <div
        className={`rounded-full flex items-center justify-center transition-colors duration-150 ${
          isActive
            ? "w-5 h-5 bg-indigo-500/30 ring-2 ring-indigo-400/60 scale-125"
            : "w-3.5 h-3.5 bg-white dark:bg-slate-800 border-2 border-slate-300 dark:border-slate-600 group-hover/port:border-indigo-400 group-hover/port:bg-indigo-500/10 group-hover/port:scale-125"
        }`}
      >
        <div
          className={`rounded-full transition-colors duration-150 ${
            isActive
              ? "w-2.5 h-2.5 bg-indigo-500"
              : "w-1.5 h-1.5 bg-slate-300 dark:bg-slate-600 group-hover/port:bg-indigo-500"
          }`}
          style={edgeColor && !isActive ? { backgroundColor: edgeColor } : undefined}
        />
      </div>
    </div>
  );
}
