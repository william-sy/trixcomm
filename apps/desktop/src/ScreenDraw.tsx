import { useEffect, useRef } from "react";
import { COLORS, LASER_FADE, paint, TOOLS, type DrawState, type RemoteStroke, type Stroke } from "./drawing";
import { t } from "./i18n";
import type { TalkPeerView } from "./talkCalls";

// Drawing on someone else's shared screen in a call, when they let you (they share with
// Trixcomm). Your strokes go to them as points from 0 to 1 across their screen; their Trixcomm
// paints them on the screen they share, so everyone sees them in the share, Talk's own apps too.
// Here a stroke shows at once and goes once the share has had time to show it.

/** Your own stroke stays drawn here this long after you lift the pen (the share shows it by then). */
const OWN_FOR_MS = 1500;
const SEND_EVERY_MS = 50;

type Send = (payload: RemoteStroke | { kind: "clear" }) => void;

/** The toolbar over the shared screen: a screenshot, and asking to draw, then the tools and colours while allowed. */
export function ScreenDrawBar({ sharer, draw, onDraw, onAsk, onClear, onSnapshot }: {
  sharer: Pick<TalkPeerView, "name" | "canDraw">; draw: DrawState; onDraw: (d: DrawState) => void; onAsk: () => void; onClear: () => void;
  /** Saves a screenshot of the shared screen (with its drawings). */
  onSnapshot?: () => void;
}) {
  const shot = onSnapshot && <button className="btn small" title={t("snapshot.hint")} onClick={onSnapshot}>📸</button>;
  if (!sharer.canDraw) return shot ? <div className="screen-draw-bar">{shot}</div> : null;
  if (sharer.canDraw !== "yes") {
    return (
      <div className="screen-draw-bar">
        {shot}
        <button className="btn small" disabled={sharer.canDraw === "asked"} onClick={onAsk}>
          ✎ {sharer.canDraw === "asked" ? t("othersDraw.waiting", { name: sharer.name }) : t("othersDraw.askButton")}
        </button>
      </div>
    );
  }
  if (!draw.tool) {
    return (
      <div className="screen-draw-bar" title={t("othersDraw.allowedHint", { name: sharer.name })}>
        {shot}
        <button className="btn small" onClick={() => onDraw({ ...draw, tool: "pen" })}>✎ {t("othersDraw.draw")}</button>
      </div>
    );
  }
  return (
    <div className="screen-draw-bar drawing">
      {shot}
      {TOOLS.map((tool) => (
        <button key={tool.id} className={`draw-tool ${draw.tool === tool.id ? "on" : ""}`} title={t(tool.label)} onClick={() => onDraw({ ...draw, tool: tool.id })}>{tool.icon}</button>
      ))}
      <span className="draw-sep" />
      {COLORS.map((c) => (
        <button key={c} className={`draw-color ${draw.color === c ? "on" : ""}`} style={{ background: c }} title={c} onClick={() => onDraw({ ...draw, color: c })} />
      ))}
      <span className="draw-sep" />
      <button className="btn small" onClick={onClear}>{t("othersDraw.clearMine")}</button>
      <button className="btn small primary" onClick={() => onDraw({ ...draw, tool: null })}>{t("othersDraw.stop")}</button>
    </div>
  );
}

/**
 * The layer over the shared screen's video (inside the zoomable view, so it zooms along) that
 * catches the mouse while a tool is picked.
 */
