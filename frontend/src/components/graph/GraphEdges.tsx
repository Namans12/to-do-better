import { memo, type ReactNode } from "react";
import type { Todo } from "../../types";
import { connectionKindMeta } from "../../utils/connectionKinds";
import type { DrawnEdge } from "./edgeRouting";
import { CUT_CURSOR, NODE_W, type NodeHeight, type Positions } from "./geometry";

type CanvasSize = { w: number; h: number };

/** The lines themselves, behind the cards. */
export const GraphEdgePaths = memo(function GraphEdgePaths({
  drawnEdges,
  todos,
  positions,
  getNodeHeightForId,
  canvasSize,
}: {
  drawnEdges: DrawnEdge[];
  todos: Todo[];
  positions: Positions;
  getNodeHeightForId: NodeHeight;
  canvasSize: CanvasSize;
}) {
  return (
    <svg
      className="absolute inset-0"
      width={canvasSize.w}
      height={canvasSize.h}
      style={{
        zIndex: 1,
        pointerEvents: "none",
      }}
    >
      <defs>
        <linearGradient id="line-grad" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stopColor="rgb(99,102,241)" stopOpacity="1" />
          <stop offset="100%" stopColor="rgb(139,92,246)" stopOpacity="1" />
        </linearGradient>
        <linearGradient id="line-done" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stopColor="rgb(16,185,129)" stopOpacity="1" />
          <stop offset="100%" stopColor="rgb(20,184,166)" stopOpacity="1" />
        </linearGradient>
        <mask id="edge-under-node-mask" maskUnits="userSpaceOnUse">
          <rect x="0" y="0" width={canvasSize.w} height={canvasSize.h} fill="white" />
          {todos.map((todo) => {
            const pos = positions[todo.id];
            if (!pos) return null;
            const nodeHeight = getNodeHeightForId(todo.id);
            return (
              <rect
                key={`edge-mask-${todo.id}`}
                x={pos.x + 3}
                y={pos.y + 3}
                width={Math.max(0, NODE_W - 6)}
                height={Math.max(0, nodeHeight - 6)}
                rx={10}
                ry={10}
                fill="white"
                fillOpacity={0.68}
              />
            );
          })}
        </mask>
      </defs>

      {/* Only edge paths here (shadow + main line) */}
      {drawnEdges.map((edge) => {
          const { item, next, key: edgeKey } = edge;
          if (edge.touch) {
            const itemDone = item.is_completed === 1;
            const nextDone = next.is_completed === 1;
            const bothDone = itemDone && nextDone;
            const edgeMeta = connectionKindMeta[edge.conn.kind];
            const edgeSolid = bothDone ? "rgb(16,185,129)" : edgeMeta.graphStroke;
            const path = `M ${edge.touch.from.x} ${edge.touch.from.y} L ${edge.touch.to.x} ${edge.touch.to.y}`;

            return (
              <g key={`${edgeKey}-adj-line`}>
                <path
                  d={path}
                  fill="none"
                  strokeWidth={5}
                  strokeOpacity={0.14}
                  strokeLinecap="round"
                  stroke={edgeMeta.graphGlow}
                />
                <path
                  d={path}
                  fill="none"
                  stroke={edgeSolid}
                  strokeWidth={3}
                  strokeOpacity={1}
                  strokeLinecap="round"
                  strokeDasharray={!bothDone ? edgeMeta.dashArray : undefined}
                />
              </g>
            );
          }
          
          const { from, to } = edge;
          const itemDone = item.is_completed === 1;
          const nextDone = next.is_completed === 1;
          const bothDone = itemDone && nextDone;
          const oneDone = itemDone !== nextDone;
          const edgeMeta = connectionKindMeta[edge.conn.kind];
          const edgeSolid = bothDone ? "rgb(16,185,129)" : edgeMeta.graphStroke;
          const isStraight = Math.abs(from.x - to.x) < 1 || Math.abs(from.y - to.y) < 1;
          const partialGradId = `edge-partial-${edge.conn.id}-${item.todo_id}-${next.todo_id}`;

          return (
            <g key={`${edgeKey}-edge`}>
              {oneDone && (
                <defs>
                  <linearGradient
                    id={partialGradId}
                    x1={from.x}
                    y1={from.y}
                    x2={to.x}
                    y2={to.y}
                    gradientUnits="userSpaceOnUse"
                  >
                    {itemDone ? (
                      <>
                        <stop offset="0%" stopColor="rgb(16,185,129)" stopOpacity="1" />
                        <stop offset="35%" stopColor="rgb(16,185,129)" stopOpacity="1" />
                        <stop offset="65%" stopColor="rgb(99,102,241)" stopOpacity="1" />
                        <stop offset="100%" stopColor="rgb(139,92,246)" stopOpacity="1" />
                      </>
                    ) : (
                      <>
                        <stop offset="0%" stopColor="rgb(99,102,241)" stopOpacity="1" />
                        <stop offset="35%" stopColor="rgb(139,92,246)" stopOpacity="1" />
                        <stop offset="65%" stopColor="rgb(16,185,129)" stopOpacity="1" />
                        <stop offset="100%" stopColor="rgb(16,185,129)" stopOpacity="1" />
                      </>
                    )}
                  </linearGradient>
                </defs>
              )}
              <g mask="url(#edge-under-node-mask)">
                {/* Shadow */}
                <path
                  d={edge.curve.d}
                  fill="none"
                  strokeWidth={5}
                  strokeOpacity={0.14}
                  strokeLinecap="round"
                  stroke={edgeMeta.graphGlow}
                />
                {/* Main line */}
                <path
                  d={edge.curve.d}
                  fill="none"
                  stroke={
                    isStraight
                      ? edgeSolid
                      : bothDone
                      ? "url(#line-done)"
                      : oneDone
                      ? `url(#${partialGradId})`
                      : edgeSolid
                  }
                  strokeWidth={3}
                  strokeOpacity={1}
                  strokeLinecap="round"
                  strokeDasharray={!bothDone && !oneDone ? edgeMeta.dashArray : undefined}
                />
              </g>
            </g>
          );
        })}
    </svg>
  );
});

