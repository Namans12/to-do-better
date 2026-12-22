import type { Connection, Todo } from "../../types";

export interface NodePosition {
  x: number;
  y: number;
}

export type PortSide = "left" | "right" | "top" | "bottom";
export type Positions = Record<string, NodePosition>;
export type NodeHeight = (todoId: string) => number;
export type Point = { x: number; y: number };
export type PortPoint = Point & { side: PortSide };
export type AdjPair = { a: string; b: string; axis: "x" | "y"; };
export type GraphEdge = {
  key: string;
  conn: Connection;
  fromId: string;
  toId: string;
};

/* ─── Constants ────────────────────────────────────── */

export const NODE_W = 180;
export const NODE_H = 60;
export const GRID = 20;          // matches background dot grid
export const NODE_MIN_GAP = GRID * 2;
export const BASE_CANVAS_W = 2400;   // virtual canvas width
export const BASE_CANVAS_H = 1600;   // virtual canvas height
export const NORMAL_VIEW_EXTRA_W = 360;
export const NORMAL_VIEW_EXTRA_H = 240;
export const MAX_CANVAS_W = 4200;   // hard right boundary — dragging past this is blocked
export const MAX_CANVAS_H = 3000;   // hard bottom boundary
export const FULLSCREEN_MAX_CANVAS_W = 3200;
export const FULLSCREEN_MAX_CANVAS_H = 2200;
export const FULLSCREEN_BORDER_DOWN_SHIFT = GRID;
export const SNAP_PX = 12;
export const PORT_CONNECT_THRESHOLD = 8;
export const PORT_CONNECT_THRESHOLD_MAX = 24;
// Mouse gets a precise ~8-16 screen-px hit radius (PORT_CONNECT_THRESHOLD*
// zoomScale). A finger is much wider than a cursor and the same radius made
// touch connects miss constantly — touch/pen get a bigger content-space
// threshold, targeting a ~19-48 screen-px radius across the zoom range
// instead, closer to the platform-recommended ~44px touch target.
export const TOUCH_PORT_CONNECT_SCREEN_PX = 24;
export const PORT_CONNECT_THRESHOLD_MAX_TOUCH = 48;
export const isCoarsePointerType = (pointerType?: string) => pointerType === "touch" || pointerType === "pen";
export const getPortConnectThreshold = (pointerType: string | undefined, zoom: number) => {
  if (isCoarsePointerType(pointerType)) {
    return Math.min(
      PORT_CONNECT_THRESHOLD_MAX_TOUCH,
      Math.max(PORT_CONNECT_THRESHOLD_MAX, TOUCH_PORT_CONNECT_SCREEN_PX / Math.max(zoom, 0.45))
    );
  }
  return Math.min(
    PORT_CONNECT_THRESHOLD_MAX,
    Math.max(PORT_CONNECT_THRESHOLD, PORT_CONNECT_THRESHOLD / Math.max(zoom, 0.45))
  );
};
export const PORT_SIDES: PortSide[] = ["left", "right", "top", "bottom"];
export const OVERLAP_EPS = 0.1;
export const LEFT_TOP_BOUNDARY = 20;
export const RIGHT_BOTTOM_BOUNDARY = GRID; // one grid line gap before the right/bottom wall
export const FULLSCREEN_BOTTOM_EXTEND = GRID;
export const AUTO_LAYOUT_MARGIN = GRID * 2;
export const MIN_ZOOM = 0.4;
export const MAX_ZOOM = 2.0;
export const ZOOM_STEP = 0.1;
export const CUT_CURSOR =
  "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24' viewBox='0 0 24 24' fill='none' stroke='%23f43f5e' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='6' cy='6' r='3'/%3E%3Ccircle cx='6' cy='18' r='3'/%3E%3Cpath d='M20 4 8.12 15.88'/%3E%3Cpath d='M14.47 14.48 20 20'/%3E%3Cpath d='M8.12 8.12 12 12'/%3E%3C/svg%3E\") 6 6, crosshair";

export const TITLE_CHARS_PER_LINE = 16;
export const DESCRIPTION_CHARS_PER_LINE = 22;

export const estimateWrappedLines = (value: string, charsPerLine: number) => {
  if (!value) return 0;
  return value
    .split(/\r?\n/)
    .map((part) => {
      const segment = part.trimEnd();
      if (!segment) return 1;
      return Math.max(1, Math.ceil(segment.length / charsPerLine));
    })
    .reduce((sum, lines) => sum + lines, 0);
};

