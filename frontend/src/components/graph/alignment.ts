import { NODE_W, SNAP_PX, type AdjPair, type NodeHeight, type Positions } from "./geometry";

/** After a card grew or shrank: keeps the cards that touched it attached. Null if nothing moves. */
export function reattachAfterResize(
  positions: Positions,
  previousPositions: Positions,
  previousAdjacents: Map<string, AdjPair>,
  getNodeHeightForId: NodeHeight
): Positions | null {
  const next = { ...positions };
  let changed = false;

  const verticalPairs = [...previousAdjacents.values()]
    .filter((pair) => pair.axis === "y")
    .sort((first, second) => {
      const firstTop = Math.min(previousPositions[first.a]?.y ?? 0, previousPositions[first.b]?.y ?? 0);
      const secondTop = Math.min(previousPositions[second.a]?.y ?? 0, previousPositions[second.b]?.y ?? 0);
      return firstTop - secondTop;
    });

  for (const pair of verticalPairs) {
    const prevA = previousPositions[pair.a];
    const prevB = previousPositions[pair.b];
    const currentA = next[pair.a];
    const currentB = next[pair.b];
    if (!prevA || !prevB || !currentA || !currentB) continue;

    const topId = prevA.y <= prevB.y ? pair.a : pair.b;
    const bottomId = topId === pair.a ? pair.b : pair.a;
    const top = next[topId];
    const bottom = next[bottomId];
    if (!top || !bottom) continue;

    const prevTop = previousPositions[topId];
    const prevBottom = previousPositions[bottomId];
    if (!prevTop || !prevBottom) continue;

    const preservedXOffset = prevBottom.x - prevTop.x;
    const desiredBottomY = top.y + getNodeHeightForId(topId);
    const desiredBottomX = top.x + preservedXOffset;

    if (Math.abs(bottom.y - desiredBottomY) > 0.5) {
      next[bottomId] = { ...bottom, y: desiredBottomY };
      changed = true;
    }

    const alignedBottom = next[bottomId]!;
    if (Math.abs(alignedBottom.x - desiredBottomX) > 0.5) {
      next[bottomId] = { ...alignedBottom, x: desiredBottomX };
      changed = true;
    }
  }

  const horizontalPairs = [...previousAdjacents.values()]
    .filter((pair) => pair.axis === "x")
    .sort((first, second) => {
      const firstLeft = Math.min(previousPositions[first.a]?.x ?? 0, previousPositions[first.b]?.x ?? 0);
      const secondLeft = Math.min(previousPositions[second.a]?.x ?? 0, previousPositions[second.b]?.x ?? 0);
      return firstLeft - secondLeft;
    });

  for (const pair of horizontalPairs) {
    const prevA = previousPositions[pair.a];
    const prevB = previousPositions[pair.b];
    const currentA = next[pair.a];
    const currentB = next[pair.b];
    if (!prevA || !prevB || !currentA || !currentB) continue;

    const leftId = prevA.x <= prevB.x ? pair.a : pair.b;
    const rightId = leftId === pair.a ? pair.b : pair.a;
    const left = next[leftId];
    const right = next[rightId];
    if (!left || !right) continue;

    const prevLeft = previousPositions[leftId];
    const prevRight = previousPositions[rightId];
    if (!prevLeft || !prevRight) continue;

    const preservedYOffset = prevRight.y - prevLeft.y;
    const desiredRightX = left.x + NODE_W;
    const desiredRightY = left.y + preservedYOffset;

    if (Math.abs(right.x - desiredRightX) > 0.5) {
      next[rightId] = { ...right, x: desiredRightX };
      changed = true;
    }

    const alignedRight = next[rightId]!;
    if (Math.abs(alignedRight.y - desiredRightY) > 0.5) {
      next[rightId] = { ...alignedRight, y: desiredRightY };
      changed = true;
    }
  }

  return changed ? next : null;
}

/** Closes the small gaps between connected cards that almost touch. Null if nothing moves. */
export function snapTouchingCards(
  positions: Positions,
  connectedAdjacents: Map<string, AdjPair>,
  getNodeHeightForId: NodeHeight
): Positions | null {
  const next = { ...positions };
  let changed = false;

  for (const [, pair] of connectedAdjacents.entries()) {
    const a = next[pair.a];
    const b = next[pair.b];
    if (!a || !b) continue;

    if (pair.axis === "y") {
      const topId = a.y <= b.y ? pair.a : pair.b;
      const bottomId = topId === pair.a ? pair.b : pair.a;
      const top = next[topId]!;
      const bottom = next[bottomId]!;
      const desiredBottomY = top.y + getNodeHeightForId(topId);

      if (Math.abs(bottom.y - desiredBottomY) <= SNAP_PX && Math.abs(bottom.y - desiredBottomY) > 0.5) {
        next[bottomId] = { ...bottom, y: desiredBottomY };
        changed = true;
      }

      const alignedBottom = next[bottomId]!;
      if (Math.abs(alignedBottom.x - top.x) <= SNAP_PX && Math.abs(alignedBottom.x - top.x) > 0.5) {
        next[bottomId] = { ...alignedBottom, x: top.x };
        changed = true;
      }
    } else {
      const leftId = a.x <= b.x ? pair.a : pair.b;
      const rightId = leftId === pair.a ? pair.b : pair.a;
      const left = next[leftId]!;
      const right = next[rightId]!;
      const desiredRightX = left.x + NODE_W;

      if (Math.abs(right.x - desiredRightX) <= SNAP_PX && Math.abs(right.x - desiredRightX) > 0.5) {
        next[rightId] = { ...right, x: desiredRightX };
        changed = true;
      }

      const alignedRight = next[rightId]!;
      if (Math.abs(alignedRight.y - left.y) <= SNAP_PX && Math.abs(alignedRight.y - left.y) > 0.5) {
        next[rightId] = { ...alignedRight, y: left.y };
        changed = true;
      }
    }
  }

  return changed ? next : null;
}
