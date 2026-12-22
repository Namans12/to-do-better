import type { ConnectionItem } from "../../types";
import {
  PORT_SIDES,
  canonicalPairKey,
  curvePath,
  getClosestOppositePortsAt,
  getPortAt,
  oppositeSide,
  type AdjPair,
  type GraphEdge,
  type NodeHeight,
  type PortPoint,
  type PortSide,
  type Positions,
} from "./geometry";

export type NodeRect = { id: string; left: number; top: number; right: number; bottom: number };

const sideNormal = (side: PortSide) => {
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

export type EdgePorts = Map<string, { from: PortPoint; to: PortPoint }>;

/** Picks the two ports each edge runs between: around cards, few crossings. */
export function routeEdges(
  groupEdges: GraphEdge[],
  positions: Positions,
  nodeRects: NodeRect[],
  getNodeHeightForId: NodeHeight,
  isDragging: boolean
): EdgePorts {
  const getPort = (todoId: string, side: PortSide) => getPortAt(positions, todoId, side, getNodeHeightForId);
  const map: EdgePorts = new Map();
  const assignedCurves: Array<{
    fromId: string;
    toId: string;
    points: Array<{ x: number; y: number }>;
    aabb: { left: number; top: number; right: number; bottom: number };
  }> = [];
  const sides: PortSide[] = PORT_SIDES;
  const usedByNode = new Map<string, Set<PortSide>>();
  const pointInRect = (
    x: number,
    y: number,
    r: { left: number; top: number; right: number; bottom: number }
  ) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;

  // Two segments can only intersect if their bounding boxes overlap, and a
  // polyline's own AABB contains every one of its segment AABBs — so
  // pre-filtering on AABB overlap can never change whether hasCross is
  // true, only skip candidates that provably can't cross. Same reasoning
  // applies to obstaclePenalty against a node's rect. This is the same
  // AABB-proximity idea as movingOverlapArea's PROXIMITY_MARGIN filter,
  // just exact instead of a margin.
  const computeAABB = (pts: Array<{ x: number; y: number }>) => {
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const p of pts) {
      if (p.x < left) left = p.x;
      if (p.x > right) right = p.x;
      if (p.y < top) top = p.y;
      if (p.y > bottom) bottom = p.y;
    }
    return { left, top, right, bottom };
  };
  const aabbOverlaps = (
    a: { left: number; top: number; right: number; bottom: number },
    b: { left: number; top: number; right: number; bottom: number }
  ) => a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;

  const orient = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number) =>
    (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);

  const segmentsIntersect = (
    ax: number,
    ay: number,
    bx: number,
    by: number,
    cx: number,
    cy: number,
    dx: number,
    dy: number
  ) => {
    const o1 = orient(ax, ay, bx, by, cx, cy);
    const o2 = orient(ax, ay, bx, by, dx, dy);
    const o3 = orient(cx, cy, dx, dy, ax, ay);
    const o4 = orient(cx, cy, dx, dy, bx, by);
    return o1 * o2 < 0 && o3 * o4 < 0;
  };

  const sampleCurvePoints = (
    start: { x: number; y: number },
    c1: { x: number; y: number },
    c2: { x: number; y: number },
    end: { x: number; y: number },
    steps = 28
  ) => {
    const points: Array<{ x: number; y: number }> = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const mt = 1 - t;
      const x =
        mt * mt * mt * start.x +
        3 * mt * mt * t * c1.x +
        3 * mt * t * t * c2.x +
        t * t * t * end.x;
      const y =
        mt * mt * mt * start.y +
        3 * mt * mt * t * c1.y +
        3 * mt * t * t * c2.y +
        t * t * t * end.y;
      points.push({ x, y });
    }
    return points;
  };

  const edgeKeys: Array<{ 
    edgeKey: string; 
    fromId: string; 
    toId: string; 
    rankDist: number;
    constraintLevel: number; // 0 = unconstrained, higher = more constrained
  }> = [];

  for (const edge of groupEdges) {
      const fromId = edge.fromId;
      const toId = edge.toId;

      // rank edges by best possible distance
      let bestDist = Number.MAX_SAFE_INTEGER;
      for (const fs of sides) {
        const fp = getPort(fromId, fs);
        if (!fp) continue;
        for (const ts of sides) {
          const tp = getPort(toId, ts);
          if (!tp) continue;
          bestDist = Math.min(bestDist, Math.hypot(tp.x - fp.x, tp.y - fp.y));
        }
      }

      // Calculate constraint level: count available port combinations
      // (fewer available = more constrained = higher priority)
      const fromUsed = usedByNode.get(fromId) ?? new Set<PortSide>();
      const toUsed = usedByNode.get(toId) ?? new Set<PortSide>();
      const availableFrom = sides.filter((s) => !fromUsed.has(s)).length;
      const availableTo = sides.filter((s) => !toUsed.has(s)).length;
      const constraintLevel = (4 - availableFrom) + (4 - availableTo);

      edgeKeys.push({
        edgeKey: edge.key,
        fromId,
        toId,
        rankDist: bestDist,
        constraintLevel,
      });
  }

  // Sort by constraint level (most constrained first), then by distance
  edgeKeys.sort((a, b) => {
    if (a.constraintLevel !== b.constraintLevel) {
      return b.constraintLevel - a.constraintLevel; // More constrained first
    }
    return a.rankDist - b.rankDist;
  });

  for (const edge of edgeKeys) {
    const fromUsed = usedByNode.get(edge.fromId) ?? new Set<PortSide>();
    const toUsed = usedByNode.get(edge.toId) ?? new Set<PortSide>();
    usedByNode.set(edge.fromId, fromUsed);
    usedByNode.set(edge.toId, toUsed);

    const candidates: Array<{
      from: { x: number; y: number; side: PortSide };
      to: { x: number; y: number; side: PortSide };
      dist: number;
      outsidePenalty: number;
      directionPenalty: number;
      detourPenalty: number;
      reusePenalty: number;
      obstaclePenalty: number;
      crossingPenalty: number;
      score: number;
    }> = [];

    for (const fromSide of sides) {
      const from = getPort(edge.fromId, fromSide);
      if (!from) continue;
      for (const toSide of sides) {
        const to = getPort(edge.toId, toSide);
        if (!to) continue;

        const dist = Math.hypot(to.x - from.x, to.y - from.y);
        const fromCenter = positions[edge.fromId];
        const toCenter = positions[edge.toId];
        const cdx = (toCenter?.x ?? 0) - (fromCenter?.x ?? 0);
        const cdy = (toCenter?.y ?? 0) - (fromCenter?.y ?? 0);
        const desiredFrom: PortSide =
          Math.abs(cdx) >= Math.abs(cdy)
            ? cdx >= 0
              ? "right"
              : "left"
            : cdy >= 0
            ? "bottom"
            : "top";
        const desiredTo = oppositeSide(desiredFrom);
        const dir = { x: (to.x - from.x) / (dist || 1), y: (to.y - from.y) / (dist || 1) };
        const fromN = sideNormal(fromSide);
        const toN = sideNormal(toSide);
        const fromDot = fromN.x * dir.x + fromN.y * dir.y;
        const toDot = toN.x * -dir.x + toN.y * -dir.y;
        const outsidePenalty = (1 - fromDot) + (1 - toDot);
        const directionPenalty =
          (fromSide === desiredFrom ? 0 : 1) + (toSide === desiredTo ? 0 : 1);
        const reusePenalty =
          (fromUsed.has(fromSide) ? 1 : 0) + (toUsed.has(toSide) ? 1 : 0);
        const curve = curvePath(
          { ...from, side: fromSide },
          { ...to, side: toSide },
          0
        );
        const points = sampleCurvePoints(curve.start, curve.c1, curve.c2, curve.end);
        let pathLength = 0;
        for (let i = 0; i < points.length - 1; i++) {
          const a = points[i]!;
          const b = points[i + 1]!;
          pathLength += Math.hypot(b.x - a.x, b.y - a.y);
        }
        const detourPenalty = Math.max(0, pathLength - dist);
        const candidateAABB = computeAABB(points);

        const obstaclePenalty = nodeRects.reduce((acc, r) => {
          if (r.id === edge.fromId || r.id === edge.toId) return acc;
          if (!aabbOverlaps(candidateAABB, r)) return acc;
          for (let i = 1; i < points.length - 1; i++) {
            if (pointInRect(points[i]!.x, points[i]!.y, r)) return acc + 1;
          }
          return acc;
        }, 0);

        // Crossing checks are O(assigned edges × sample points²) — the single
        // heaviest term in this scorer. While a node is actively being
        // dragged this memo reruns on every animation frame, so skip the
        // crossing pass during drag (obstaclePenalty still keeps edges out
        // of node bodies) and let it settle back in once the drag ends.
        const crossingPenalty = isDragging
          ? 0
          : assignedCurves.reduce((acc, s) => {
              const sharesEndpoint =
                s.fromId === edge.fromId ||
                s.fromId === edge.toId ||
                s.toId === edge.fromId ||
                s.toId === edge.toId;
              if (sharesEndpoint) return acc;
              if (!aabbOverlaps(candidateAABB, s.aabb)) return acc;
              let hasCross = false;
              for (let i = 0; i < points.length - 1 && !hasCross; i++) {
                const a = points[i]!;
                const b = points[i + 1]!;
                for (let j = 0; j < s.points.length - 1; j++) {
                  const c = s.points[j]!;
                  const d = s.points[j + 1]!;
                  if (segmentsIntersect(a.x, a.y, b.x, b.y, c.x, c.y, d.x, d.y)) {
                    hasCross = true;
                    break;
                  }
                }
              }
              return acc + (hasCross ? 1 : 0);
            }, 0);
        const score =
          dist +
          obstaclePenalty * 20000 +  // never route through a node body
          reusePenalty * 8000 +      // avoid sharing a port > avoid crossings
          crossingPenalty * 5000 +   // avoid crossings > direction aesthetics
          directionPenalty * 90 +
          outsidePenalty * 20 +
          detourPenalty * 0.8;

        candidates.push({
          from: { ...from, side: fromSide },
          to: { ...to, side: toSide },
          dist,
          outsidePenalty,
          directionPenalty,
          detourPenalty,
          reusePenalty,
          obstaclePenalty,
          crossingPenalty,
          score,
        });
      }
    }

    candidates.sort((a, b) => {
      if (Math.abs(a.score - b.score) > 0.001) return a.score - b.score;
      if (a.obstaclePenalty !== b.obstaclePenalty)
        return a.obstaclePenalty - b.obstaclePenalty;
      if (a.reusePenalty !== b.reusePenalty) return a.reusePenalty - b.reusePenalty;
      if (a.crossingPenalty !== b.crossingPenalty)
        return a.crossingPenalty - b.crossingPenalty;
      if (a.directionPenalty !== b.directionPenalty)
        return a.directionPenalty - b.directionPenalty;
      if (Math.abs(a.detourPenalty - b.detourPenalty) > 0.001)
        return a.detourPenalty - b.detourPenalty;
      if (Math.abs(a.dist - b.dist) > 0.001) return a.dist - b.dist;
      return a.outsidePenalty - b.outsidePenalty;
    });

    // Hard constraint: never route through another node body.
    // Everything else (reuse, crossings, direction) is encoded in the score.
    const minObstaclePenalty = Math.min(
      ...candidates.map((c) => c.obstaclePenalty)
    );
    const pool = candidates.filter(
      (c) => c.obstaclePenalty === minObstaclePenalty
    );

    // Prefer unique ports, but allow reuse if necessary to avoid skipping edges.
    const validPool = pool.filter(
      (c) =>
        !fromUsed.has(c.from.side) &&
        !toUsed.has(c.to.side)
    );

    let best = validPool[0];
    
    // Fallback: if no unique port combination, find candidate with minimum reuse
    if (!best) {
      const minReusePenalty = Math.min(...pool.map((c) => c.reusePenalty));
      const reusePool = pool.filter((c) => c.reusePenalty === minReusePenalty);
      best = reusePool[0];
    }

    if (!best) continue;
    map.set(edge.edgeKey, { from: best.from, to: best.to });
    fromUsed.add(best.from.side);
    toUsed.add(best.to.side);
    const bestCurve = curvePath(best.from, best.to, 0);
    const bestPoints = sampleCurvePoints(
      bestCurve.start,
      bestCurve.c1,
      bestCurve.c2,
      bestCurve.end
    );
    assignedCurves.push({
      fromId: edge.fromId,
      toId: edge.toId,
      points: bestPoints,
      aabb: computeAABB(bestPoints),
    });
  }

  return map;
}

