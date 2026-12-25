// A move drawn as the track it leaves on the ice: the path the simulator
// measured, seen from above, with the duck starting at the bottom facing up.
import type { MoveReport } from "../../shared/moves/rollout.ts";

export interface TrackArt {
  /** Footprints (feet) or tire marks (wheels): x, y, rotation in degrees. */
  prints: { x: number; y: number; angle: number; side: number }[];
  /** The path as an SVG polyline. */
  line: string;
  start: { x: number; y: number };
  end: { x: number; y: number; angle: number };
  /** Metres one unit of the 100-wide drawing covers. */
  scale: number;
  /** The duck hardly left its spot. */
  onTheSpot: boolean;
  turned: number;
  /** Where the move is meant to end, when a goal was given. */
  goal: { x: number; y: number } | null;
}

export interface TrackOptions {
  pad?: number;
  /** Where the move should end (metres ahead and to the left of the start): drawn as a target. */
  goal?: { forward: number; left: number };
  /** Another run of the move that should be drawn at the same size, so the two can be compared. */
  also?: MoveReport;
}

export function trackArt(report: MoveReport, options: TrackOptions = {}): TrackArt {
  const pad = options.pad ?? 16;
  const path = report.path;
  let minX = 0, maxX = 0, minY = 0, maxY = 0;
  const include = (forward: number, left: number): void => {
    minX = Math.min(minX, -left);
    maxX = Math.max(maxX, -left);
    minY = Math.min(minY, -forward);
    maxY = Math.max(maxY, -forward);
  };
  for (const [forward, left] of path) include(forward, left);
  for (const [forward, left] of options.also?.path ?? []) include(forward, left);
  if (options.goal) include(options.goal.forward, options.goal.left);
  const extent = Math.max(maxX - minX, maxY - minY);
  const onTheSpot = extent < 0.04;
  // Never zoom in further than 30 cm across: a shuffle should look like a shuffle.
  const span = Math.max(extent, 0.3);
  const scale = span / (100 - pad * 2);
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  const px = (x: number): number => 50 + (x - cx) / scale;
  const py = (y: number): number => 50 + (y - cy) / scale;

  const points = path.map(([forward, left, heading]) => ({ x: px(-left), y: py(-forward), heading }));
  const line = points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");

  const prints: TrackArt["prints"] = [];
  const wheels = report.footwear === "wheels";
  const gap = (wheels ? 0.02 : 0.045) / scale;
  let travelled = 0, next = 0, side = 1;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    const d = Math.hypot(b.x - a.x, b.y - a.y);
    while (travelled + d >= next && d > 0) {
      const t = (next - travelled) / d;
      const x = a.x + (b.x - a.x) * t, y = a.y + (b.y - a.y) * t;
      const heading = a.heading + (b.heading - a.heading) * t;
      const rad = (heading * Math.PI) / 180;
      const off = 0.042 / scale;
      // Heading 0 points up the drawing; "left" of that is toward -x.
      const lx = -Math.cos(rad), ly = Math.sin(rad);
      if (wheels) {
        prints.push({ x: x + lx * off, y: y + ly * off, angle: -heading, side: 1 });
        prints.push({ x: x - lx * off, y: y - ly * off, angle: -heading, side: -1 });
      } else {
        prints.push({ x: x + lx * off * side, y: y + ly * off * side, angle: -heading, side });
        side = -side;
      }
      next += gap;
    }
    travelled += d;
  }
  const last = points[points.length - 1] ?? { x: 50, y: 50, heading: 0 };
  return {
    prints: prints.slice(-400),
    line,
    start: { x: points[0]?.x ?? 50, y: points[0]?.y ?? 50 },
    end: { x: last.x, y: last.y, angle: -last.heading },
    scale,
    onTheSpot,
    turned: report.end.turned,
    goal: options.goal ? { x: px(-options.goal.left), y: py(-options.goal.forward) } : null,
  };
}

/** "38 cm ahead, 12 cm to the left, turned 90° left" — a report in a line. */
export function reportLine(report: MoveReport): string {
  const parts: string[] = [];
  const f = Math.round(report.end.forward * 100), l = Math.round(report.end.left * 100), t = Math.round(report.end.turned);
  if (Math.abs(f) >= 3) parts.push(`${Math.abs(f)} cm ${f > 0 ? "ahead" : "back"}`);
  if (Math.abs(l) >= 3) parts.push(`${Math.abs(l)} cm to the ${l > 0 ? "left" : "right"}`);
  if (Math.abs(t) >= 8) parts.push(`turned ${Math.abs(t)}° to the ${t > 0 ? "left" : "right"}`);
  if (parts.length === 0) return "Stays on the spot";
  return `Ends ${parts.join(", ")}`;
}

export function seconds(value: number): string {
  return value >= 60 ? `${Math.floor(value / 60)} min ${Math.round(value % 60)} s` : `${value >= 10 ? Math.round(value) : Number(value.toFixed(1))} s`;
}
