import type { Item, Side } from "./composition.ts";

export type Point = { x: number; y: number };
export function anchor(i: Item, side: Side, gap = 0): Point {
  return {
    x: side === "left" ? i.x - gap : side === "right" ? i.x + i.w + gap : i.x + i.w / 2,
    y: side === "top" ? i.y - gap : side === "bottom" ? i.y + i.h + gap : i.y + i.h / 2,
  };
}
export function facing(i: Item, p: Point): Side {
  const dx = (p.x - i.x) / i.w - 0.5,
    dy = (p.y - i.y) / i.h - 0.5;
  return Math.abs(dx) > Math.abs(dy) ? (dx < 0 ? "left" : "right") : dy < 0 ? "top" : "bottom";
}
const distance = (a: Point, b: Point) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
type Step = { p: Point; cost: number; rank: number; horizontal: boolean; prev?: Step };

// Search only the coordinates used by terminals and obstacle boundaries.
// Frames contain the paths between their children, so leave their interiors open.
export function route(
  items: Item[],
  a: Item,
  b: Item,
  side = facing(a, { x: b.x + b.w / 2, y: b.y + b.h / 2 }),
  target = facing(b, anchor(a, side)),
) {
  const start = anchor(a, side),
    end = anchor(b, target);
  const obstacles = items.filter((i) => i === a || i === b || i.kind !== "Frame");
  for (const gap of [12, 2, 0]) {
    const boxes = obstacles.map((i) => ({ l: i.x - gap, r: i.x + i.w + gap, t: i.y - gap, b: i.y + i.h + gap }));
    const s = anchor(a, side, gap),
      t = anchor(b, target, gap);
    const clear = (p: Point, q: Point) =>
      !boxes.some(
        (o) =>
          Math.min(p.x, q.x) < o.r && Math.max(p.x, q.x) > o.l && Math.min(p.y, q.y) < o.b && Math.max(p.y, q.y) > o.t,
      );
    if (!clear(s, s) || !clear(t, t)) continue;
    const corners = [
      { x: s.x, y: t.y },
      { x: t.x, y: s.y },
    ];
    for (const c of corners) if (clear(s, c) && clear(c, t)) return simplify([start, s, c, t, end]);

    const axis = (values: number[]) => [...new Set(values)].sort((x, y) => x - y);
    const xs = axis([s.x, t.x, ...boxes.flatMap((o) => [o.l, o.r])]);
    const ys = axis([s.y, t.y, ...boxes.flatMap((o) => [o.t, o.b])]);
    const queue: Step[] = [{ p: s, cost: 0, rank: 0, horizontal: start.x !== s.x }];
    const seen = new Map<string, number>();
    while (queue.length && seen.size < 12000) {
      const step = queue.pop()!,
        { p } = step;
      if (distance(p, t) === 0) {
        const points = [end];
        for (let k: Step | undefined = step; k; k = k.prev) points.push(k.p);
        return simplify([...points, start].reverse());
      }
      const x = xs.indexOf(p.x),
        y = ys.indexOf(p.y);
      for (const [u, v] of [
        [x - 1, y],
        [x + 1, y],
        [x, y - 1],
        [x, y + 1],
      ] as const) {
        if (xs[u] === undefined || ys[v] === undefined) continue;
        const q = { x: xs[u]!, y: ys[v]! },
          horizontal = u !== x;
        const cost = step.cost + distance(p, q) + (step.horizontal === horizontal ? 0 : 24);
        const key = u + "," + v + "," + horizontal;
        if (cost >= (seen.get(key) ?? Infinity) || !clear(p, q)) continue;
        seen.set(key, cost);
        const rank = cost + distance(q, t);
        let lo = 0,
          hi = queue.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (queue[mid]!.rank > rank) lo = mid + 1;
          else hi = mid;
        }
        queue.splice(lo, 0, { p: q, cost, rank, horizontal, prev: step });
      }
    }
  }
  // Overlapping endpoints can bury the chosen handle inside another object.
  return [start, end];
}

function simplify(points: Point[]) {
  const result: Point[] = [];
  for (const p of points) {
    const a = result.at(-2),
      b = result.at(-1);
    if (b && distance(p, b) === 0) continue;
    if (a && b && ((a.x === b.x && b.x === p.x) || (a.y === b.y && b.y === p.y))) result.pop();
    result.push(p);
  }
  return result;
}

export function caption(points: Point[]) {
  let length = -1,
    x = 0,
    y = 0;
  points.slice(1).forEach((p, i) => {
    const q = points[i]!,
      d = distance(p, q);
    if (d >= length) {
      length = d;
      x = (p.x + q.x) / 2;
      y = (p.y + q.y) / 2;
    }
  });
  return { x, y };
}