/** Spreads edges between the same two tasks apart. */
function parallelOffsets(groupEdges: GraphEdge[]) {
  const offsetMap = new Map<string, number>();
  const totalMap = new Map<string, number>();

  const keyFor = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

  for (const edge of groupEdges) {
      const key = keyFor(edge.fromId, edge.toId);
      totalMap.set(key, (totalMap.get(key) ?? 0) + 1);
  }

  const seen = new Map<string, number>();
  for (const edge of groupEdges) {
      const key = keyFor(edge.fromId, edge.toId);
      const total = totalMap.get(key) ?? 1;
      const idx = (seen.get(key) ?? 0);
      seen.set(key, idx + 1);

      if (total === 1) {
        offsetMap.set(edge.key, 0);
      } else {
        const spacing = 16;
        const centered = idx - (total - 1) / 2;
        offsetMap.set(edge.key, centered * spacing);
      }
  }

  return offsetMap;
}

/** Spreads different edges that would run on top of each other apart. */
function overlapOffsets(groupEdges: GraphEdge[], edgePortMap: EdgePorts) {
  const buckets = new Map<string, string[]>();
  const offsets = new Map<string, number>();

  for (const edge of groupEdges) {
      const edgeKey = edge.key;
      const ports = edgePortMap.get(edgeKey);
      if (!ports) continue;

      const x1 = ports.from.x;
      const y1 = ports.from.y;
      const x2 = ports.to.x;
      const y2 = ports.to.y;
      const dx = x2 - x1;
      const dy = y2 - y1;
      const len = Math.hypot(dx, dy) || 1;
      const mx = (x1 + x2) / 2;
      const my = (y1 + y2) / 2;

      // Bucket edges by orientation + local band, then fan them apart.
      const angleBucket = Math.round((Math.atan2(dy, dx) + Math.PI) / (Math.PI / 18)); // ~10deg
      const perp = (-dy * mx + dx * my) / len;
      const along = (dx * mx + dy * my) / len;
      const perpBucket = Math.round(perp / 14);
      const alongBucket = Math.round(along / 110);
      const key = `${angleBucket}:${perpBucket}:${alongBucket}`;

      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key)!.push(edgeKey);
  }

  for (const [, keys] of buckets.entries()) {
    if (keys.length <= 1) continue;
    keys.sort();
    const spacing = 16;
    keys.forEach((k, idx) => {
      const centered = idx - (keys.length - 1) / 2;
      offsets.set(k, centered * spacing);
    });
  }

  return offsets;
}