interface EdgeControlsProps {
  drawnEdges: DrawnEdge[];
  isCutMode: boolean;
  hoverEdgeKey: string | null;
  onHover: (edgeKey: string) => void;
  onUnhover: (edgeKey: string) => void;
  onCut: (connectionId: string, fromId: string, toId: string) => void;
  onOpen: (connectionId: string, fromId: string, toId: string) => void;
}

const EdgeControls = memo(function EdgeControls({
  drawnEdges,
  isCutMode,
  hoverEdgeKey,
  onHover,
  onUnhover,
  onCut,
  onOpen,
}: EdgeControlsProps) {
  return (
    <>
      {/* Junction dots + cut areas + arrows + particles */}
      {drawnEdges.map((edge) => {
          const { conn, item, next, key: edgeKey } = edge;
          const isCuttable = conn.items.length >= 2;
          const isHoverCut = isCutMode && isCuttable && hoverEdgeKey === edgeKey;
          if (edge.touch) {
            const { touch } = edge;
            const cx = (touch.from.x + touch.to.x) / 2;
            const cy = (touch.from.y + touch.to.y) / 2;
            const bothItemsDone = item.is_completed === 1 && next.is_completed === 1;
            if (!isCutMode) {
              // Render junction dot
              return (
                <g key={`${edgeKey}-adj`}>
                  <circle
                    cx={cx}
                    cy={cy}
                    r={14}
                    fill="transparent"
                    style={{ pointerEvents: "all", cursor: "pointer" }}
                    onClick={() => {
                      onOpen(conn.id, edge.fromId, edge.toId);
                    }}
                  />
                  <circle
                    cx={cx} cy={cy} r={9}
                    fill={bothItemsDone ? "rgba(16,185,129,0.15)" : "rgba(99,102,241,0.15)"}
                    stroke={bothItemsDone ? "rgb(16,185,129)" : "rgb(99,102,241)"}
                    strokeOpacity={0.6}
                    strokeWidth={1.5}
                  />
                  <circle cx={cx} cy={cy} r={4} fill={bothItemsDone ? "rgb(16,185,129)" : "rgb(99,102,241)"} />
                </g>
              );
            }
            return (
              <g key={`${edgeKey}-adj-cut`}>
                <circle
                  cx={cx}
                  cy={cy}
                  r={15}
                  fill="transparent"
                  style={{ pointerEvents: "all", cursor: CUT_CURSOR }}
                  onMouseEnter={() => onHover(edgeKey)}
                  onMouseLeave={() => onUnhover(edgeKey)}
                  onClick={() => onCut(conn.id, edge.fromId, edge.toId)}
                />
                <circle
                  cx={cx}
                  cy={cy}
                  r={8}
                  fill="rgba(244,63,94,0.95)"
                  stroke="rgba(255,255,255,0.85)"
                  strokeWidth={1.5}
                  style={{ pointerEvents: "none" }}
                  filter={isHoverCut ? "url(#cut-glow)" : undefined}
                />
                <path
                  d={`M${cx - 2.5},${cy - 2.8} L${cx + 3.2},${cy + 2.6} M${cx - 2.5},${cy + 2.8} L${cx + 3.2},${cy - 2.6}`}
                  stroke="white"
                  strokeWidth={1.3}
                  strokeLinecap="round"
                  style={{ pointerEvents: "none" }}
                />
                <circle cx={cx - 3.6} cy={cy - 2.8} r={1.1} fill="none" stroke="white" strokeWidth={1} />
                <circle cx={cx - 3.6} cy={cy + 2.8} r={1.1} fill="none" stroke="white" strokeWidth={1} />
              </g>
            );
          }
          const edgeMeta = connectionKindMeta[conn.kind];

          const itemDone = item.is_completed === 1;
          const nextDone = next.is_completed === 1;
          const bothDone = itemDone && nextDone;
          const pathData = edge.curve;
          const path = pathData.d;

          // Arrow at true midpoint
          const t = 0.5;
          const mt = 1 - t;
          const p0 = pathData.start;
          const p1 = pathData.c1;
          const p2 = pathData.c2;
          const p3 = pathData.end;

          const mid = {
            x:
              mt * mt * mt * p0.x +
              3 * mt * mt * t * p1.x +
              3 * mt * t * t * p2.x +
              t * t * t * p3.x,
            y:
              mt * mt * mt * p0.y +
              3 * mt * mt * t * p1.y +
              3 * mt * t * t * p2.y +
              t * t * t * p3.y,
          };

          // Adaptive arrow direction: follow local edge tangent, but keep chain order.
          const forward = { x: p3.x - p0.x, y: p3.y - p0.y };
          const tangent = {
            x:
              3 * mt * mt * (p1.x - p0.x) +
              6 * mt * t * (p2.x - p1.x) +
              3 * t * t * (p3.x - p2.x),
            y:
              3 * mt * mt * (p1.y - p0.y) +
              6 * mt * t * (p2.y - p1.y) +
              3 * t * t * (p3.y - p2.y),
          };
          const tangentLen = Math.hypot(tangent.x, tangent.y) || 1;
          let dir = { x: tangent.x / tangentLen, y: tangent.y / tangentLen };
          const dot = dir.x * forward.x + dir.y * forward.y;
          if (dot < 0) dir = { x: -dir.x, y: -dir.y };
          const arrowLen = 12;
          const arrowW = 8;
          const tip = {
            x: mid.x + dir.x * (arrowLen / 2),
            y: mid.y + dir.y * (arrowLen / 2),
          };
          const base = {
            x: mid.x - dir.x * (arrowLen / 2),
            y: mid.y - dir.y * (arrowLen / 2),
          };
          const perp = { x: -dir.y, y: dir.x };
          const left = {
            x: base.x + perp.x * (arrowW / 2),
            y: base.y + perp.y * (arrowW / 2),
          };
          const right = {
            x: base.x - perp.x * (arrowW / 2),
            y: base.y - perp.y * (arrowW / 2),
          };

          return (
            <g key={`${edgeKey}-interactive`}>
              {/* Glow edge when hovering in cut mode */}
              {isHoverCut && (
                <path
                  d={path}
                  fill="none"
                  stroke="rgb(239,68,68)"
                  strokeWidth={6}
                  strokeOpacity={0.6}
                  strokeLinecap="round"
                  filter="url(#cut-glow)"
                  style={{ pointerEvents: "none" }}
                />
              )}
              {/* Cut hit area */}
              {isCutMode && isCuttable && (
                <path
                  d={path}
                  fill="none"
                  stroke="transparent"
                  strokeWidth={18}
                  strokeLinecap="round"
                  style={{ pointerEvents: "stroke", cursor: CUT_CURSOR }}
                  onMouseEnter={() => onHover(edgeKey)}
                  onMouseLeave={() => onUnhover(edgeKey)}
                  onClick={() => onCut(conn.id, edge.fromId, edge.toId)}
                />
              )}
              {!isCutMode && (
                <path
                  d={path}
                  fill="none"
                  stroke="transparent"
                  strokeWidth={16}
                  strokeLinecap="round"
                  style={{ pointerEvents: "stroke", cursor: "pointer" }}
                  onClick={() => {
                    onOpen(conn.id, edge.fromId, edge.toId);
                  }}
                />
              )}
              {/* Midpoint arrow */}
              <polygon
                points={`${tip.x},${tip.y} ${left.x},${left.y} ${right.x},${right.y}`}
                fill={
                  isHoverCut
                    ? "rgb(239,68,68)"
                    : bothDone
                    ? "rgb(16,185,129)"
                    : edgeMeta.graphStroke
                }
                fillOpacity={isHoverCut ? 0.85 : 0.7}
              />
              {/* Animated particle */}
              {!conn.is_fully_complete && !isCutMode && (
                <circle r="3.5" fill={edgeMeta.graphStroke} filter="url(#glow)">
                  <animate attributeName="opacity" values="1;0.4;1" dur="2s" repeatCount="indefinite" />
                  <animateMotion dur="2.5s" repeatCount="indefinite" path={path} />
                  <animate attributeName="r" values="3;4.5;3" dur="2.5s" repeatCount="indefinite" />
                </circle>
              )}
            </g>
          );
        })}
    </>
  );
});