export const getTodoNodeHeight = (
  todo?: Pick<Todo, "title" | "description"> | null,
  options?: { isExpanded?: boolean; isNext?: boolean }
) => {
  if (!todo) return NODE_H;
  const TITLE_LINE_HEIGHT = 16;
  const DESCRIPTION_LINE_HEIGHT = 14;
  const HEADER_BASE_HEIGHT = 40;
  const NEXT_ROW_HEIGHT = options?.isNext ? 20 : 0;
  const titleLines = Math.max(1, estimateWrappedLines((todo.title ?? "").trim(), TITLE_CHARS_PER_LINE));
  const hasDescription = Boolean(todo.description?.trim());
  const descriptionLines =
    hasDescription && options?.isExpanded
      ? estimateWrappedLines(todo.description!.trim(), DESCRIPTION_CHARS_PER_LINE)
      : 0;
  const descriptionHeight = descriptionLines > 0 ? 28 + descriptionLines * DESCRIPTION_LINE_HEIGHT : 0;
  const computed = HEADER_BASE_HEIGHT + titleLines * TITLE_LINE_HEIGHT + NEXT_ROW_HEIGHT + descriptionHeight;
  return Math.max(NODE_H, computed);
};

export const snapGrid = (v: number, max: number, min = 0) =>
  Math.round(Math.max(min, Math.min(v, max)) / GRID) * GRID;

export const canonicalPairKey = (a: string, b: string) =>
  a < b ? `${a}|${b}` : `${b}|${a}`;

// Several producers (auto-layout restore, remote hydration) rebuild the
// positions object from scratch even when nothing actually moved — new
// object, new nested {x,y} refs, but identical values. That identity churn
// cascades into groupEdges/edgePortMap and re-triggers the full O(edges²)
// router. Value-compare before committing so unchanged layouts return the
// same reference and skip the cascade.
export const samePositions = (
  a: Record<string, NodePosition>,
  b: Record<string, NodePosition>
) => {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    const pa = a[key];
    const pb = b[key];
    if (!pb || pa!.x !== pb.x || pa!.y !== pb.y) return false;
  }
  return true;
};

// dedupeGraphTodos always allocates a fresh array, so every refreshTodos()
// (fired after each connect/cut/create) churns `todos` identity even when
// no row actually changed — which re-fires the auto-layout effect and, via
// groupEdges, the router. updated_at is a cheap per-row change signal;
// order-independent since API/sync refetches don't guarantee stable order.
export const sameTodoList = (a: Todo[], b: Todo[]) => {
  if (a.length !== b.length) return false;
  const bStamps = new Map(b.map((t) => [t.id, t.updated_at]));
  for (const t of a) {
    if (bStamps.get(t.id) !== t.updated_at) return false;
  }
  return true;
};

export const oppositeSide = (side: PortSide): PortSide => {
  switch (side) {
    case "left":
      return "right";
    case "right":
      return "left";
    case "top":
      return "bottom";
    case "bottom":
      return "top";
  }
};

export const getPortAt = (
  pos: Record<string, NodePosition>,
  todoId: string,
  side: PortSide,
  getHeightForTodoId: (todoId: string) => number = () => NODE_H
): { x: number; y: number } | null => {
  const p = pos[todoId];
  if (!p) return null;
  const nodeH = getHeightForTodoId(todoId);
  switch (side) {
    case "left":
      return { x: p.x, y: p.y + nodeH / 2 };
    case "right":
      return { x: p.x + NODE_W, y: p.y + nodeH / 2 };
    case "top":
      return { x: p.x + NODE_W / 2, y: p.y };
    case "bottom":
      return { x: p.x + NODE_W / 2, y: p.y + nodeH };
  }
};

export const getClosestOppositePortsAt = (
  pos: Record<string, NodePosition>,
  fromId: string,
  toId: string,
  maxDistance = Number.POSITIVE_INFINITY,
  getHeightForTodoId: (todoId: string) => number = () => NODE_H
) => {
  let best:
    | {
        fromSide: PortSide;
        toSide: PortSide;
        from: { x: number; y: number };
        to: { x: number; y: number };
        dist: number;
      }
    | null = null;

  for (const fromSide of PORT_SIDES) {
    const fromPort = getPortAt(pos, fromId, fromSide, getHeightForTodoId);
    if (!fromPort) continue;
    const toSide = oppositeSide(fromSide);
    const toPort = getPortAt(pos, toId, toSide, getHeightForTodoId);
    if (!toPort) continue;
    const dist = Math.hypot(toPort.x - fromPort.x, toPort.y - fromPort.y);
    if (dist > maxDistance) continue;
    if (!best || dist < best.dist) {
      best = {
        fromSide,
        toSide,
        from: fromPort,
        to: toPort,
        dist,
      };
    }
  }

  return best;
};

/** Find the closest port pair between any two nodes (not limited to opposite sides) */
export const getClosestAnyPortsAt = (
  pos: Record<string, NodePosition>,
  fromId: string,
  toId: string,
  maxDistance = Number.POSITIVE_INFINITY,
  getHeightForTodoId: (todoId: string) => number = () => NODE_H
) => {
  let best:
    | {
        fromSide: PortSide;
        toSide: PortSide;
        from: { x: number; y: number };
        to: { x: number; y: number };
        dist: number;
      }
    | null = null;

  for (const fromSide of PORT_SIDES) {
    const fromPort = getPortAt(pos, fromId, fromSide, getHeightForTodoId);
    if (!fromPort) continue;
    for (const toSide of PORT_SIDES) {
      const toPort = getPortAt(pos, toId, toSide, getHeightForTodoId);
      if (!toPort) continue;
      const dist = Math.hypot(toPort.x - fromPort.x, toPort.y - fromPort.y);
      if (dist > maxDistance) continue;
      if (!best || dist < best.dist) {
        best = {
          fromSide,
          toSide,
          from: fromPort,
          to: toPort,
          dist,
        };
      }
    }
  }

  return best;
};