export type DrawnEdge = GraphEdge & {
  item: ConnectionItem;
  next: ConnectionItem;
} & (
    | { touch: NonNullable<ReturnType<typeof getClosestOppositePortsAt>> }
    | { touch: null; from: PortPoint; to: PortPoint; curve: ReturnType<typeof curvePath> }
  );

/** Where each edge is drawn: a short line between touching cards, else a curve. */
export function drawEdges(
  groupEdges: GraphEdge[],
  edgePortMap: EdgePorts,
  connectedAdjacents: Map<string, AdjPair>,
  positions: Positions,
  getNodeHeightForId: NodeHeight
): DrawnEdge[] {
  const parallel = parallelOffsets(groupEdges);
  const overlap = overlapOffsets(groupEdges, edgePortMap);
  return groupEdges.flatMap((edge): DrawnEdge[] => {
    const item = edge.conn.items.find((candidate) => candidate.todo_id === edge.fromId);
    const next = edge.conn.items.find((candidate) => candidate.todo_id === edge.toId);
    if (!item || !next) return [];
    if (connectedAdjacents.has(canonicalPairKey(edge.fromId, edge.toId))) {
      const touch = getClosestOppositePortsAt(
        positions,
        edge.fromId,
        edge.toId,
        Number.POSITIVE_INFINITY,
        getNodeHeightForId
      );
      return touch ? [{ ...edge, item, next, touch }] : [];
    }
    const ports = edgePortMap.get(edge.key);
    if (!ports) return [];
    const offset = (parallel.get(edge.key) ?? 0) + (overlap.get(edge.key) ?? 0);
    return [{ ...edge, item, next, touch: null, ...ports, curve: curvePath(ports.from, ports.to, offset) }];
  });
}
