import type { Activity, Collaboration } from "./orchestration-model.ts";

export const cardHeight = 54;
export type Point = { x: number; y: number };
type Edge = Pick<Activity, "kind" | "from" | "to"> & { count: number; highlight: boolean };
const rowGap = 16;

export function layoutGraph(
  data: Collaboration,
  events: Activity[],
  offsets: Map<string, Point>,
  compact: boolean,
) {
  const cardWidth = compact ? 130 : 208;
  const rankGap = compact ? 32 : 72;
  const padding = compact ? 12 : 20;
  const workers = [...data.people.values()].filter((p) => p !== data.root);
  const sent = new Set<string>(),
    received = new Set<string>();
  for (const event of events) {
    if (event.kind !== "message" || event.from === data.root.key || event.to === data.root.key)
      continue;
    sent.add(event.from);
    received.add(event.to);
  }
  const columns = [[data.root]];
  // With no peer traffic, fan the children out from the coordinator. This
  // keeps direct links short and gives each member a separate route.
  if (sent.size === 0 && workers.length >= 4 && workers.length <= 8) {
    const half = Math.ceil(workers.length / 2);
    columns.unshift(workers.slice(0, half));
    columns.push(workers.slice(half));
  } else {
    const sinks = workers.filter(
      (p) => workers.length >= 3 && received.has(p.key) && !sent.has(p.key),
    );
    for (const group of [workers.filter((p) => !sinks.includes(p)), sinks]) {
      for (let left = group.length; left > 0;) {
        const size = Math.ceil(left / Math.ceil(left / 3));
        columns.push(group.slice(group.length - left, group.length - left + size));
        left -= size;
      }
    }
  }
  const width = padding * 2 + columns.length * (cardWidth + rankGap) - rankGap;
  const height =
    padding * 2 + Math.max(1, ...columns.map((c) => c.length)) * (cardHeight + rowGap) - rowGap;
  const points = new Map<string, Point>();
  columns.forEach((col, i) =>
    col.forEach((p, j) => {
      const delta = offsets.get(p.key);
      const x = padding + i * (cardWidth + rankGap) + (delta?.x ?? 0);
      const y =
        height / 2 -
        cardHeight / 2 +
        (j - (col.length - 1) / 2) * (cardHeight + rowGap) +
        (delta?.y ?? 0);
      points.set(p.key, {
        x: Math.min(width - cardWidth, Math.max(0, x)),
        y: Math.min(height - cardHeight, Math.max(0, y)),
      });
    }),
  );
  return { width, height, points, cardWidth, rankGap, rootKey: data.root.key };
}

export function connections(data: Collaboration, events: Activity[], step: number) {
  const paths = new Map<string, Edge>();
  const current = events[step];
  function add(from: string, to: string, kind: Edge["kind"]) {
    const id = JSON.stringify([from, to, kind]);
    const count = (paths.get(id)?.count ?? 0) + 1;
    const highlight =
      !!current && current.from === from && current.to === to && current.kind === kind;
    paths.set(id, { from, to, kind, count, highlight });
  }
  for (const event of current ? events.slice(0, step + 1) : events)
    add(event.from, event.to, event.kind);
  // Unlogged relationships are visible only in live mode.
  if (!current) {
    const linked = new Set(
      events.filter((a) => a.kind === "delegate" || a.kind === "watch").map((a) => a.to),
    );
    for (const p of data.people.values()) {
      if (p !== data.root && !linked.has(p.key))
        add(data.root.key, p.key, p.delegated ? "delegate" : "watch");
    }
  }
  return [...paths.values()].sort((a, b) => Number(a.highlight) - Number(b.highlight));
}

