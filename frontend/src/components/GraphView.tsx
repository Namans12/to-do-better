import { useState, useEffect, useRef, useCallback, useMemo, type PointerEvent as ReactPointerEvent } from "react";
import { useApp } from "../context/useApp";
import { todosApi, connectionsApi } from "../api/client";
import type { Todo, ConnectionKind, GraphLayoutMode } from "../types";
import {
  GitBranch,
  FolderOpen,
} from "lucide-react";
import toast from "react-hot-toast";
import GraphToolbar from "./graph/GraphToolbar";
import GraphBoundaryOverlay from "./graph/GraphBoundaryOverlay";
import GraphLegend from "./graph/GraphLegend";
import GraphConnectionInspector from "./graph/GraphConnectionInspector";
import GraphTodoInspector from "./graph/GraphTodoInspector";
import { GraphEdgeControls, GraphEdgePaths } from "./graph/GraphEdges";
import GraphNode, { type GraphNodeHandlers } from "./graph/GraphNode";
import { reattachAfterResize, snapTouchingCards } from "./graph/alignment";
import { buildAutoLayout } from "./graph/autoLayout";
import { drawEdges, routeEdges } from "./graph/edgeRouting";
import {
  BASE_CANVAS_H,
  BASE_CANVAS_W,
  FULLSCREEN_BORDER_DOWN_SHIFT,
  FULLSCREEN_BOTTOM_EXTEND,
  FULLSCREEN_MAX_CANVAS_H,
  FULLSCREEN_MAX_CANVAS_W,
  GRID,
  LEFT_TOP_BOUNDARY,
  MAX_CANVAS_H,
  MAX_CANVAS_W,
  MAX_ZOOM,
  MIN_ZOOM,
  NODE_H,
  NODE_W,
  NORMAL_VIEW_EXTRA_H,
  NORMAL_VIEW_EXTRA_W,
  OVERLAP_EPS,
  PORT_SIDES,
  RIGHT_BOTTOM_BOUNDARY,
  SNAP_PX,
  ZOOM_STEP,
  canonicalPairKey,
  curvePath,
  getClosestAnyPortsAt,
  getClosestOppositePortsAt,
  getPortAt,
  getPortConnectThreshold,
  getTodoNodeHeight,
  samePositions,
  sameTodoList,
  snapGrid,
  type AdjPair,
  type GraphEdge,
  type NodePosition,
  type PortSide,
} from "./graph/geometry";
import { useGraphLayoutSync } from "./graph/useGraphLayoutSync";
import { useStableHandlers } from "./graph/useStableHandlers";
import {
  getBranchEdgeChildTodoId,
  getConnectionEdgePairs,
} from "../utils/connectionKinds";

interface DragState {
  fromTodoId: string;
  fromPortSide: "left" | "right" | "top" | "bottom";
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
  pointerType: string;
}

interface SelectedConnectionEdge {
  connectionId: string;
  fromId: string;
  toId: string;
}

const layoutLabelMap: Record<GraphLayoutMode, string> = {
  smart: "Manual",
  horizontal: "Horizontal",
  vertical: "Vertical",
  radial: "Radial",
  planning: "Planning",
};

/* ─── Component ────────────────────────────────────── */

