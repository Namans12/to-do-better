import type { Connection, GraphLayoutMode, Todo } from "../../types";
import { getBranchChildren } from "../../utils/connectionKinds";
import {
  AUTO_LAYOUT_MARGIN,
  LEFT_TOP_BOUNDARY,
  NODE_H,
  NODE_MIN_GAP,
  NODE_W,
  RIGHT_BOTTOM_BOUNDARY,
  getTodoNodeHeight,
  snapGrid,
  type NodePosition,
} from "./geometry";

export function buildAutoLayout(
  todos: Todo[],
  connections: Connection[],
  canvasSize: { w: number; h: number },
  layoutMode: GraphLayoutMode
) {
  const fresh: Record<string, NodePosition> = {};
  const todoById = new Map(todos.map((todo) => [todo.id, todo] as const));
  const nodeHeightById = new Map(todos.map((todo) => [todo.id, getTodoNodeHeight(todo)] as const));
  const getNodeHeightForId = (todoId: string) => nodeHeightById.get(todoId) ?? NODE_H;
  const relevantConnections = connections.filter((conn) =>
    conn.items.some((item) => todoById.has(item.todo_id))
  );
  const placed = new Set<string>();
  let laneY = AUTO_LAYOUT_MARGIN;

  const place = (todoId: string, x: number, y: number) => {
    if (placed.has(todoId)) return;
    const nextNodeH = getNodeHeightForId(todoId);
    let nextX = snapGrid(x, canvasSize.w - NODE_W - RIGHT_BOTTOM_BOUNDARY, LEFT_TOP_BOUNDARY);
    let nextY = snapGrid(y, canvasSize.h - nextNodeH - RIGHT_BOTTOM_BOUNDARY, LEFT_TOP_BOUNDARY);
    let guard = 0;
    while (
      Object.entries(fresh).some(([otherId, pos]) => {
        const otherNodeH = getNodeHeightForId(otherId);
        const gapHalf = NODE_MIN_GAP / 2;
        const nextLeft = nextX - gapHalf;
        const nextRight = nextX + NODE_W + gapHalf;
        const nextTop = nextY - gapHalf;
        const nextBottom = nextY + nextNodeH + gapHalf;
        const otherLeft = pos.x - gapHalf;
        const otherRight = pos.x + NODE_W + gapHalf;
        const otherTop = pos.y - gapHalf;
        const otherBottom = pos.y + otherNodeH + gapHalf;
        return (
          nextLeft < otherRight &&
          nextRight > otherLeft &&
          nextTop < otherBottom &&
          nextBottom > otherTop
        );
      }) &&
      guard < 20
    ) {
      nextX = snapGrid(
        nextX + 80,
        canvasSize.w - NODE_W - RIGHT_BOTTOM_BOUNDARY,
        LEFT_TOP_BOUNDARY
      );
      if (guard % 3 === 2) {
        nextY = snapGrid(
          nextY + 100,
          canvasSize.h - nextNodeH - RIGHT_BOTTOM_BOUNDARY,
          LEFT_TOP_BOUNDARY
        );
      }
      guard += 1;
    }
    fresh[todoId] = { x: nextX, y: nextY };
    placed.add(todoId);
  };

  for (const conn of relevantConnections) {
    const items = conn.items.filter((item) => todoById.has(item.todo_id));
    if (items.length === 0) continue;

    if (layoutMode === "horizontal") {
      const baseX = AUTO_LAYOUT_MARGIN;
      items.forEach((item, index) => {
        place(item.todo_id, baseX + index * 220, laneY);
      });
      laneY += 180;
      continue;
    }

    if (layoutMode === "vertical") {
      const baseX = AUTO_LAYOUT_MARGIN;
      items.forEach((item, index) => {
        place(item.todo_id, baseX, laneY + index * 140);
      });
      laneY += Math.max(220, items.length * 140);
      continue;
    }

    if (layoutMode === "radial") {
      const centerX = AUTO_LAYOUT_MARGIN + 180 + (laneY % 2 === 0 ? 0 : 220);
      const centerY = laneY + 110;
      items.forEach((item, index) => {
        const angle = (Math.PI * 2 * index) / Math.max(items.length, 1);
        place(
          item.todo_id,
          centerX + Math.cos(angle) * 180,
          centerY + Math.sin(angle) * 120
        );
      });
      laneY += 300;
      continue;
    }

    if (layoutMode === "planning") {
      items.forEach((item, index) => {
        place(
          item.todo_id,
          AUTO_LAYOUT_MARGIN + (index % 4) * 220,
          laneY + Math.floor(index / 4) * 140
        );
      });
      laneY += Math.max(220, Math.ceil(items.length / 4) * 160);
      continue;
    }

    if (conn.kind === "branch") {
      const branchConnection: Connection = { ...conn, items };
      const root = getBranchChildren(branchConnection, null)[0];
      if (!root) continue;
      const baseX = AUTO_LAYOUT_MARGIN;
      const branchColumnGap = 280;
      const branchLeafGap = 120;
      let nextLeafY = laneY + 40;
      const branchTargets = new Map<string, NodePosition>();

      const layoutBranchNode = (todoId: string, depth: number): number => {
        const nodeHeight = getNodeHeightForId(todoId);
        const children = getBranchChildren(branchConnection, todoId);
        const x = baseX + depth * branchColumnGap;

        if (children.length === 0) {
          const y = nextLeafY;
          nextLeafY += Math.max(branchLeafGap, nodeHeight + 60);
          branchTargets.set(todoId, { x, y });
          return y + nodeHeight / 2;
        }

        const childCenters = children.map((child) => layoutBranchNode(child.todo_id, depth + 1));
        const firstCenter = childCenters[0] ?? nextLeafY;
        const lastCenter = childCenters[childCenters.length - 1] ?? firstCenter;
        const centerY = (firstCenter + lastCenter) / 2;
        branchTargets.set(todoId, { x, y: centerY - nodeHeight / 2 });
        return centerY;
      };

      layoutBranchNode(root.todo_id, 0);
      items.forEach((item) => {
        const target = branchTargets.get(item.todo_id);
        if (!target) return;
        place(item.todo_id, target.x, target.y);
      });

      const branchBottom = items.reduce((max, item) => {
        const target = branchTargets.get(item.todo_id);
        if (!target) return max;
        return Math.max(max, target.y + getNodeHeightForId(item.todo_id));
      }, laneY + NODE_H);
      laneY = Math.max(laneY + 200, branchBottom + 100);
      continue;
    }

    if (conn.kind === "dependency") {
      const baseX = AUTO_LAYOUT_MARGIN;
      items.forEach((item, index) => {
        place(item.todo_id, baseX + (index % 2 === 0 ? 0 : 120), laneY + index * 120);
      });
      laneY += Math.max(220, items.length * 140);
      continue;
    }

    if (conn.kind === "related") {
      const centerX = AUTO_LAYOUT_MARGIN + 140;
      const centerY = laneY + 110;
      items.forEach((item, index) => {
        const angle = (Math.PI * 2 * index) / Math.max(items.length, 1);
        place(
          item.todo_id,
          centerX + Math.cos(angle) * 180,
          centerY + Math.sin(angle) * 120
        );
      });
      laneY += 280;
      continue;
    }

    const baseX = AUTO_LAYOUT_MARGIN;
    items.forEach((item, index) => {
      place(item.todo_id, baseX + index * 220, laneY);
    });
    laneY += 180;
  }

  const leftovers = todos.filter((todo) => !placed.has(todo.id));

  const fallbackBaseX = AUTO_LAYOUT_MARGIN;
  if (layoutMode === "horizontal") {
    leftovers.forEach((todo, index) => {
      place(todo.id, fallbackBaseX + index * 220, AUTO_LAYOUT_MARGIN);
    });
    return fresh;
  }

  if (layoutMode === "vertical") {
    leftovers.forEach((todo, index) => {
      place(todo.id, fallbackBaseX, AUTO_LAYOUT_MARGIN + index * 140);
    });
    return fresh;
  }

  if (layoutMode === "radial") {
    const centerX = fallbackBaseX + 220;
    const centerY = AUTO_LAYOUT_MARGIN + 180;
    leftovers.forEach((todo, index) => {
      const angle = (Math.PI * 2 * index) / Math.max(leftovers.length, 1);
      place(
        todo.id,
        centerX + Math.cos(angle) * 180,
        centerY + Math.sin(angle) * 120
      );
    });
    return fresh;
  }

  if (layoutMode === "planning") {
    leftovers.forEach((todo, index) => {
      place(
        todo.id,
        fallbackBaseX + (index % 4) * 220,
        AUTO_LAYOUT_MARGIN + Math.floor(index / 4) * 160
      );
    });
    return fresh;
  }

  leftovers.forEach((todo, index) => {
    place(
      todo.id,
      fallbackBaseX + (index % 3) * 220,
      AUTO_LAYOUT_MARGIN + Math.floor(index / 3) * 120
    );
  });

  return fresh;
}

/* ─── Component ────────────────────────────────────── */