export function drawConnections(
  canvas: HTMLCanvasElement,
  layout: ReturnType<typeof layoutGraph>,
  edges: Edge[],
  focus: string | undefined,
) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const { width, height, points, cardWidth, rankGap } = layout;
  const ratio = Math.min(2, window.devicePixelRatio, 8192 / width);
  canvas.width = Math.ceil(width * ratio);
  canvas.height = Math.ceil(height * ratio);
  ctx.scale(ratio, ratio);
  const style = getComputedStyle(canvas);
  const color = (token: string) => style.getPropertyValue("--dsw-alias-" + token).trim();
  const accent = color("state-business-primary");
  const muted = color("label-tertiary");
  const badges: { x: number; y: number; color: string; count: number }[] = [];
  for (const edge of edges) {
    const a = points.get(edge.from)!,
      b = points.get(edge.to)!;
    const incident = !!focus && (edge.from === focus || edge.to === focus);
    const strong = incident || edge.highlight;
    const stroke =
      edge.kind === "result"
        ? color("state-success-primary")
        : edge.kind === "message" || strong
          ? accent
          : muted;
    ctx.globalAlpha = focus && !incident ? 0.16 : strong || edge.kind === "message" ? 1 : 0.88;
    ctx.strokeStyle = stroke;
    ctx.fillStyle = stroke;
    ctx.lineWidth = strong ? 2.25 : edge.kind === "delegate" ? 1.5 : 1.8;
    ctx.lineCap = "round";
    ctx.setLineDash(edge.kind === "watch" ? [2, 4] : edge.kind === "delegate" ? [5, 4] : []);
    const dx = b.x - a.x,
      dy = b.y - a.y;
    const side = Math.sign(dx) || 1;
    const shift =
      edge.kind === "result"
        ? 12
        : edge.kind === "message"
          ? edge.from === layout.rootKey
            ? -14
            : edge.to === layout.rootKey
              ? -5
              : -9 * side
          : 0;
    const spread = Math.max(-10, Math.min(10, dy / 9));
    let x = a.x + (dx >= 0 ? cardWidth : 0),
      y = a.y + cardHeight / 2 + shift + (edge.from === layout.rootKey ? spread : 0);
    let u = b.x + (dx < 0 ? cardWidth : 0),
      v = b.y + cardHeight / 2 + shift - (edge.to === layout.rootKey ? spread : 0);
    let c1x = (x + u) / 2,
      c1y = y,
      c2x = c1x,
      c2y = v;
    if (Math.abs(dx) < cardWidth + 16 && Math.abs(dy) > 2 * cardHeight) {
      // A long vertical connection goes around the middle card.
      const right = dy > 0;
      x = a.x + (right ? cardWidth : 0);
      u = b.x + (right ? cardWidth : 0);
      c1x = c2x = (x + u) / 2 + (right ? 1 : -1) * rankGap * 0.6;
    } else if (Math.abs(dx) < cardWidth + 16) {
      // Neighbours in one column connect vertically.
      x = a.x + cardWidth / 2 + Math.sign(dy) * 12;
      u = b.x + cardWidth / 2 + Math.sign(dy) * 12;
      y = a.y + (dy >= 0 ? cardHeight : 0);
      v = b.y + (dy < 0 ? cardHeight : 0);
      c1x = x;
      c2x = u;
      c1y = c2y = (y + v) / 2;
    } else if (Math.abs(dx) > cardWidth * 2) {
      // Route around intervening columns along the free top/bottom lane.
      const above = b.y + a.y + cardHeight < height;
      const lane = above ? 9 : height - 9;
      const turn = (side * rankGap) / 3;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.bezierCurveTo(x + turn, y, x + turn, lane, x + 2 * turn, lane);
      ctx.lineTo(u - 2 * turn, lane);
      ctx.bezierCurveTo(u - turn, lane, u - turn, v, u, v);
      ctx.stroke();
      c2x = u - turn;
      c2y = v;
      if (edge.count > 1)
        badges.push({ x: (x + u) / 2, y: lane, color: stroke, count: edge.count });
    }
    if (Math.abs(dx) <= cardWidth * 2) {
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.bezierCurveTo(c1x, c1y, c2x, c2y, u, v);
      ctx.stroke();
      if (edge.count > 1)
        badges.push({
          x: (x + 3 * c1x + 3 * c2x + u) / 8,
          y: (y + v) / 2,
          color: stroke,
          count: edge.count,
        });
    }
    const theta = Math.atan2(v - c2y, u - c2x);
    ctx.beginPath();
    ctx.moveTo(u, v);
    for (const d of [-0.48, 0.48])
      ctx.lineTo(u - 7 * Math.cos(theta + d), v - 7 * Math.sin(theta + d));
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  for (const badge of badges) {
    ctx.beginPath();
    ctx.arc(badge.x, badge.y, 9, 0, Math.PI * 2);
    ctx.fillStyle = badge.color;
    ctx.fill();
    ctx.font = "600 11px " + style.fontFamily;
    ctx.fillStyle = color("bg-layer-1");
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(badge.count), badge.x, badge.y, 16);
  }
}
