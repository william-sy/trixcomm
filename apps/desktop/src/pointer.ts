// The big pointer while you share your screen: drawn on the see-through layer that's captured
// with the screen (ShareOverlay's DrawLayer), at the real pointer's tip, so the others see where
// you point. The real pointer keeps working underneath. Also used by the preview in Settings.

export type PointerStyle = "off" | "arrow" | "glow" | "comet" | "hand";
export const POINTER_STYLES: readonly PointerStyle[] = ["off", "arrow", "glow", "comet", "hand"];
/** Sizes 1–4: how much larger than a normal pointer. */
export const POINTER_SCALE = [0, 1.6, 2.4, 3.4, 4.8] as const;

const RIPPLE_MS = 500;
const TRAIL_MS = 260;
const ACCENT = "#ff7a1a";

interface Ripple { x: number; y: number; at: number; strength: number }

/** What a pointer remembers between frames: its trail, the clicks still rippling. */
export class PointerState {
  trail: { x: number; y: number; at: number }[] = [];
  ripples: Ripple[] = [];
  clicks: number[] = [];
  down = false;

  /** A new position (and button state) at `now` (performance.now()). */
  move(x: number, y: number, down: boolean, now: number) {
    const last = this.trail[this.trail.length - 1];
    if (!last || last.x !== x || last.y !== y) this.trail.push({ x, y, at: now });
    this.trail = this.trail.filter((p) => now - p.at < TRAIL_MS);
    if (down && !this.down) {
      // Clicking quickly in a row makes each ripple bigger.
      this.clicks = [...this.clicks.filter((t) => now - t < 1200), now];
      this.ripples.push({ x, y, at: now, strength: Math.min(this.clicks.length, 5) });
    }
    this.down = down;
    this.ripples = this.ripples.filter((r) => now - r.at < RIPPLE_MS);
  }

  /** Whether something is still moving (keep drawing frames). */
  busy(now: number): boolean {
    return this.ripples.length > 0 || this.trail.some((p) => now - p.at < TRAIL_MS);
  }
}

/** Draws the pointer with its tip at (x, y). */
export function drawPointer(ctx: CanvasRenderingContext2D, style: PointerStyle, size: number, x: number, y: number, state: PointerState, now: number) {
  if (style === "off") return;
  const s = POINTER_SCALE[Math.min(Math.max(size, 1), 4)]!;
  for (const r of state.ripples) {
    const p = (now - r.at) / RIPPLE_MS;
    ctx.save();
    ctx.globalAlpha = 1 - p;
    ctx.strokeStyle = ACCENT;
    ctx.lineWidth = (3 + r.strength) * (1 - p) + 1;
    ctx.beginPath();
    ctx.arc(r.x, r.y, (6 + p * (14 + 9 * r.strength)) * s, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }
  // Pressed: a little smaller, as if pushed in.
  const press = state.down ? 0.86 : 1;
  if (style === "glow") return glow(ctx, x, y, s, press);
  if (style === "comet") trail(ctx, state, s, now);
  if (style === "hand") return hand(ctx, x, y, s * press, state);
  arrow(ctx, x, y, s * press);
}

function arrow(ctx: CanvasRenderingContext2D, x: number, y: number, s: number) {
  // A pointer arrow, 12 × 19 units with its tip at the origin.
  const shape: [number, number][] = [[0, 0], [0, 16.5], [4, 12.8], [6.8, 19], [9.4, 17.9], [6.7, 11.9], [11.8, 11.9]];
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(s * 1.15, s * 1.15);
  ctx.beginPath();
  shape.forEach(([px, py], i) => (i ? ctx.lineTo(px, py) : ctx.moveTo(px, py)));
  ctx.closePath();
  ctx.shadowColor = "rgba(0, 0, 0, 0.35)";
  ctx.shadowBlur = 3;
  ctx.shadowOffsetY = 1;
  ctx.fillStyle = "#111";
  ctx.fill();
  ctx.shadowColor = "transparent";
  ctx.lineJoin = "round";
  ctx.lineWidth = 1.3;
  ctx.strokeStyle = "#fff";
  ctx.stroke();
  ctx.restore();
}

function glow(ctx: CanvasRenderingContext2D, x: number, y: number, s: number, press: number) {
  const r = 22 * s * press;
  const g = ctx.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, "rgba(255, 214, 0, 0.55)");
  g.addColorStop(0.65, "rgba(255, 214, 0, 0.32)");
  g.addColorStop(1, "rgba(255, 214, 0, 0)");
  ctx.save();
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = "rgba(255, 190, 0, 0.9)";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(x, y, r * 0.62, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

/** A comet's tail behind the pointer, thinner and fainter towards its end. */
function trail(ctx: CanvasRenderingContext2D, state: PointerState, s: number, now: number) {
  const pts = state.trail;
  ctx.save();
  ctx.lineCap = "round";
  for (let i = 1; i < pts.length; i++) {
    const age = 1 - (now - pts[i]!.at) / TRAIL_MS;
    if (age <= 0) continue;
    ctx.globalAlpha = age * 0.8;
    ctx.strokeStyle = ACCENT;
    ctx.lineWidth = Math.max(1, 7 * s * age);
    ctx.beginPath();
    ctx.moveTo(pts[i - 1]!.x, pts[i - 1]!.y);
    ctx.lineTo(pts[i]!.x, pts[i]!.y);
    ctx.stroke();
  }
  ctx.restore();
}

/** The system's pointing-up emoji, its fingertip on the spot, leaning the way it moves. */
function hand(ctx: CanvasRenderingContext2D, x: number, y: number, s: number, state: PointerState) {
  const px = 30 * s;
  const pts = state.trail;
  const dx = pts.length > 1 ? pts[pts.length - 1]!.x - pts[0]!.x : 0;
  const lean = Math.max(-0.35, Math.min(0.35, dx / 300));
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(lean);
  ctx.font = `${px}px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  // The fingertip sits about a twentieth below the glyph's top, a little left of centre.
  ctx.shadowColor = "rgba(0, 0, 0, 0.3)";
  ctx.shadowBlur = 4;
  ctx.fillText("👆", px * 0.06, -px * 0.08);
  ctx.restore();
}