export default function GraphView() {
  const {
    groups,
    todos: syncedTodos,
    connections,
    refreshConnections,
    applyConnectionUpsert,
    refreshTodos,
    selectedGroupId,
    settings,
  } = useApp();
  const [groupId, setGroupId] = useState<string | null>(selectedGroupId);
  const [todos, setTodos] = useState<Todo[]>([]);
  const [positions, setPositions] = useState<Record<string, NodePosition>>({});
  const [draggingNode, setDraggingNode] = useState<string | null>(null);
  const [dragOffset, setDragOffset] = useState({ x: 0, y: 0 });
  const [connectDrag, setConnectDrag] = useState<DragState | null>(null);
  const [hoverTarget, setHoverTarget] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // The legend permanently covers a meaningful chunk of a phone/tablet
  // screen when it's on by default — collapse it there (still one tap away
  // via the toolbar's eye toggle), matching the app's `lg` desktop-chrome
  // breakpoint used for the sidebar/mobile-header split.
  const [showPanel, setShowPanel] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(min-width: 1024px)").matches
  );
  // The "long-press or double-tap to edit" hint had no dismiss and no
  // auto-hide, so it sat permanently over whatever node happened to render
  // near the top-left — including in fullscreen. Show it once, briefly, then
  // remember it's been seen (same convention as the shortcuts-hint modal in
  // App.tsx) so it never blocks content again.
  const [showMobileEditHint, setShowMobileEditHint] = useState(
    () => typeof window !== "undefined" && !localStorage.getItem("nodes-todo-graph-hint-seen")
  );
  const dismissMobileEditHint = useCallback(() => {
    setShowMobileEditHint(false);
    try {
      localStorage.setItem("nodes-todo-graph-hint-seen", "true");
    } catch {
      // ignore storage errors (private browsing, quota, etc.)
    }
  }, []);
  useEffect(() => {
    if (!showMobileEditHint) return;
    const timer = setTimeout(dismissMobileEditHint, 3500);
    return () => clearTimeout(timer);
  }, [showMobileEditHint, dismissMobileEditHint]);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isCutMode, setIsCutMode] = useState(false);
  const [hoverEdgeKey, setHoverEdgeKey] = useState<string | null>(null);
  const [selectedConnectionId, setSelectedConnectionId] = useState<string | null>(null);
  const [selectedConnectionEdge, setSelectedConnectionEdge] = useState<SelectedConnectionEdge | null>(null);
  const [selectedTodoId, setSelectedTodoId] = useState<string | null>(null);
  const [expandedDescriptionIds, setExpandedDescriptionIds] = useState<Set<string>>(() => new Set());
  const [draftConnectionName, setDraftConnectionName] = useState("");
  const [draftConnectionKind, setDraftConnectionKind] = useState<ConnectionKind>("sequence");
  const [draftTodoTitle, setDraftTodoTitle] = useState("");
  const [draftTodoDescription, setDraftTodoDescription] = useState("");
  const [draftTodoHighPriority, setDraftTodoHighPriority] = useState(false);
  const [draftTodoRecurrenceRule, setDraftTodoRecurrenceRule] = useState<"" | "daily" | "weekly" | "monthly">("");
  const [layoutMode, setLayoutMode] = useState<GraphLayoutMode>(settings.graphDefaultLayout);
  const [isCreatingTodo, setIsCreatingTodo] = useState(false);
  const [isSavingTodoDraft, setIsSavingTodoDraft] = useState(false);
  const [nearBoundary, setNearBoundary] = useState({ right: false, bottom: false });
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressTargetRef = useRef<string | null>(null);
  const dragStartPositionRef = useRef<NodePosition | null>(null);
  const dragPointerTypeRef = useRef<string>("mouse");
  // Mirrors the latest native pointermove clientX/Y synchronously (unlike
  // connectDrag.currentX/Y, which only updates once the rAF-coalesced move
  // below actually runs). A pointerup can legitimately fire before that
  // queued frame executes — the browser dispatches pointer events on its own
  // schedule, not tied to rAF — so computing the release target from stale
  // React state could miss a connect the user visually completed. This ref
  // is what onPointerUp reads instead.
  const lastPointerClientRef = useRef({ x: 0, y: 0 });
  const graphCreateLockRef = useRef<string | null>(null);
  const [zoomScale, setZoomScale] = useState(1);
  const previousNodeHeightsRef = useRef<Map<string, number> | null>(null);
  const previousConnectedAdjacentsRef = useRef<Map<string, AdjPair>>(new Map());
  const previousPositionsRef = useRef<Record<string, NodePosition>>({});
  const [canvasSize, setCanvasSize] = useState({
    w: BASE_CANVAS_W + NORMAL_VIEW_EXTRA_W,
    h: BASE_CANVAS_H + NORMAL_VIEW_EXTRA_H,
  });
  const canvasRef = useRef<HTMLDivElement>(null);
  const graphRef = useRef<HTMLDivElement>(null);
  const lastGraphCreateRef = useRef<{ signature: string; timestamp: number } | null>(null);
  const dedupeGraphTodos = useCallback((items: Todo[]) => {
    const map = new Map<string, Todo>();
    items.forEach((item) => {
      map.set(item.id, item);
    });
    return [...map.values()];
  }, []);
  const todoIdSet = useMemo(() => new Set(todos.map((todo) => todo.id)), [todos]);
  const nextAvailableTodoIds = useMemo(() => {
    const ids = new Set<string>();
    connections.forEach((connection) => {
      const nextId = connection.progress.next_available_item_id;
      if (nextId && todoIdSet.has(nextId)) {
        ids.add(nextId);
      }
    });
    return ids;
  }, [connections, todoIdSet]);
  const nodeHeightById = useMemo(() => {
    const map = new Map<string, number>();
    todos.forEach((todo) => {
      map.set(
        todo.id,
        getTodoNodeHeight(todo, {
          isExpanded: expandedDescriptionIds.has(todo.id),
          isNext: todo.is_completed !== 1 && nextAvailableTodoIds.has(todo.id),
        })
      );
    });
    return map;
  }, [expandedDescriptionIds, nextAvailableTodoIds, todos]);
  const getNodeHeightForId = useCallback(
    (todoId: string) => nodeHeightById.get(todoId) ?? NODE_H,
    [nodeHeightById]
  );
  const graphLeftTopBoundary = isFullscreen ? GRID : LEFT_TOP_BOUNDARY;
  const graphRightBoundary = isFullscreen ? GRID : RIGHT_BOTTOM_BOUNDARY;
  const graphBottomBoundary = isFullscreen ? -FULLSCREEN_BOTTOM_EXTEND : RIGHT_BOTTOM_BOUNDARY;

  // Keep graph group selection valid as groups are deleted/restored in real time.
  useEffect(() => {
    setGroupId((prev) => {
      if (prev && groups.some((g) => g.id === prev)) return prev;
      if (selectedGroupId && groups.some((g) => g.id === selectedGroupId)) {
        return selectedGroupId;
      }
      return groups[0]?.id ?? null;
    });
  }, [groups, selectedGroupId]);

  // Ensure Graph-aks reflects connection changes when opening this view.
  useEffect(() => {
    if (connections.length > 0) return;
    refreshConnections().catch(() => undefined);
  }, [connections.length, refreshConnections]);
  useEffect(() => {
    if (!isCutMode) setHoverEdgeKey(null);
  }, [isCutMode]);
  useEffect(() => {
    setLayoutMode(settings.graphDefaultLayout);
  }, [settings.graphDefaultLayout]);
  useEffect(() => {
    if (!draggingNode) setNearBoundary({ right: false, bottom: false });
  }, [draggingNode]);
  useEffect(() => {
    if (!selectedConnectionId) {
      setSelectedConnectionEdge(null);
    }
  }, [selectedConnectionId]);
  useEffect(() => {
    setExpandedDescriptionIds((prev) => {
      const next = new Set<string>();
      prev.forEach((id) => {
        const todo = todos.find((item) => item.id === id);
        if (todo?.description?.trim()) {
          next.add(id);
        }
      });
      return next.size === prev.size ? prev : next;
    });
  }, [todos]);

  /* ── Load todos ─────────────────────────────────── */

  useEffect(() => {
    if (!groupId) {
      setTodos([]);
      setLoading(false);
      return;
    }
    if (groupId === selectedGroupId) {
      const deduped = dedupeGraphTodos(syncedTodos.filter((t) => !t.deleted_at));
      setTodos((prev) => (sameTodoList(prev, deduped) ? prev : deduped));
      setLoading(false);
      return;
    }
    const load = async () => {
      setLoading(true);
      try {
        const data = await todosApi.list(groupId);
        const deduped = dedupeGraphTodos(data.filter((t) => !t.deleted_at));
        setTodos((prev) => (sameTodoList(prev, deduped) ? prev : deduped));
      } catch {
        setTodos([]);
        toast.error("Failed to load tasks");
      } finally {
        setLoading(false);
      }
    };
    load();
  }, [dedupeGraphTodos, groupId, selectedGroupId, syncedTodos]);

  /* ── Auto-layout ────────────────────────────────── */

  useEffect(() => {
    if (todos.length === 0) return;
    const key = `graph-positions-${groupId}`;
    const stored = localStorage.getItem(key);
    if (stored) {
      try {
        const parsed = JSON.parse(stored);
        const updated = { ...parsed };
        let dirty = false;
        todos.forEach((t, i) => {
          const nodeHeight = getNodeHeightForId(t.id);
          if (!updated[t.id]) {
            const cols = Math.max(3, Math.ceil(Math.sqrt(todos.length)));
            updated[t.id] = {
              x: snapGrid(
                60 + (i % cols) * (NODE_W + 40),
                canvasSize.w - NODE_W - graphRightBoundary,
                graphLeftTopBoundary
              ),
              y: snapGrid(
                60 + Math.floor(i / cols) * (NODE_H + 60),
                canvasSize.h - nodeHeight - graphBottomBoundary,
                graphLeftTopBoundary
              ),
            };
            dirty = true;
          } else {
            const current = updated[t.id] as NodePosition;
            const clampedX = snapGrid(
              current.x,
              canvasSize.w - NODE_W - graphRightBoundary,
              graphLeftTopBoundary
            );
            const clampedY = snapGrid(
              current.y,
              canvasSize.h - nodeHeight - graphBottomBoundary,
              graphLeftTopBoundary
            );
            if (clampedX !== current.x || clampedY !== current.y) {
              updated[t.id] = { x: clampedX, y: clampedY };
              dirty = true;
            }
          }
        });
        setPositions((prev) => (samePositions(prev, updated) ? prev : updated));
        if (dirty) localStorage.setItem(key, JSON.stringify(updated));
        return;
      } catch {
        /* fall through */
      }
    }
    const fresh = buildAutoLayout(todos, connections, canvasSize, layoutMode);
    setPositions(fresh);
    localStorage.setItem(key, JSON.stringify(fresh));
  }, [
    todos,
    groupId,
    canvasSize.w,
    canvasSize.h,
    connections,
    layoutMode,
    getNodeHeightForId,
    graphRightBoundary,
    graphBottomBoundary,
    graphLeftTopBoundary,
  ]);

  const { savePositions, scheduleRemotePush, userMovedSinceLoadRef } = useGraphLayoutSync(groupId, setPositions);

  /* ── Group connections ──────────────────────────── */

  const groupConnections = useMemo(() => {
    const ids = new Set(todos.map((t) => t.id));
    return connections
      .filter((c) => c.items.some((i) => ids.has(i.todo_id)))
      .map((connection) => {
        const sortedItems = connection.items
          .slice()
          .sort((a, b) => (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER))
          .map((item, index) => ({
            ...item,
            position: index,
          }));
        return {
          ...connection,
          items: sortedItems,
        };
      });
  }, [connections, todos]);
  const selectedConnection =
    groupConnections.find((conn) => conn.id === selectedConnectionId) ?? null;
  const selectedTodo = todos.find((todo) => todo.id === selectedTodoId) ?? null;

  useEffect(() => {
    if (!selectedConnection) {
      setDraftConnectionName("");
      setDraftConnectionKind("sequence");
      return;
    }
    setDraftConnectionName(selectedConnection.name ?? "");
    setDraftConnectionKind(selectedConnection.kind);
  }, [selectedConnection]);
  useEffect(() => {
    if (!selectedTodo) {
      setDraftTodoTitle("");
      setDraftTodoDescription("");
      setDraftTodoHighPriority(false);
      setDraftTodoRecurrenceRule("");
      return;
    }
    setDraftTodoTitle(selectedTodo.title);
    setDraftTodoDescription(selectedTodo.description ?? "");
    setDraftTodoHighPriority(selectedTodo.high_priority === 1);
    setDraftTodoRecurrenceRule((selectedTodo.recurrence_rule as "" | "daily" | "weekly" | "monthly" | null) ?? "");
  }, [selectedTodo]);

  const groupEdges = useMemo<GraphEdge[]>(() => {
    return groupConnections.flatMap((conn) =>
      getConnectionEdgePairs(conn)
        .filter((pair) => positions[pair.from] && positions[pair.to])
        .map((pair) => ({
          key: `${conn.id}:${pair.from}:${pair.to}`,
          conn,
          fromId: pair.from,
          toId: pair.to,
        }))
    );
  }, [groupConnections, positions]);

  const connectedAdjacents = useMemo(() => {
    const pairs = new Map<string, AdjPair>();
    for (const edge of groupEdges) {
      const bestTouch = getClosestOppositePortsAt(
        positions,
        edge.fromId,
        edge.toId,
        SNAP_PX,
        getNodeHeightForId
      );
      if (!bestTouch) continue;
      const key = canonicalPairKey(edge.fromId, edge.toId);
      if (pairs.has(key)) continue;
      pairs.set(key, {
        a: edge.fromId < edge.toId ? edge.fromId : edge.toId,
        b: edge.fromId < edge.toId ? edge.toId : edge.fromId,
        axis:
          bestTouch.fromSide === "left" || bestTouch.fromSide === "right"
            ? "x"
            : "y",
      });
    }

    return pairs;
  }, [getNodeHeightForId, groupEdges, positions]);
  useEffect(() => {
    const previousHeights = previousNodeHeightsRef.current;
    const previousAdjacents = previousConnectedAdjacentsRef.current;
    const previousPositions = previousPositionsRef.current;

    if (!previousHeights || draggingNode || previousAdjacents.size === 0) {
      return;
    }

    let hasHeightChange = false;
    for (const todo of todos) {
      if ((previousHeights.get(todo.id) ?? NODE_H) !== getNodeHeightForId(todo.id)) {
        hasHeightChange = true;
        break;
      }
    }
    if (!hasHeightChange) {
      return;
    }

    const next = reattachAfterResize(positions, previousPositions, previousAdjacents, getNodeHeightForId);
    if (!next) return;
    setPositions(next);
    savePositions(next);
  }, [draggingNode, getNodeHeightForId, positions, savePositions, todos]);
  useEffect(() => {
    if (draggingNode || connectedAdjacents.size === 0) return;

    const next = snapTouchingCards(positions, connectedAdjacents, getNodeHeightForId);
    if (!next) return;
    setPositions(next);
    savePositions(next);
  }, [connectedAdjacents, draggingNode, getNodeHeightForId, positions, savePositions]);
  useEffect(() => {
    previousNodeHeightsRef.current = new Map(nodeHeightById);
    previousConnectedAdjacentsRef.current = new Map(connectedAdjacents);
    previousPositionsRef.current = { ...positions };
  }, [connectedAdjacents, nodeHeightById, positions]);

  const fusedGraph = useMemo(() => {
    const graph = new Map<string, Set<string>>();
    for (const [, p] of connectedAdjacents.entries()) {
      if (!graph.has(p.a)) graph.set(p.a, new Set());
      if (!graph.has(p.b)) graph.set(p.b, new Set());
      graph.get(p.a)!.add(p.b);
      graph.get(p.b)!.add(p.a);
    }
    return graph;
  }, [connectedAdjacents]);

  const sharedAdjacentPorts = useMemo(() => {
    const hidden = new Set<string>();
    const shared: Array<{ key: string; x: number; y: number }> = [];

    for (const [, pair] of connectedAdjacents.entries()) {
      const pa = positions[pair.a];
      const pb = positions[pair.b];
      if (!pa || !pb) continue;

      let firstId = pair.a;
      let firstSide: PortSide = "right";
      let secondId = pair.b;
      let secondSide: PortSide = "left";

      if (pair.axis === "x") {
        if (pa.x <= pb.x) {
          firstId = pair.a;
          firstSide = "right";
          secondId = pair.b;
          secondSide = "left";
        } else {
          firstId = pair.b;
          firstSide = "right";
          secondId = pair.a;
          secondSide = "left";
        }
      } else {
        if (pa.y <= pb.y) {
          firstId = pair.a;
          firstSide = "bottom";
          secondId = pair.b;
          secondSide = "top";
        } else {
          firstId = pair.b;
          firstSide = "bottom";
          secondId = pair.a;
          secondSide = "top";
        }
      }

      const firstPort = getPortAt(positions, firstId, firstSide, getNodeHeightForId);
      const secondPort = getPortAt(positions, secondId, secondSide, getNodeHeightForId);
      if (!firstPort || !secondPort) continue;

      hidden.add(`${firstId}:${firstSide}`);
      hidden.add(`${secondId}:${secondSide}`);

      shared.push({
        key: canonicalPairKey(pair.a, pair.b),
        x: (firstPort.x + secondPort.x) / 2,
        y: (firstPort.y + secondPort.y) / 2,
      });
    }

    return { hidden, shared };
  }, [connectedAdjacents, getNodeHeightForId, positions]);

  const getFusedComponent = useCallback(
    (startId: string) => {
      const seen = new Set<string>();
      const stack = [startId];
      while (stack.length) {
        const id = stack.pop()!;
        if (seen.has(id)) continue;
        seen.add(id);
        const next = fusedGraph.get(id);
        if (!next) continue;
        for (const n of next) {
          if (!seen.has(n)) stack.push(n);
        }
      }
      return [...seen];
    },
    [fusedGraph]
  );

  const nodeRects = useMemo(
    () =>
      todos
        .filter((t) => positions[t.id])
        .map((t) => {
          const p = positions[t.id]!;
          return {
            id: t.id,
            left: p.x - 8,
            top: p.y - 8,
            right: p.x + NODE_W + 8,
            bottom: p.y + getNodeHeightForId(t.id) + 8,
          };
        }),
    [getNodeHeightForId, todos, positions]
  );

  const todoIds = useMemo(() => todos.map((t) => t.id), [todos]);

  const overlapArea = (
    idA: string,
    idB: string,
    a: NodePosition | undefined,
    b: NodePosition | undefined
  ) => {
    if (!a || !b) return 0;
    const heightA = getNodeHeightForId(idA);
    const heightB = getNodeHeightForId(idB);
    const left = Math.max(a.x, b.x);
    const right = Math.min(a.x + NODE_W, b.x + NODE_W);
    const top = Math.max(a.y, b.y);
    const bottom = Math.min(a.y + heightA, b.y + heightB);
    const w = right - left;
    const h = bottom - top;
    if (w <= OVERLAP_EPS || h <= OVERLAP_EPS) return 0;
    return w * h;
  };

  const movingOverlapArea = useCallback(
    (pos: Record<string, NodePosition>, movingIds: Set<string>) => {
      let total = 0;
      // Cheap AABB-proximity pre-filter: a node further than this from the
      // moving node can't possibly overlap it, so skip the (still fast, but
      // this runs for every other node on every drag frame) intersection
      // math for anything clearly out of range.
      const PROXIMITY_MARGIN = NODE_W + 400;
      for (const id of movingIds) {
        const a = pos[id];
        if (!a) continue;
        for (const otherId of todoIds) {
          if (id === otherId || movingIds.has(otherId)) continue;
          const b = pos[otherId];
          if (!b) continue;
          if (Math.abs(b.x - a.x) > PROXIMITY_MARGIN || Math.abs(b.y - a.y) > PROXIMITY_MARGIN) continue;
          total += overlapArea(id, otherId, a, b);
        }
      }
      return total;
    },
    [getNodeHeightForId, todoIds]
  );

  /* ── Port helpers ───────────────────────────────── */

  const getPort = (
    todoId: string,
    side: PortSide
  ): { x: number; y: number } | null => {
    return getPortAt(positions, todoId, side, getNodeHeightForId);
  };

  const edgePortMap = useMemo(
    () => routeEdges(groupEdges, positions, nodeRects, getNodeHeightForId, Boolean(draggingNode)),
    [groupEdges, positions, nodeRects, getNodeHeightForId, draggingNode]
  );
  const drawnEdges = useMemo(
    () => drawEdges(groupEdges, edgePortMap, connectedAdjacents, positions, getNodeHeightForId),
    [groupEdges, edgePortMap, connectedAdjacents, positions, getNodeHeightForId]
  );

  const portFillByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const conn of groupConnections) {
      for (let i = 0; i < conn.items.length - 1; i++) {
        const item = conn.items[i]!;
        const next = conn.items[i + 1]!;
        const edgeKey = `${conn.id}:${item.todo_id}:${next.todo_id}`;
        const ports = edgePortMap.get(edgeKey);
        if (!ports) continue;

        const itemDone = item.is_completed === 1;
        const nextDone = next.is_completed === 1;
        const isHoverCut = isCutMode && hoverEdgeKey === edgeKey;

        const fromColor = isHoverCut
          ? "rgb(239,68,68)"
          : itemDone
          ? "rgb(16,185,129)"
          : "rgb(99,102,241)";
        const toColor = isHoverCut
          ? "rgb(239,68,68)"
          : nextDone
          ? "rgb(16,185,129)"
          : "rgb(99,102,241)";

        map.set(`${item.todo_id}:${ports.from.side}`, fromColor);
        map.set(`${next.todo_id}:${ports.to.side}`, toColor);
      }
    }
    return map;
  }, [groupConnections, edgePortMap, hoverEdgeKey, isCutMode]);

  /* ── Drag: move node ────────────────────────────── */

  const clearLongPress = useCallback(() => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressTargetRef.current = null;
  }, []);

  // Shared by the header's immediate drag-start and the card-wide
  // movement-promotion below, so both begin a drag identically.
  const beginNodeDrag = useCallback(
    (clientX: number, clientY: number, pointerType: string, id: string) => {
      const p = positions[id];
      if (!p) return;
      userMovedSinceLoadRef.current = true;
      dragStartPositionRef.current = { x: p.x, y: p.y };
      dragPointerTypeRef.current = pointerType;
      const rect = canvasRef.current?.getBoundingClientRect();
      const scrollLeft = canvasRef.current?.scrollLeft ?? 0;
      const scrollTop = canvasRef.current?.scrollTop ?? 0;
      const contentX = (clientX - (rect?.left ?? 0) + scrollLeft) / zoomScale;
      const contentY = (clientY - (rect?.top ?? 0) + scrollTop) / zoomScale;
      setDraggingNode(id);
      setDragOffset({
        x: contentX - p.x,
        y: contentY - p.y,
      });
    },
    [positions, zoomScale]
  );

  const onNodeDown = (e: ReactPointerEvent, id: string) => {
    e.preventDefault();
    e.stopPropagation();
    if ("pointerId" in e) {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    }
    beginNodeDrag(e.clientX, e.clientY, e.pointerType, id);
  };

  // Only the header strip has its own onPointerDown drag handle. On a small
  // phone viewport a node is frequently scrolled so only its lower portion
  // (no header) is visible, making it impossible to grab at all from there.
  // So the rest of the card also accepts touch/pen drags — disambiguated
  // from the long-press-to-edit gesture by movement: holding still opens the
  // inspector (existing behavior), moving beyond a small threshold before
  // that fires promotes straight into a node drag instead.
  const CARD_DRAG_PROMOTE_PX = 8;

  const onNodeCardPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>, id: string) => {
      if (e.pointerType !== "touch" && e.pointerType !== "pen") return;
      clearLongPress();
      longPressTargetRef.current = id;
      const startX = e.clientX;
      const startY = e.clientY;
      const pointerId = e.pointerId;
      const target = e.currentTarget;

      const cleanupPromotionWatch = () => {
        window.removeEventListener("pointermove", onMoveBeforeLongPress);
        window.removeEventListener("pointerup", cleanupPromotionWatch);
        window.removeEventListener("pointercancel", cleanupPromotionWatch);
      };

      function onMoveBeforeLongPress(moveEvent: PointerEvent) {
        if (moveEvent.pointerId !== pointerId) return;
        const dx = moveEvent.clientX - startX;
        const dy = moveEvent.clientY - startY;
        if (Math.hypot(dx, dy) <= CARD_DRAG_PROMOTE_PX) return;
        cleanupPromotionWatch();
        clearLongPress();
        target.setPointerCapture?.(pointerId);
        beginNodeDrag(moveEvent.clientX, moveEvent.clientY, moveEvent.pointerType, id);
      }

      window.addEventListener("pointermove", onMoveBeforeLongPress);
      window.addEventListener("pointerup", cleanupPromotionWatch);
      window.addEventListener("pointercancel", cleanupPromotionWatch);

      longPressTimerRef.current = setTimeout(() => {
        cleanupPromotionWatch();
        if (draggingNode || longPressTargetRef.current !== id) return;
        setIsCreatingTodo(false);
        setSelectedTodoId(id);
        setSelectedConnectionId(null);
        clearLongPress();
      }, 420);
    },
    [beginNodeDrag, clearLongPress, draggingNode]
  );

  /* ── Drag: connect ──────────────────────────────── */

  const onPortDown = (
    e: ReactPointerEvent,
    todoId: string,
    side: "left" | "right" | "top" | "bottom"
  ) => {
    e.preventDefault();
    e.stopPropagation();
    if ("pointerId" in e) {
      // Matches onNodeDown — without explicit capture a finger dragging off
      // the small port hit-target can lose the gesture on some Android
      // WebViews (touch normally gets implicit capture, but pen/some
      // browsers don't reliably provide it).
      e.currentTarget.setPointerCapture?.(e.pointerId);
    }
    lastPointerClientRef.current = { x: e.clientX, y: e.clientY };
    setConnectDrag({
      fromTodoId: todoId,
      fromPortSide: side,
      startX: e.clientX,
      startY: e.clientY,
      currentX: e.clientX,
      currentY: e.clientY,
      pointerType: e.pointerType,
    });
  };

  const getDragBounds = useCallback((todoId: string) => {
    const nodeHeight = getNodeHeightForId(todoId);
    const minX = graphLeftTopBoundary;
    const minY = graphLeftTopBoundary;
    const maxX = canvasSize.w - NODE_W - graphRightBoundary;
    const maxY = canvasSize.h - nodeHeight - graphBottomBoundary;

    return {
      minX,
      minY,
      maxX: Math.max(minX, maxX),
      maxY: Math.max(minY, maxY),
    };
  }, [canvasSize.w, canvasSize.h, getNodeHeightForId, graphBottomBoundary, graphLeftTopBoundary, graphRightBoundary]);

  const clampScrollAtMaxZoomOut = useCallback(() => {
    const el = canvasRef.current;
    if (!el) return;
    if (zoomScale > MIN_ZOOM + 0.0001) return;

    // Hard-cap right/bottom scroll at canvas edge when fully zoomed out.
    const maxScrollLeft = Math.max(0, canvasSize.w * zoomScale - el.clientWidth);
    const maxScrollTop = Math.max(0, canvasSize.h * zoomScale - el.clientHeight);

    if (el.scrollLeft > maxScrollLeft) el.scrollLeft = maxScrollLeft;
    if (el.scrollTop > maxScrollTop) el.scrollTop = maxScrollTop;
  }, [canvasSize.w, canvasSize.h, zoomScale]);

  const applyEdgeResistance = (raw: number, max: number) => {
    const zone = GRID * 1.5;
    const start = max - zone;
    if (raw <= start) return raw;
    // Compress movement inside the last zone for a magnetic stop feel.
    return start + (raw - start) * 0.28;
  };

  const findPortOverlapTarget = useCallback(
    (pointerClientX: number, pointerClientY: number, sourceTodoId: string, pointerType?: string) => {
      const rect = canvasRef.current?.getBoundingClientRect();
      const scrollLeft = canvasRef.current?.scrollLeft ?? 0;
      const scrollTop = canvasRef.current?.scrollTop ?? 0;
      const pointerX = (pointerClientX - (rect?.left ?? 0) + scrollLeft) / zoomScale;
      const pointerY = (pointerClientY - (rect?.top ?? 0) + scrollTop) / zoomScale;
      const connectThreshold = getPortConnectThreshold(pointerType, zoomScale);

      let bestTodoId: string | null = null;
      let bestDist = Number.POSITIVE_INFINITY;

      for (const todo of todos) {
        if (todo.id === sourceTodoId) continue;
        for (const side of PORT_SIDES) {
          const port = getPortAt(positions, todo.id, side, getNodeHeightForId);
          if (!port) continue;
          const dist = Math.hypot(port.x - pointerX, port.y - pointerY);
          if (dist <= connectThreshold && dist < bestDist) {
            bestDist = dist;
            bestTodoId = todo.id;
          }
        }
      }

      return bestTodoId;
    },
    [getNodeHeightForId, positions, todos, zoomScale]
  );

  /* ── Global pointer handlers ────────────────────── */

  const processPointerMove = useCallback(
    (e: PointerEvent) => {
    if (draggingNode) {
      const rect = canvasRef.current?.getBoundingClientRect();
      const scrollLeft = canvasRef.current?.scrollLeft ?? 0;
      const scrollTop = canvasRef.current?.scrollTop ?? 0;
      const rawX = (e.clientX - (rect?.left ?? 0) + scrollLeft) / zoomScale - dragOffset.x;
      const rawY = (e.clientY - (rect?.top ?? 0) + scrollTop) / zoomScale - dragOffset.y;
      // Clamp to current canvas limits, mirroring top/left boundary behavior
      const { minX, minY, maxX: maxNodeX, maxY: maxNodeY } = getDragBounds(draggingNode);
      const resistedX = applyEdgeResistance(rawX, maxNodeX);
      const resistedY = applyEdgeResistance(rawY, maxNodeY);
      const clampedX = Math.min(Math.max(resistedX, minX), maxNodeX);
      const clampedY = Math.min(Math.max(resistedY, minY), maxNodeY);
      const nearRight = maxNodeX - clampedX <= GRID;
      const nearBottom = maxNodeY - clampedY <= GRID;
      setNearBoundary({ right: nearRight, bottom: nearBottom });
      const fused = getFusedComponent(draggingNode);
      setPositions((prev) => {
        const prevPos = prev[draggingNode];
        if (!prevPos) return prev;
        const movingIds = new Set(fused);
        const nextX = snapGrid(clampedX, maxNodeX, graphLeftTopBoundary);
        const nextY = snapGrid(clampedY, maxNodeY, graphLeftTopBoundary);
        const deltaX = nextX - prevPos.x;
        const deltaY = nextY - prevPos.y;
        if (deltaX === 0 && deltaY === 0) return prev;

        const updated = { ...prev };
        for (const id of fused) {
          const p = prev[id];
          if (!p) continue;
          const nodeMaxY = canvasSize.h - getNodeHeightForId(id) - graphBottomBoundary;
          updated[id] = {
            x: snapGrid(p.x + deltaX, maxNodeX, graphLeftTopBoundary),
            y: snapGrid(p.y + deltaY, nodeMaxY, graphLeftTopBoundary),
          };
        }
        const prevOverlap = movingOverlapArea(prev, movingIds);
        const nextOverlap = movingOverlapArea(updated, movingIds);
        if (nextOverlap > prevOverlap + 0.1) return prev;
        return updated;
      });
    }
      if (connectDrag) {
        setConnectDrag((prev) =>
          prev && (prev.currentX !== e.clientX || prev.currentY !== e.clientY)
            ? { ...prev, currentX: e.clientX, currentY: e.clientY }
            : prev
        );
        setHoverTarget(
          findPortOverlapTarget(e.clientX, e.clientY, connectDrag.fromTodoId, connectDrag.pointerType)
        );
      }
    },
    [
      draggingNode,
      dragOffset,
      connectDrag,
      findPortOverlapTarget,
      getFusedComponent,
      getDragBounds,
      getNodeHeightForId,
      movingOverlapArea,
      canvasSize.h,
      zoomScale,
      graphBottomBoundary,
      graphLeftTopBoundary,
    ]
  );

  // The browser can deliver pointermove faster than we paint; running the
  // full drag/connect-hover logic (which touches edgePortMap's routing
  // recompute) on every single event causes visible jank on lower-powered
  // devices. Coalesce to at most one processed move per animation frame,
  // always using the latest pointer position.
  const pendingPointerMoveRef = useRef<PointerEvent | null>(null);
  const pointerMoveRafRef = useRef<number | null>(null);
  const onPointerMove = useCallback(
    (e: PointerEvent) => {
      lastPointerClientRef.current = { x: e.clientX, y: e.clientY };
      pendingPointerMoveRef.current = e;
      if (pointerMoveRafRef.current !== null) return;
      pointerMoveRafRef.current = requestAnimationFrame(() => {
        pointerMoveRafRef.current = null;
        const pending = pendingPointerMoveRef.current;
        pendingPointerMoveRef.current = null;
        if (pending) processPointerMove(pending);
      });
    },
    [processPointerMove]
  );

  const onPointerUp = useCallback(() => {
    if (pointerMoveRafRef.current !== null) {
      cancelAnimationFrame(pointerMoveRafRef.current);
      pointerMoveRafRef.current = null;
    }
    pendingPointerMoveRef.current = null;
    clearLongPress();
    if (draggingNode) {
      const moved = draggingNode;
      const fused = getFusedComponent(moved);
      const fusedSet = new Set(fused);
      const startPosition = dragStartPositionRef.current;
      const endPosition = positions[moved];
      const didNodeMove =
        !!startPosition &&
        !!endPosition &&
        (startPosition.x !== endPosition.x || startPosition.y !== endPosition.y);

      const connectThreshold = getPortConnectThreshold(dragPointerTypeRef.current, zoomScale);
      let portTouchFrom: string | null = null;
      let portTouchTo: string | null = null;
      let portTouchBestDist = Number.POSITIVE_INFINITY;

      for (const fromId of fused) {
        for (const todo of todos) {
          const toId = todo.id;
          if (fusedSet.has(toId)) continue;
          const touch = getClosestAnyPortsAt(
            positions,
            fromId,
            toId,
            connectThreshold,
            getNodeHeightForId
          );
          if (!touch) continue;
          if (touch.dist < portTouchBestDist) {
            portTouchBestDist = touch.dist;
            portTouchFrom = fromId;
            portTouchTo = toId;
          }
        }
      }

      // Save positions as-is (no snapping)
      savePositions(positions);
      setNearBoundary({ right: false, bottom: false });
      setDraggingNode(null);
      dragStartPositionRef.current = null;

      if (didNodeMove) {
        setLayoutMode("smart");
      }

      // Connect if ports overlapped — createConnection handles "already connected" silently
      if (portTouchFrom && portTouchTo) {
        createConnection(portTouchFrom, portTouchTo);
      }
    }
    if (connectDrag) {
      // Always resolve against the freshest known pointer position (the
      // ref), not connectDrag.currentX/Y or hoverTarget — both are only as
      // current as the last *processed* (rAF-coalesced) move, and a release
      // can land before that frame runs.
      const releaseTarget = findPortOverlapTarget(
        lastPointerClientRef.current.x,
        lastPointerClientRef.current.y,
        connectDrag.fromTodoId,
        connectDrag.pointerType
      );
      if (releaseTarget) {
        createConnection(connectDrag.fromTodoId, releaseTarget);
      }
      setConnectDrag(null);
      setHoverTarget(null);
    }
  }, [
    clearLongPress,
    draggingNode,
    connectDrag,
    positions,
    savePositions,
    findPortOverlapTarget,
    getFusedComponent,
    getNodeHeightForId,
    todos,
    zoomScale,
    setLayoutMode,
  ]);

  useEffect(() => {
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      if (pointerMoveRafRef.current !== null) {
        cancelAnimationFrame(pointerMoveRafRef.current);
        pointerMoveRafRef.current = null;
      }
      pendingPointerMoveRef.current = null;
    };
  }, [onPointerMove, onPointerUp]);

  useEffect(() => () => clearLongPress(), [clearLongPress]);

  useEffect(() => {
    const syncFullscreen = () => {
      setIsFullscreen(document.fullscreenElement === graphRef.current);
    };
    document.addEventListener("fullscreenchange", syncFullscreen);
    return () => document.removeEventListener("fullscreenchange", syncFullscreen);
  }, []);
  useEffect(() => {
    if (!isFullscreen) setZoomScale(1);
  }, [isFullscreen]);
  useEffect(() => {
    clampScrollAtMaxZoomOut();
  }, [clampScrollAtMaxZoomOut]);

  useEffect(() => {
    if (draggingNode) return;
    const viewW = canvasRef.current?.clientWidth ?? 0;
    const viewH = canvasRef.current?.clientHeight ?? 0;
    const maxX = Math.max(
      0,
      ...Object.values(positions).map((p) => p.x + NODE_W + 220)
    );
    const maxY = Math.max(
      0,
      ...Object.entries(positions).map(([id, p]) => p.y + getNodeHeightForId(id) + 220)
    );

    const minCanvasW = isFullscreen
      ? BASE_CANVAS_W
      : BASE_CANVAS_W + NORMAL_VIEW_EXTRA_W;
    const minCanvasH = isFullscreen
      ? BASE_CANVAS_H
      : BASE_CANVAS_H + NORMAL_VIEW_EXTRA_H;

    const nextW = snapGrid(
      Math.min(isFullscreen ? FULLSCREEN_MAX_CANVAS_W : MAX_CANVAS_W, Math.max(minCanvasW, viewW + 220, maxX)),
      Number.MAX_SAFE_INTEGER
    );
    const nextH = snapGrid(
      Math.min(isFullscreen ? FULLSCREEN_MAX_CANVAS_H : MAX_CANVAS_H, Math.max(minCanvasH, viewH + 220, maxY)),
      Number.MAX_SAFE_INTEGER
    );

    setCanvasSize((prev) =>
      prev.w !== nextW || prev.h !== nextH ? { w: nextW, h: nextH } : prev
    );
  }, [positions, isFullscreen, draggingNode, getNodeHeightForId]);

  // The non-fullscreen canvas height used to be a hardcoded `calc(100vh -
  // 210px)` guess that didn't account for the mobile-only header App.tsx adds
  // below the `lg` breakpoint, so on phones the canvas could be taller than
  // the space actually available and get clipped or force page scroll.
  // Measure the real gap instead: viewport height minus wherever this
  // element actually starts. window.visualViewport tracks mobile Safari's
  // dynamic toolbar so the canvas doesn't jump as it shows/hides.
  const [measuredCanvasHeight, setMeasuredCanvasHeight] = useState<number | null>(null);
  useEffect(() => {
    if (isFullscreen) return;
    const el = graphRef.current;
    if (!el) return;

    const recompute = () => {
      const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
      const top = el.getBoundingClientRect().top;
      const bottomPadding = 16;
      const available = viewportHeight - top - bottomPadding;
      setMeasuredCanvasHeight(Math.max(320, Math.round(available)));
    };

    recompute();
    window.addEventListener("resize", recompute);
    window.visualViewport?.addEventListener("resize", recompute);
    const observer = new ResizeObserver(recompute);
    observer.observe(el);
    return () => {
      window.removeEventListener("resize", recompute);
      window.visualViewport?.removeEventListener("resize", recompute);
      observer.disconnect();
    };
  }, [isFullscreen, groupId, groups.length, todos.length]);

  /* ── Create connection ──────────────────────────── */

  const createConnection = async (fromId: string, toId: string) => {
    try {
      const byTodo = (todoId: string) =>
        groupConnections.filter((c) =>
          c.items.some((item) => item.todo_id === todoId)
        );

      const fromConns = byTodo(fromId);
      const toConns = byTodo(toId);
      const shared = fromConns.find((fc) => toConns.some((tc) => tc.id === fc.id));

      if (shared) {
        toast("Already connected in the same chain");
        return;
      }

      const fromConn = fromConns[0];
      const toConn = toConns[0];

      if (fromConn && !toConn) {
        const updated = await connectionsApi.addItem(fromConn.id, toId, fromConn.kind === "branch" ? fromId : undefined);
        applyConnectionUpsert(updated);
        toast.success("Connected!");
        return;
      }

      if (!fromConn && toConn) {
        const updated = await connectionsApi.addItem(toConn.id, fromId, toConn.kind === "branch" ? toId : undefined);
        applyConnectionUpsert(updated);
        toast.success("Connected!");
        return;
      }

      if (!fromConn && !toConn) {
        const created = await connectionsApi.create([fromId, toId]);
        applyConnectionUpsert(created);
        toast.success("Connected!");
        return;
      }

      if (fromConn && toConn && fromConn.id !== toConn.id) {
        const merged = await connectionsApi.merge(fromId, toId);
        applyConnectionUpsert(merged, [fromConn.id, toConn.id]);
        toast.success("Connections merged");
        return;
      }

      toast.error("Failed to connect tasks");
    } catch (e: unknown) {
      toast.error(
        e instanceof Error ? e.message : "Failed to create connection"
      );
    }
  };

  const cutEdge = async (connectionId: string, fromId: string, toId: string) => {
    try {
      const connection = groupConnections.find((item) => item.id === connectionId) ?? null;
      if (!connection) {
        throw new Error("Connection not found");
      }

      if (connection.kind === "branch") {
        const branchTodoId = getBranchEdgeChildTodoId(connection, fromId, toId);

        if (!branchTodoId) {
          throw new Error("Select a direct parent-child branch edge.");
        }

        await connectionsApi.removeItem(connectionId, branchTodoId);
      } else {
        await connectionsApi.cut(connectionId, fromId, toId);
      }

      if (selectedConnectionId === connectionId) {
        setSelectedConnectionId(null);
        setSelectedConnectionEdge(null);
      }
      queueGraphRefresh({ connections: true });
      toast.success(connection.kind === "branch" ? "Branch edge removed" : "Connection cut");
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : "Failed to cut connection");
    }
  };

  const queueGraphRefresh = useCallback(
    ({ todos: shouldRefreshTodos = false, connections: shouldRefreshConnections = false }) => {
      if (shouldRefreshTodos) {
        void refreshTodos().catch(() => undefined);
      }
      if (shouldRefreshConnections) {
        void refreshConnections().catch(() => undefined);
      }
    },
    [refreshConnections, refreshTodos]
  );

  /* ── Toggle todo ────────────────────────────────── */

  const handleToggle = async (todoId: string) => {
    try {
      const updated = await todosApi.toggleComplete(todoId);
      setTodos((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      queueGraphRefresh({ todos: true, connections: true });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to toggle");
    }
  };

  const applyLayout = useCallback(
    (mode: GraphLayoutMode) => {
      const nextPositions = buildAutoLayout(todos, connections, canvasSize, mode);
      setLayoutMode(mode);
      setPositions(nextPositions);
      if (groupId) {
        localStorage.setItem(`graph-positions-${groupId}`, JSON.stringify(nextPositions));
        scheduleRemotePush(nextPositions);
      }
      toast.success(`${layoutLabelMap[mode]} layout applied`);
    },
    [todos, connections, canvasSize, groupId, scheduleRemotePush]
  );

  const handleSaveSelectedConnection = async () => {
    if (!selectedConnection) return;
    try {
      await connectionsApi.update(selectedConnection.id, {
        name: draftConnectionName.trim() || null,
        kind: draftConnectionKind,
      });
      queueGraphRefresh({ connections: true });
      toast.success("Connection updated");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to update connection");
    }
  };

  const openConnectionEdgeInspector = useCallback(
    (connectionId: string, fromId: string, toId: string) => {
      setIsCreatingTodo(false);
      setSelectedTodoId(null);
      setSelectedConnectionId(connectionId);
      setSelectedConnectionEdge({ connectionId, fromId, toId });
    },
    []
  );

  const openTodoInspector = useCallback((todoId: string) => {
    setIsCreatingTodo(false);
    setSelectedConnectionId(null);
    setSelectedTodoId(todoId);
  }, []);
  const toggleDescription = useCallback((todoId: string) => {
    setExpandedDescriptionIds((prev) => {
      const next = new Set(prev);
      if (next.has(todoId)) {
        next.delete(todoId);
      } else {
        next.add(todoId);
      }
      return next;
    });
  }, []);

  const handleDeleteSelectedConnection = async () => {
    if (!selectedConnection) return;
    try {
      if (!selectedConnectionEdge || selectedConnectionEdge.connectionId !== selectedConnection.id) {
        throw new Error("Select a specific edge first, then use Delete connection.");
      }

      const { fromId, toId } = selectedConnectionEdge;
      const fromIndex = selectedConnection.items.findIndex((item) => item.todo_id === fromId);
      const toIndex = selectedConnection.items.findIndex((item) => item.todo_id === toId);
      const isAdjacent = fromIndex !== -1 && toIndex !== -1 && Math.abs(fromIndex - toIndex) === 1;

      if (selectedConnection.kind === "branch") {
        const branchTodoId = getBranchEdgeChildTodoId(selectedConnection, fromId, toId);
        if (!branchTodoId) {
          throw new Error("Select a direct parent-child branch edge.");
        }
        await connectionsApi.removeItem(selectedConnection.id, branchTodoId);
      } else if (isAdjacent) {
        await connectionsApi.cut(selectedConnection.id, fromId, toId);
      } else {
        throw new Error("This edge cannot be removed directly. Try cut mode on an adjacent edge.");
      }

      setSelectedConnectionId(null);
      setSelectedConnectionEdge(null);
      queueGraphRefresh({ connections: true });
      toast.success("Selected edge deleted");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to delete connection");
    }
  };

  const handleDeleteConnectedGroup = async () => {
    if (!selectedConnection || selectedConnection.items.length === 0) return;
    try {
      const fusedTodoIds = new Set(getFusedComponent(selectedConnection.items[0]!.todo_id));
      const connectionIds = groupConnections
        .filter((conn) => conn.items.some((item) => fusedTodoIds.has(item.todo_id)))
        .map((conn) => conn.id);
      await Promise.all(connectionIds.map((connectionId) => connectionsApi.delete(connectionId)));
      setSelectedConnectionId(null);
      setSelectedConnectionEdge(null);
      queueGraphRefresh({ connections: true });
      toast.success("Connected group deleted");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to delete connected group");
    }
  };

  const handleSaveSelectedTodo = async () => {
    if (isSavingTodoDraft) return;
    if (isCreatingTodo) {
      if (!groupId) return;
      try {
        setIsSavingTodoDraft(true);
        const title = draftTodoTitle.trim() || "New graph task";
        const description = draftTodoDescription.trim() || "";
        const signature = `${groupId}::${title}::${description}`;
        if (graphCreateLockRef.current === signature) {
          return;
        }
        const lastCreate = lastGraphCreateRef.current;
        if (
          lastCreate &&
          lastCreate.signature === signature &&
          Date.now() - lastCreate.timestamp < 3000
        ) {
          setIsCreatingTodo(false);
          setSelectedTodoId(null);
          setSelectedConnectionId(null);
          return;
        }
        graphCreateLockRef.current = signature;
        const created = await todosApi.create(groupId, title, draftTodoDescription.trim() || undefined, {
          high_priority: draftTodoHighPriority,
          recurrence_rule: draftTodoRecurrenceRule || null,
        });
        lastGraphCreateRef.current = { signature, timestamp: Date.now() };
        setTodos((prev) => dedupeGraphTodos([...prev, created]));
        setIsCreatingTodo(false);
        setSelectedTodoId(null);
        setSelectedConnectionId(null);
        queueGraphRefresh({ todos: true });
        const createdNodeHeight = getTodoNodeHeight(created);
        const nextPos = {
          x: snapGrid(
            120 + (todos.length % 4) * 220,
            canvasSize.w - NODE_W - graphRightBoundary,
            graphLeftTopBoundary
          ),
          y: snapGrid(
            100 + Math.floor(todos.length / 4) * 120,
            canvasSize.h - createdNodeHeight - graphBottomBoundary,
            graphLeftTopBoundary
          ),
        };
        setPositions((prev) => {
          const next = { ...prev, [created.id]: nextPos };
          savePositions(next);
          return next;
        });
        toast.success("Task added to GraphPlan");
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Failed to create task");
      } finally {
        graphCreateLockRef.current = null;
        setIsSavingTodoDraft(false);
      }
      return;
    }
    if (!selectedTodo) return;
    try {
      setIsSavingTodoDraft(true);
      const updated = await todosApi.update(selectedTodo.id, {
        title: draftTodoTitle.trim() || selectedTodo.title,
        description: draftTodoDescription.trim() || null,
        high_priority: draftTodoHighPriority,
        recurrence_rule: draftTodoRecurrenceRule || null,
      });
      setTodos((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      setIsCreatingTodo(false);
      setSelectedTodoId(null);
      queueGraphRefresh({ todos: true });
      toast.success("Task updated");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to update task");
    } finally {
      setIsSavingTodoDraft(false);
    }
  };

  const handleDeleteSelectedTodo = async () => {
    if (!selectedTodo) return;
    try {
      await todosApi.delete(selectedTodo.id);
      setIsCreatingTodo(false);
      setSelectedTodoId(null);
      setTodos((prev) => prev.filter((item) => item.id !== selectedTodo.id));
      queueGraphRefresh({ todos: true, connections: true });
      toast.success("Task moved to trash");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to delete task");
    }
  };

  const handleQuickAddTodo = useCallback(() => {
    setIsCreatingTodo(true);
    setSelectedTodoId(null);
    setSelectedConnectionId(null);
    setDraftTodoTitle("");
    setDraftTodoDescription("");
    setDraftTodoHighPriority(false);
    setDraftTodoRecurrenceRule("");
  }, []);

  const handleCloseTodoInspector = useCallback(() => {
    if (isSavingTodoDraft) return;
    setIsCreatingTodo(false);
    setSelectedTodoId(null);
  }, [isSavingTodoDraft]);

  const toggleFullscreen = async () => {
    try {
      if (!document.fullscreenElement) {
        await graphRef.current?.requestFullscreen();
      } else if (document.fullscreenElement === graphRef.current) {
        await document.exitFullscreen();
      }
    } catch {
      toast.error("Fullscreen not available");
    }
  };

  const toggleCutMode = () => {
    const next = !isCutMode;
    setIsCutMode(next);
    if (next) {
      toast("Cut mode: click an edge to disconnect", { id: "cut-mode" });
    }
  };

  useEffect(() => {
    const handler = () => {
      void toggleFullscreen();
    };
    window.addEventListener("nodes:graph:toggle-fullscreen", handler as EventListener);
    return () => {
      window.removeEventListener("nodes:graph:toggle-fullscreen", handler as EventListener);
    };
  }, [toggleFullscreen]);

  /* ── Derived ────────────────────────────────────── */

  const currentGroup = groups.find((g) => g.id === groupId);

  const { connectionCount, connectionOrder, completionOrder } = useMemo(() => {
    const counts: Record<string, number> = {};
    // Per-chain position: 1-based index of this todo within its own connection chain.
    // If a todo appears in multiple chains, the first chain's index wins.
    const order: Record<string, number> = {};

    for (const edge of groupEdges) {
      counts[edge.fromId] = (counts[edge.fromId] ?? 0) + 1;
      counts[edge.toId] = (counts[edge.toId] ?? 0) + 1;
    }

    for (const conn of groupConnections) {
      conn.items.forEach((item, idx) => {
        if (!(item.todo_id in order)) {
          order[item.todo_id] = idx + 1;
        }
      });
    }

    // completionOrder: within each chain, rank completed items by completion time.
    // Each chain is numbered independently starting from 1.
    const completeOrder: Record<string, number> = {};
    for (const conn of groupConnections) {
      const completedItems = conn.items
        .filter((item) => item.completed_at)
        .slice()
        .sort((a, b) => {
          const timeDiff = Date.parse(a.completed_at!) - Date.parse(b.completed_at!);
          if (timeDiff !== 0) return timeDiff;
          return a.todo_id.localeCompare(b.todo_id);
        });
      completedItems.forEach((item, idx) => {
        if (!(item.todo_id in completeOrder)) {
          completeOrder[item.todo_id] = idx + 1;
        }
      });
    }

    return { connectionCount: counts, connectionOrder: order, completionOrder: completeOrder };
  }, [groupConnections, groupEdges]);

  const canvasOffset = () => {
    const rect = canvasRef.current?.getBoundingClientRect();
    return { left: rect?.left ?? 0, top: rect?.top ?? 0 };
  };

  const nodeHandlers = useStableHandlers<GraphNodeHandlers>({
    onCardPointerDown: onNodeCardPointerDown,
    onPressEnd: clearLongPress,
    onDragStart: onNodeDown,
    onPortPointerDown: onPortDown,
    onOpen: openTodoInspector,
    onToggle: (todoId) => void handleToggle(todoId),
    onToggleDescription: toggleDescription,
  });
  const edgeHandlers = useStableHandlers({
    onHover: (edgeKey: string) => setHoverEdgeKey(edgeKey),
    onUnhover: (edgeKey: string) => setHoverEdgeKey((prev) => (prev === edgeKey ? null : prev)),
    onCut: (connectionId: string, fromId: string, toId: string) => void cutEdge(connectionId, fromId, toId),
    onOpen: openConnectionEdgeInspector,
  });

  /* ── Render ─────────────────────────────────────── */

  return (
    <div className="animate-fade-in" >
      {/* Header */}
      <div className="mb-5 sm:mb-6">
        <h2 className="text-2xl font-bold tracking-tight flex items-center gap-3">
          <GitBranch size={24} className="text-indigo-500" />
          GraphPlan
        </h2>
        <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
          Drag between ports to connect tasks
        </p>
      </div>

      {/* Group pills */}
      <div className="mb-4 overflow-x-auto overflow-y-hidden no-scrollbar sm:mb-5">
        <div className="flex w-max min-w-full gap-2 pb-1">
        {groups.map((g) => (
          <button
            key={g.id}
            onClick={() => {
              setGroupId(g.id);
              setIsCreatingTodo(false);
              setSelectedConnectionId(null);
              setSelectedTodoId(null);
            }}
            className={`inline-flex min-h-[2.35rem] items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-2 text-xs font-medium transition-all duration-150 sm:min-h-[2.5rem] sm:px-3.5 sm:py-2 sm:text-sm ${
              groupId === g.id
                ? "bg-indigo-500 text-white"
                : "border border-slate-200 bg-white/90 text-slate-600 hover:bg-white dark:border-slate-700 dark:bg-slate-900/90 dark:text-slate-300 dark:hover:bg-slate-900"
            }`}
          >
            <FolderOpen size={14} className="shrink-0" />
            <span className="max-w-[18ch] truncate">{g.name}</span>
          </button>
        ))}
        </div>
      </div>

      {/* States */}
      {!groupId ? (
        <EmptyState
          icon={<GitBranch size={28} className="text-slate-300 dark:text-slate-600" />}
          text="Select a group to view its task graph"
        />
      ) : loading ? (
        <div className="flex items-center justify-center h-[50vh]">
          <div className="animate-pulse-soft text-slate-400">Loading graph...</div>
        </div>
      ) : todos.length === 0 ? (
        <EmptyState
          icon={<FolderOpen size={28} className="text-slate-300 dark:text-slate-600" />}
          text={`No tasks in ${currentGroup?.name ?? "this group"}`}
        />
      ) : (
        /* ── Canvas ────────────────────────────────── */
        <div
          ref={graphRef}
          className={`relative ${isFullscreen ? "pt-5" : "pb-2"}`}
        >
          <GraphToolbar
            showPanel={showPanel}
            isCutMode={isCutMode}
            isFullscreen={isFullscreen}
            layoutMode={layoutMode}
            onTogglePanel={() => setShowPanel((value) => !value)}
            onToggleCutMode={toggleCutMode}
            onToggleFullscreen={() => void toggleFullscreen()}
            onApplyLayout={applyLayout}
            onZoomOut={() =>
              setZoomScale((z) => Math.max(MIN_ZOOM, Number((z - ZOOM_STEP).toFixed(2))))
            }
            onZoomIn={() =>
              setZoomScale((z) => Math.min(MAX_ZOOM, Number((z + ZOOM_STEP).toFixed(2))))
            }
            onQuickAdd={() => void handleQuickAddTodo()}
          />
          {showMobileEditHint && (
            <div className="pointer-events-none absolute left-3 top-16 z-20 sm:hidden">
              <button
                type="button"
                onClick={dismissMobileEditHint}
                className="pointer-events-auto rounded-full bg-slate-900/85 px-3 py-1.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-white shadow-sm transition-opacity duration-300 dark:bg-slate-100/90 dark:text-slate-900"
              >
                Long-press or double-tap to edit
              </button>
            </div>
          )}

          {selectedConnection && !isCutMode && (
            <GraphConnectionInspector
              connection={selectedConnection}
              draftName={draftConnectionName}
              draftKind={draftConnectionKind}
              onDraftNameChange={setDraftConnectionName}
              onDraftKindChange={setDraftConnectionKind}
              onSave={() => void handleSaveSelectedConnection()}
              onDelete={() => void handleDeleteSelectedConnection()}
              onDeleteGroup={() => void handleDeleteConnectedGroup()}
              onClose={() => {
                setIsCreatingTodo(false);
                setSelectedConnectionId(null);
                setSelectedConnectionEdge(null);
              }}
            />
          )}
          {(selectedTodo || isCreatingTodo) && !isCutMode && (
            <GraphTodoInspector
              draftTitle={draftTodoTitle}
              draftDescription={draftTodoDescription}
              draftHighPriority={draftTodoHighPriority}
              draftRecurrenceRule={draftTodoRecurrenceRule}
              onDraftTitleChange={setDraftTodoTitle}
              onDraftDescriptionChange={setDraftTodoDescription}
              onDraftHighPriorityChange={setDraftTodoHighPriority}
              onDraftRecurrenceRuleChange={setDraftTodoRecurrenceRule}
              onSave={() => void handleSaveSelectedTodo()}
              onDelete={() => void handleDeleteSelectedTodo()}
              onClose={handleCloseTodoInspector}
              showDelete={!isCreatingTodo}
            />
          )}

          {/* Scrollable canvas */}
          <div
            ref={canvasRef}
            onScroll={clampScrollAtMaxZoomOut}
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) {
                setIsCreatingTodo(false);
                setSelectedConnectionId(null);
                setSelectedTodoId(null);
              }
            }}
            className="relative rounded-2xl overflow-auto no-scrollbar border border-slate-200 dark:border-slate-800"
            style={{
              width: "100%",
              minHeight: isFullscreen ? 0 : 320,
              height: isFullscreen
                ? `calc(100vh - ${40 + FULLSCREEN_BORDER_DOWN_SHIFT}px)`
                : measuredCanvasHeight != null
                ? `${measuredCanvasHeight}px`
                : "calc(100vh - 210px)",
              background:
                "radial-gradient(circle at 1px 1px, rgba(148,163,184,0.12) 1px, transparent 0)",
              backgroundSize: `${GRID}px ${GRID}px`,
            }}
          >
          {/* Inner virtual canvas - keeps nodes from escaping */}
          <div
            style={{
              width: canvasSize.w * zoomScale,
              height: (canvasSize.h + (isFullscreen ? FULLSCREEN_BOTTOM_EXTEND : 0)) * zoomScale,
              position: "relative",
            }}
          >
          {settings.showGraphBoundaryHint && (
            <GraphBoundaryOverlay
              canvasWidth={canvasSize.w * zoomScale}
              canvasHeight={(canvasSize.h + (isFullscreen ? FULLSCREEN_BOTTOM_EXTEND : 0)) * zoomScale}
              draggingNode={draggingNode}
              nearBoundary={nearBoundary}
            />
          )}
          <div
            style={{
              width: canvasSize.w,
              height: canvasSize.h,
              position: "relative",
              transform: `scale(${zoomScale})`,
              transformOrigin: "top left",
            }}
          >
          <GraphEdgePaths
            drawnEdges={drawnEdges}
            todos={todos}
            positions={positions}
            getNodeHeightForId={getNodeHeightForId}
            canvasSize={canvasSize}
          />

          <GraphEdgeControls
            drawnEdges={drawnEdges}
            canvasSize={canvasSize}
            isCutMode={isCutMode}
            hoverEdgeKey={hoverEdgeKey}
            {...edgeHandlers}
          >
            {/* Active drag line */}
            {connectDrag &&
              (() => {
                const off = canvasOffset();
                const scrollLeft = canvasRef.current?.scrollLeft ?? 0;
                const scrollTop = canvasRef.current?.scrollTop ?? 0;
                const fromPort = getPort(
                  connectDrag.fromTodoId,
                  connectDrag.fromPortSide
                );
                if (!fromPort) return null;
                const toX = (connectDrag.currentX - off.left + scrollLeft) / zoomScale;
                const toY = (connectDrag.currentY - off.top + scrollTop) / zoomScale;
                const dx = toX - fromPort.x;
                const dy = toY - fromPort.y;
                const toSide =
                  Math.abs(dx) > Math.abs(dy)
                    ? dx > 0
                      ? "left"
                      : "right"
                    : dy > 0
                    ? "top"
                    : "bottom";
                const path = curvePath(
                  { ...fromPort, side: connectDrag.fromPortSide },
                  { x: toX, y: toY, side: toSide }
                ).d;
                return (
                  <g>
                    <path
                      d={path}
                      fill="none"
                      strokeWidth={2.5}
                      strokeLinecap="round"
                      strokeDasharray="8 5"
                      className="stroke-indigo-400"
                    >
                      <animate
                        attributeName="stroke-dashoffset"
                        from="0"
                        to="-26"
                        dur="0.8s"
                        repeatCount="indefinite"
                      />
                    </path>
                    {/* Endpoint pulse */}
                    <circle cx={toX} cy={toY} r="6" className="fill-indigo-400/40">
                      <animate attributeName="r" values="4;8;4" dur="1s" repeatCount="indefinite" />
                      <animate attributeName="opacity" values="0.6;0.2;0.6" dur="1s" repeatCount="indefinite" />
                    </circle>
                    <circle cx={toX} cy={toY} r="3" className="fill-indigo-500" />
                  </g>
                );
              })()}
          </GraphEdgeControls>

          {/* ── Node layer ─────────────────────────── */}
          <div className="absolute inset-0" style={{ zIndex: 2, pointerEvents: isCutMode ? "none" : "auto" }}>
            <div className="absolute inset-0 pointer-events-none" style={{ zIndex: 60 }}>
              {/* Junction dots are now rendered in SVG layer above node cards */}
            </div>
            {todos.map((todo) => {
              const pos = positions[todo.id];
              if (!pos) return null;
              const isCompleted = todo.is_completed === 1;
              return (
                <GraphNode
                  key={todo.id}
                  todo={todo}
                  x={pos.x}
                  y={pos.y}
                  nodeHeight={getNodeHeightForId(todo.id)}
                  isDragging={draggingNode === todo.id}
                  isTarget={hoverTarget === todo.id}
                  isConnected={(connectionCount[todo.id] ?? 0) > 0}
                  isNext={nextAvailableTodoIds.has(todo.id)}
                  isExpanded={Boolean(todo.description?.trim()) && expandedDescriptionIds.has(todo.id)}
                  badgeNumber={
                    (isCompleted ? completionOrder[todo.id] : undefined) ?? connectionOrder[todo.id] ?? 1
                  }
                  activePort={connectDrag?.fromTodoId === todo.id ? connectDrag.fromPortSide : null}
                  hiddenPorts={PORT_SIDES.filter((side) =>
                    sharedAdjacentPorts.hidden.has(`${todo.id}:${side}`)
                  ).join(" ")}
                  topColor={portFillByKey.get(`${todo.id}:top`)}
                  leftColor={portFillByKey.get(`${todo.id}:left`)}
                  rightColor={portFillByKey.get(`${todo.id}:right`)}
                  bottomColor={portFillByKey.get(`${todo.id}:bottom`)}
                  handlers={nodeHandlers}
                />
              );
            })}
            <div className="absolute inset-0 pointer-events-none" style={{ zIndex: 95 }}>
              {todos.map((todo) => {
                const pos = positions[todo.id];
                if (!pos) return null;
                const conns = connectionCount[todo.id] ?? 0;
                if (conns <= 0) return null;

                const isCompleted = todo.is_completed === 1;
                const isNext = nextAvailableTodoIds.has(todo.id);
                if (isCompleted) return null;
                const badgeNumber = isCompleted
                  ? completionOrder[todo.id] ?? connectionOrder[todo.id] ?? 1
                  : connectionOrder[todo.id] ?? 1;

                const hideRight = sharedAdjacentPorts.hidden.has(`${todo.id}:right`);
                const badgeRight = hideRight ? -3 : -10;
                const left = pos.x + NODE_W - 20 - badgeRight;
                const top = pos.y - 10;

                return (
                  <div
                    key={`badge-front-${todo.id}`}
                    className={`absolute w-5 h-5 rounded-full text-white text-[9px] font-bold flex items-center justify-center shadow-sm ${
                      isCompleted
                        ? "bg-emerald-500 shadow-emerald-500/30"
                        : "bg-indigo-500 shadow-indigo-500/30"
                    }`}
                    style={{ left, top, zIndex: isNext ? 95 : 85 }}
                  >
                    {badgeNumber}
                  </div>
                );
              })}
            </div>
          </div>

          </div>{/* end scaled inner virtual canvas */}
          </div>{/* end inner virtual canvas */}
          </div>{/* end scrollable canvas */}

          {/* ── Legend panel (overlay, doesn't scroll) ── */}
          {showPanel && (
            <GraphLegend isFullscreen={isFullscreen} />
          )}
        </div>
      )}
    </div>
  );
}

/* ─── Empty state helper ───────────────────────────── */

function EmptyState({ icon, text }: { icon: React.ReactNode; text: string }) {
  return (
    <div className="flex flex-col items-center justify-center py-20 text-center">
      <div className="w-16 h-16 rounded-2xl bg-slate-100 dark:bg-slate-800 flex items-center justify-center mb-4">
        {icon}
      </div>
      <p className="text-sm text-slate-400 dark:text-slate-500">{text}</p>
    </div>
  );
}