/** Smooth cubic bezier + control points */
export function curvePath(
  from: { x: number; y: number; side: PortSide },
  to: { x: number; y: number; side: PortSide },
  offset = 0
) {
  const normal = (side: "left" | "right" | "top" | "bottom") => {
    switch (side) {
      case "left":
        return { x: -1, y: 0 };
      case "right":
        return { x: 1, y: 0 };
      case "top":
        return { x: 0, y: -1 };
      case "bottom":
        return { x: 0, y: 1 };
    }
  };

  const n1 = normal(from.side);
  const n2 = normal(to.side);
  const pad = 8;
  const span = Math.hypot(to.x - from.x, to.y - from.y);
  const cPull = Math.max(20, Math.min(78, span * 0.42));

  const outwardBudget = (
    point: { x: number; y: number },
    side: PortSide
  ) => {
    if (side === "left") return Math.max(0, point.x - LEFT_TOP_BOUNDARY);
    if (side === "top") return Math.max(0, point.y - LEFT_TOP_BOUNDARY);
    return Number.POSITIVE_INFINITY;
  };

  const fromPad = Math.min(pad, outwardBudget(from, from.side));
  const toPad = Math.min(pad, outwardBudget(to, to.side));

  const start = { x: from.x + n1.x * fromPad, y: from.y + n1.y * fromPad };
  const end = { x: to.x + n2.x * toPad, y: to.y + n2.y * toPad };

  const fromPull = Math.min(cPull, outwardBudget(start, from.side));
  const toPull = Math.min(cPull, outwardBudget(end, to.side));
  const c1 = { x: start.x + n1.x * fromPull, y: start.y + n1.y * fromPull };
  const c2 = { x: end.x + n2.x * toPull, y: end.y + n2.y * toPull };

  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const bowMag = Math.max(8, Math.min(30, Math.hypot(dx, dy) * 0.1));
  const bowSign = offset === 0 ? 1 : Math.sign(offset);
  const isHorizontalOpposite =
    ((from.side === "right" && to.side === "left") ||
      (from.side === "left" && to.side === "right")) &&
    Math.abs(dy) < 6;
  const isVerticalOpposite =
    ((from.side === "bottom" && to.side === "top") ||
      (from.side === "top" && to.side === "bottom")) &&
    Math.abs(dx) < 6;
  const shouldBeStraight =
    (isHorizontalOpposite && Math.abs(dy) < 4 && offset === 0) ||
    (isVerticalOpposite && Math.abs(dx) < 4 && offset === 0);

  if (!shouldBeStraight) {
    if (isHorizontalOpposite) {
      c1.y += bowSign * bowMag;
      c2.y += bowSign * bowMag;
    } else if (isVerticalOpposite) {
      c1.x += bowSign * bowMag;
      c2.x += bowSign * bowMag;
    }
  }

  if (offset !== 0) {
    const vx = end.x - start.x;
    const vy = end.y - start.y;
    const vlen = Math.hypot(vx, vy) || 1;
    const px = -vy / vlen;
    const py = vx / vlen;
    const ox = px * offset * 1.35;
    const oy = py * offset * 1.35;

    // Keep endpoints locked to their node ports; only fan out the curve body.
    c1.x += ox;
    c1.y += oy;
    c2.x += ox;
    c2.y += oy;
  }
  c1.x = Math.max(LEFT_TOP_BOUNDARY, c1.x);
  c1.y = Math.max(LEFT_TOP_BOUNDARY, c1.y);
  c2.x = Math.max(LEFT_TOP_BOUNDARY, c2.x);
  c2.y = Math.max(LEFT_TOP_BOUNDARY, c2.y);

  if (shouldBeStraight) {
    const lc1 = {
      x: from.x + (to.x - from.x) / 3,
      y: from.y + (to.y - from.y) / 3,
    };
    const lc2 = {
      x: from.x + ((to.x - from.x) * 2) / 3,
      y: from.y + ((to.y - from.y) * 2) / 3,
    };
    return {
      d: `M${from.x},${from.y} L${to.x},${to.y}`,
      start: { x: from.x, y: from.y },
      end: { x: to.x, y: to.y },
      c1: lc1,
      c2: lc2,
    };
  }

  return {
    d: `M${start.x},${start.y} C${c1.x},${c1.y} ${c2.x},${c2.y} ${end.x},${end.y}`,
    start,
    end,
    c1,
    c2,
  };
}