/** Junction dots, cut areas, arrows and particles, above the cards. */
export function GraphEdgeControls({
  canvasSize,
  children,
  ...controls
}: EdgeControlsProps & { canvasSize: CanvasSize; children: ReactNode }) {
  const { isCutMode } = controls;
  return (
    <svg
      className="absolute inset-0"
      width={canvasSize.w}
      height={canvasSize.h}
      style={{
        zIndex: 5,
        pointerEvents: "none",
        cursor: isCutMode ? CUT_CURSOR : "default",
      }}
    >
      <defs>
        <filter id="glow">
          <feGaussianBlur stdDeviation="3" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
        <filter id="cut-glow">
          <feGaussianBlur stdDeviation="3.5" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
        <marker id="arr" markerWidth="6" markerHeight="4.5" refX="6" refY="2.25" orient="auto">
          <polygon points="0 0, 6 2.25, 0 4.5" fill="rgb(99,102,241)" fillOpacity="1" />
        </marker>
        <marker id="arr-done" markerWidth="6" markerHeight="4.5" refX="6" refY="2.25" orient="auto">
          <polygon points="0 0, 6 2.25, 0 4.5" fill="rgb(16,185,129)" fillOpacity="1" />
        </marker>
      </defs>

      <EdgeControls {...controls} />
      {children}
    </svg>
  );
}
