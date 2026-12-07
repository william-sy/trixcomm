// Drawing on a shared screen: the tools and colours, and how a stroke is painted. Used by the
// layer over your own shared screen (ShareOverlay) and by viewers drawing on someone's share
// (ScreenDraw), whose strokes the sharer's layer paints so everyone sees them in the video.
import type { t } from "./i18n";

export type Tool = "pen" | "highlighter" | "arrow" | "laser";
export interface DrawState { tool: Tool | null; color: string }

/** Who may draw on your shared screen: nobody, whoever you allow when they ask, anyone in the call. */
export type DrawAccess = "off" | "ask" | "anyone";
export const DRAW_ACCESS: readonly DrawAccess[] = ["off", "ask", "anyone"];

/** A viewer's stroke as it travels: points from 0 to 1 across and down the shared screen. */
export interface RemoteStroke {
  kind: "stroke";
  id: number;
  tool: Tool;
  color: string;
  points: [number, number][];
  /** The points replace what came before (an arrow: its start and where it points now). */
  replace?: boolean;
  end?: boolean;
}

export const COLORS = ["#e8394f", "#ffb900", "#2b88d8", "#13a10e", "#ffffff"];
export const TOOLS: { id: Tool; icon: string; label: Parameters<typeof t>[0] }[] = [
  { id: "pen", icon: "✎", label: "draw.pen" },
  { id: "highlighter", icon: "▍", label: "draw.highlighter" },
  { id: "arrow", icon: "↗", label: "draw.arrow" },
  { id: "laser", icon: "●", label: "draw.laser" },
];


export interface Stroke {
  tool: Tool;
  color: string;
  points: [number, number][];
  /** When the pen was lifted (laser strokes fade from then on). */
  ended?: number;
  /** Someone else's stroke on your screen: who drew it (a name tag shows while they draw)… */
  who?: string;
  /** …and when it last grew (performance.now()). */
  touched?: number;
}

/** How long a name tag stays after someone's stroke stopped growing. */
export const TAG_MS = 2500;

export const LASER_FADE = 1200;

export function paint(ctx: CanvasRenderingContext2D, s: Stroke, now: number) {
  if (!s.points.length) return;
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = s.color;
  ctx.lineWidth = s.tool === "highlighter" ? 22 : s.tool === "laser" ? 5 : 4;
  if (s.tool === "highlighter") ctx.globalAlpha = 0.35;
  if (s.tool === "laser") {
    ctx.globalAlpha = s.ended ? Math.max(0, 1 - (now - s.ended) / LASER_FADE) : 1;
    ctx.shadowColor = s.color;
    ctx.shadowBlur = 14;
  }
  ctx.beginPath();
  ctx.moveTo(...s.points[0]!);
  for (const p of s.points.slice(1)) ctx.lineTo(...p);
  if (s.points.length === 1) ctx.lineTo(s.points[0]![0] + 0.1, s.points[0]![1]);
  ctx.stroke();
  if (s.tool === "arrow" && s.points[1]) {
    const [[x1, y1], [x2, y2]] = s.points as [[number, number], [number, number]];
    const angle = Math.atan2(y2 - y1, x2 - x1);
    const head = 18;
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - head * Math.cos(angle - 0.45), y2 - head * Math.sin(angle - 0.45));
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - head * Math.cos(angle + 0.45), y2 - head * Math.sin(angle + 0.45));
    ctx.stroke();
  }
  ctx.restore();
}

/** A name tag beside the end of someone else's stroke, while they're drawing. */
export function paintTag(ctx: CanvasRenderingContext2D, s: Stroke, now: number) {
  const last = s.points[s.points.length - 1];
  if (!s.who || !last || !s.touched || now - s.touched > TAG_MS) return;
  ctx.save();
  ctx.globalAlpha = Math.min(1, (TAG_MS - (now - s.touched)) / 600);
  ctx.font = "600 12px -apple-system, 'Segoe UI', sans-serif";
  const w = ctx.measureText(s.who).width + 12;
  const [x, y] = [last[0] + 10, last[1] + 10];
  ctx.fillStyle = s.color;
  ctx.beginPath();
  ctx.roundRect(x, y, w, 20, 6);
  ctx.fill();
  ctx.fillStyle = s.color === "#ffffff" || s.color === "#ffb900" ? "#111" : "#fff";
  ctx.textBaseline = "middle";
  ctx.fillText(s.who, x + 6, y + 10);
  ctx.restore();
}