export function ScreenDrawLayer({ draw, send, clearKey }: { draw: DrawState; send: Send; clearKey: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  /** Own strokes, their points 0–1 across the shared screen. */
  const strokes = useRef<Stroke[]>([]);
  const current = useRef<{ stroke: Stroke; id: number; sent: number } | null>(null);
  const frame = useRef(0);
  const nextId = useRef(Date.now() % 1_000_000);

  /** Where the shared picture is inside the video element (object-fit: contain leaves bars). */
  const picture = () => {
    const c = canvas.current!;
    const video = c.parentElement?.querySelector("video");
    const [W, H] = [c.offsetWidth, c.offsetHeight];
    const [vw, vh] = [video?.videoWidth || W, video?.videoHeight || H];
    const fit = Math.min(W / vw, H / vh);
    const [w, h] = [vw * fit, vh * fit];
    return { x: (W - w) / 2, y: (H - h) / 2, w, h };
  };

  /** A pointer position as 0–1 across the shared picture (the view may be zoomed). */
  const at = (e: React.PointerEvent): [number, number] => {
    const c = canvas.current!;
    const rect = c.getBoundingClientRect();
    const scale = rect.width / c.offsetWidth || 1;
    const p = picture();
    const [x, y] = [(e.clientX - rect.left) / scale, (e.clientY - rect.top) / scale];
    const round = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 10_000) / 10_000;
    return [round((x - p.x) / p.w), round((y - p.y) / p.h)];
  };

  const render = () => {
    frame.current = 0;
    const c = canvas.current;
    if (!c) return;
    const ctx = c.getContext("2d")!;
    const scale = window.devicePixelRatio || 1;
    const [W, H] = [c.offsetWidth, c.offsetHeight];
    if (c.width !== Math.round(W * scale) || c.height !== Math.round(H * scale)) { c.width = Math.round(W * scale); c.height = Math.round(H * scale); }
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const now = performance.now();
    strokes.current = strokes.current.filter((s) => !s.ended || now - s.ended < (s.tool === "laser" ? LASER_FADE : OWN_FOR_MS));
    const p = picture();
    for (const s of strokes.current) paint(ctx, { ...s, points: s.points.map(([x, y]) => [p.x + x * p.w, p.y + y * p.h]) }, now);
    if (strokes.current.length) frame.current = requestAnimationFrame(render);
  };
  const redraw = () => { if (!frame.current) frame.current = requestAnimationFrame(render); };
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  // "Clear mine": gone here too.
  useEffect(() => { strokes.current = []; redraw(); }, [clearKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // What's new of the stroke being drawn goes out a few times a second.
  const flush = (end = false) => {
    const cur = current.current;
    if (!cur) return;
    const { stroke } = cur;
    const arrow = stroke.tool === "arrow";
    const points = arrow ? stroke.points.slice(0, 2) : stroke.points.slice(cur.sent);
    if (!points.length && !end) return;
    send({ kind: "stroke", id: cur.id, tool: stroke.tool, color: stroke.color, points, ...(arrow ? { replace: true } : {}), ...(end ? { end: true } : {}) });
    cur.sent = stroke.points.length;
  };
  useEffect(() => {
    const timer = window.setInterval(() => flush(), SEND_EVERY_MS);
    return () => window.clearInterval(timer);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <canvas ref={canvas} className={`screen-draw ${draw.tool ? "active" : ""}`}
      // While drawing, the zoomable view doesn't pan or zoom under the pen.
      onDoubleClick={(e) => { if (draw.tool) e.stopPropagation(); }}
      onPointerDown={(e) => {
        if (!draw.tool) return;
        e.stopPropagation();
        e.currentTarget.setPointerCapture(e.pointerId);
        const stroke: Stroke = { tool: draw.tool, color: draw.color, points: [at(e)] };
        strokes.current.push(stroke);
        current.current = { stroke, id: nextId.current++, sent: 0 };
        redraw();
      }}
      onPointerMove={(e) => {
        const cur = current.current;
        if (!cur) return;
        if (cur.stroke.tool === "arrow") cur.stroke.points[1] = at(e);
        else cur.stroke.points.push(at(e));
        redraw();
      }}
      onPointerUp={() => {
        const cur = current.current;
        if (!cur) return;
        cur.stroke.ended = performance.now();
        flush(true);
        current.current = null;
        redraw();
      }} />
  );
}
