import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { backend } from "./backend";
import { t } from "./i18n";
import { loadSettings, saveSettings } from "./settings";
import { drawPointer, POINTER_STYLES, PointerState, type PointerStyle } from "./pointer";
import { applyWidgetEvent, CORNERS, WIDGET_KINDS, WidgetLayer, type Corner, type Widget, type WidgetEvent, type WidgetKind } from "./widgets";
import { COLORS, DRAW_ACCESS, LASER_FADE, paint, paintTag, TAG_MS, TOOLS, type DrawAccess, type DrawState, type RemoteStroke, type Stroke, type Tool } from "./drawing";

// The windows shown while you share your screen (see screenShare.ts): the main entry point
// renders this instead of the app when the window was opened as #share-border, #share-bar
// (":draw" when drawing is possible) or #share-draw.

const [kind, option] = location.hash.slice(1).split(":");
export const isShareOverlay = kind === "share-border" || kind === "share-bar" || kind === "share-draw";

if (isShareOverlay) document.documentElement.classList.add("share-overlay");

const setDraw = (tool: Tool | null, color: string) => void invoke("share_draw", { tool, color }).catch(() => {});

interface Pointer { style: PointerStyle; size: number }
const savedPointer = (): Pointer => { const s = loadSettings(); return { style: s.sharePointer, size: s.sharePointerSize }; };
const setPointer = (p: Pointer) => void invoke("share_pointer_style", { style: p.style, size: p.size }).catch(() => {});
/** A style or size picked on the bar: used now and kept as the choice in Settings (the app
 *  follows through the storage event). */
const choosePointer = (p: Pointer) => {
  setPointer(p);
  saveSettings({ ...loadSettings(), sharePointer: p.style, sharePointerSize: p.size });
};

/** The big pointer as chosen in Settings, changed by the bar's button for this share. */
function usePointer(): Pointer {
  const [pointer, set] = useState(savedPointer);
  useEffect(() => {
    const off = listen<Pointer>("trix://pointer", (e) => set(e.payload));
    return () => void off.then((f) => f());
  }, []);
  return pointer;
}

export function ShareOverlay() {
  if (kind === "share-border") return <div className="share-border" />;
  if (kind === "share-draw") return <DrawLayer />;
  return <ShareBar canDraw={option === "draw"} />;
}

function ShareBar({ canDraw }: { canDraw: boolean }) {
  const [draw, setState] = useState<DrawState>({ tool: null, color: COLORS[0]! });
  useEffect(() => {
    const off = listen<DrawState>("trix://draw", (e) => setState(e.payload));
    return () => void off.then((f) => f());
  }, []);
  // After a stroke the bar has the keyboard; Esc stops drawing from here too.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && draw.tool) setDraw(null, draw.color); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [draw]);
  const pointer = usePointer();
  // Others drawing: who may, and who's asking (answered one at a time).
  const [access, setAccessState] = useState<DrawAccess>(() => loadSettings().othersDraw ?? "ask");
  const [asks, setAsks] = useState<{ sid: string; name: string }[]>([]);
  useEffect(() => {
    const offs = [
      listen<{ access: DrawAccess }>("trix://draw-access", (e) => setAccessState(e.payload.access)),
      listen<{ sid: string; name: string }>("trix://draw-ask", (e) => setAsks((a) => [...a.filter((x) => x.sid !== e.payload.sid), e.payload])),
    ];
    return () => offs.forEach((off) => void off.then((f) => f()));
  }, []);
  const setAccess = (value: DrawAccess) => {
    void invoke("share_relay", { event: "trix://draw-access", payload: { access: value } }).catch(() => {});
    saveSettings({ ...loadSettings(), othersDraw: value });
    if (value !== "ask") setAsks([]);
  };
  // A screenshot of the shared screen (the call takes it; it has the screen): "✓" once saved.
  const [shot, setShot] = useState<string | null>(null);
  useEffect(() => {
    const off = listen<{ path?: string; error?: string }>("trix://share-snapshot-saved", (e) => {
      setShot(e.payload.path ? "✓" : "⚠");
      window.setTimeout(() => setShot(null), 2500);
    });
    return () => void off.then((f) => f());
  }, []);
  const snapshot = () => void invoke("share_relay", { event: "trix://share-snapshot", payload: {} }).catch(() => {});
  // Paused for the others (the call tells), the bar's row, and the widgets shown.
  const [paused, setPaused] = useState(false);
  const [mode, setMode] = useState<"main" | "more" | "widgets">("main");
  const [widgets, setWidgets] = useState<Widget[]>([]);
  const [kind, setKind] = useState<WidgetKind>("timer");
  const [minutes, setMinutes] = useState(5);
  const [caption, setCaption] = useState("");
  const [corner, setCorner] = useState<Corner>("tr");
  useEffect(() => {
    const offs = [
      listen<{ paused: boolean }>("trix://share-paused", (e) => setPaused(e.payload.paused)),
      listen<WidgetEvent>("trix://widget", (e) => setWidgets((w) => applyWidgetEvent(w, e.payload))),
    ];
    return () => offs.forEach((off) => void off.then((f) => f()));
  }, []);
  const sendWidget = (e: WidgetEvent) => void invoke("share_relay", { event: "trix://widget", payload: e }).catch(() => {});
  const answer = (sid: string, allow: boolean) => {
    void invoke("share_relay", { event: "trix://draw-answer", payload: { sid, allow } }).catch(() => {});
    setAsks((a) => a.filter((x) => x.sid !== sid));
  };
  // On with the style from Settings (or the arrow when Settings has it off), or off.
  const togglePointer = () => {
    const saved = savedPointer();
    setPointer(pointer.style !== "off" ? { ...pointer, style: "off" } : { style: saved.style === "off" ? "arrow" : saved.style, size: saved.size });
  };
  const stop = <button className="btn small danger" onClick={() => { setDraw(null, draw.color); void backend.stopSharing().catch(() => {}); }}>{t("mxcall.stopShare")}</button>;

  if (draw.tool) {
    return (
      <div className="share-bar drawing" data-tauri-drag-region>
        {TOOLS.map((tool) => (
          <button key={tool.id} className={`draw-tool ${draw.tool === tool.id ? "on" : ""}`} title={t(tool.label)} onClick={() => setDraw(tool.id, draw.color)}>{tool.icon}</button>
        ))}
        <span className="draw-sep" />
        {COLORS.map((c) => (
          <button key={c} className={`draw-color ${draw.color === c ? "on" : ""}`} style={{ background: c }} title={c} onClick={() => setDraw(draw.tool, c)} />
        ))}
        <span className="draw-sep" />
        <button className="btn small" onClick={() => void invoke("share_draw_clear").catch(() => {})}>{t("draw.clear")}</button>
        <button className="btn small primary" onClick={() => setDraw(null, draw.color)}>{t("draw.done")}</button>
        {stop}
      </div>
    );
  }
  const ask = canDraw ? asks[0] : undefined;
  if (ask) {
    return (
      <div className="share-bar asking" data-tauri-drag-region>
        <span className="share-text" data-tauri-drag-region>✎ {t("othersDraw.asks", { name: ask.name })}</span>
        <button className="btn small primary" onClick={() => answer(ask.sid, true)}>{t("othersDraw.allow")}</button>
        <button className="btn small" onClick={() => answer(ask.sid, false)}>{t("othersDraw.deny")}</button>
      </div>
    );
  }
  const pauseButton = (
    <button className={`btn small ${paused ? "on" : ""}`} title={paused ? t("share.resumeHint") : t("share.pauseHint")}
      onClick={() => void invoke("share_relay", { event: "trix://share-pause", payload: { paused: !paused } }).catch(() => {})}>{paused ? `▶ ${t("share.resume")}` : "⏸"}</button>
  );
  const switchButton = <button className="btn small" title={t("share.switchHint")} onClick={() => void invoke("share_relay", { event: "trix://share-switch", payload: {} }).catch(() => {})}>⇄</button>;

  // Widgets on the shared screen: what to add, and the ones shown.
  if (mode === "widgets") {
    const add = () => {
      const id = `w${Date.now()}`;
      const widget: Widget | null = kind === "timer" ? { id, corner, kind, minutes, ends: Date.now() + minutes * 60_000 }
        : kind === "stopwatch" ? { id, corner, kind, started: Date.now() }
          : kind === "clock" ? { id, corner, kind }
            : caption.trim() ? { id, corner, kind, text: caption.trim() } : null;
      if (widget) sendWidget({ action: "add", widget });
      setCaption("");
    };
    return (
      <div className="share-bar widgets" data-tauri-drag-region>
        <select className="share-select" value={kind} aria-label={t("widget.kind")} onChange={(e) => setKind(e.target.value as WidgetKind)}>
          {WIDGET_KINDS.map((k) => <option key={k} value={k}>{t(`widget.${k}`)}</option>)}
        </select>
        {kind === "timer" && <label className="share-field"><input type="number" min={1} max={240} value={minutes} onChange={(e) => setMinutes(Math.max(1, Math.min(240, Number(e.target.value) || 1)))} /> {t("widget.minutes")}</label>}
        {kind === "caption" && <input className="share-caption" value={caption} maxLength={80} placeholder={t("widget.captionPlaceholder")} onChange={(e) => setCaption(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") add(); }} />}
        <select className="share-select" value={corner} aria-label={t("widget.corner")} onChange={(e) => setCorner(e.target.value as Corner)}>
          {CORNERS.map((c) => <option key={c} value={c}>{t(`widget.corner.${c}`)}</option>)}
        </select>
        <button className="btn small primary" disabled={kind === "caption" && !caption.trim()} onClick={add}>{t("widget.add")}</button>
        <span className="draw-sep" />
        {widgets.length > 0 && <button className="btn small" onClick={() => sendWidget({ action: "clear" })}>{t("widget.removeAll", { count: widgets.length })}</button>}
        <span className="spacer" />
        <button className="btn small" onClick={() => setMode("main")}>{t("draw.done")}</button>
      </div>
    );
  }
  // The rarer choices: who may draw, the pointer's style and size.
  if (mode === "more") {
    return (
      <div className="share-bar more" data-tauri-drag-region>
        <select className="share-select" value={access} title={t("othersDraw.hint")} aria-label={t("othersDraw.label")} onChange={(e) => setAccess(e.target.value as DrawAccess)}>
          {DRAW_ACCESS.map((a) => <option key={a} value={a}>{t(`othersDraw.${a}`)}</option>)}
        </select>
        <span className="draw-sep" />
        <span className="share-text small">➚</span>
        <select className="share-select" value={pointer.style} title={t("pointer.style")} aria-label={t("pointer.style")} onChange={(e) => choosePointer({ ...pointer, style: e.target.value as PointerStyle })}>
          {POINTER_STYLES.map((p) => <option key={p} value={p}>{t(`pointer.${p}`)}</option>)}
        </select>
        <select className="share-select" value={pointer.size} title={t("pointer.size")} aria-label={t("pointer.size")} onChange={(e) => choosePointer({ ...pointer, size: Number(e.target.value) })}>
          {[1, 2, 3, 4].map((n) => <option key={n} value={n}>{["S", "M", "L", "XL"][n - 1]}</option>)}
        </select>
        <span className="spacer" />
        <button className="btn small" onClick={() => setMode("main")}>{t("draw.done")}</button>
      </div>
    );
  }
  return (
    <div className="share-bar" data-tauri-drag-region>
      <span className={`share-dot ${paused ? "paused" : ""}`} />
      <span className="share-text" data-tauri-drag-region>{paused ? t("share.pausedForOthers") : t("share.youreSharing")}</span>
      {pauseButton}
      {switchButton}
      {canDraw && <button className="btn small" title={t("draw.hint")} onClick={() => setDraw("pen", draw.color)}>✎ {t("draw.start")}</button>}
      {canDraw && <button className={`btn small ${pointer.style !== "off" ? "on" : ""}`} title={t("pointer.hint")} aria-pressed={pointer.style !== "off"} onClick={togglePointer}>➚</button>}
      {canDraw && <button className={`btn small ${widgets.length ? "on" : ""}`} title={t("widget.hint")} onClick={() => setMode("widgets")}>⏱</button>}
      {canDraw && <button className="btn small" title={t("snapshot.hint")} onClick={snapshot}>{shot ?? "📸"}</button>}
      {canDraw && <button className="btn small" title={t("share.more")} onClick={() => setMode("more")}>⋯</button>}
      {stop}
    </div>
  );
}

/** The see-through layer you draw on; it's captured with the screen, so the others see it. */
function DrawLayer() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const state = useRef<DrawState>({ tool: null, color: COLORS[0]! });
  const strokes = useRef<Stroke[]>([]);
  const current = useRef<Stroke | null>(null);
  const frame = useRef(0);
  const [tool, setTool] = useState<Tool | null>(null);
  // Widgets on the shared screen (added from the sharing bar).
  const [widgets, setWidgets] = useState<Widget[]>([]);
  useEffect(() => {
    const off = listen<WidgetEvent>("trix://widget", (e) => setWidgets((w) => applyWidgetEvent(w, e.payload)));
    return () => void off.then((f) => f());
  }, []);
  // Strokes by others: who drew each, and the ones still growing by sender and stroke id.
  const remote = useRef(new Map<Stroke, string>());
  const byKey = useRef(new Map<string, Stroke>());

  const render = () => {
    frame.current = 0;
    const c = canvas.current;
    if (!c) return;
    const ctx = c.getContext("2d")!;
    const scale = window.devicePixelRatio || 1;
    if (c.width !== Math.round(innerWidth * scale)) { c.width = Math.round(innerWidth * scale); c.height = Math.round(innerHeight * scale); }
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    const now = performance.now();
    strokes.current = strokes.current.filter((s) => s.tool !== "laser" || !s.ended || now - s.ended < LASER_FADE);
    for (const s of strokes.current) paint(ctx, s, now);
    for (const s of strokes.current) paintTag(ctx, s, now);
    // Keep animating while a laser stroke is fading or a name tag is showing.
    if (strokes.current.some((s) => s.tool === "laser" || (s.touched && now - s.touched < TAG_MS))) frame.current = requestAnimationFrame(render);
  };
  const redraw = () => { if (!frame.current) frame.current = requestAnimationFrame(render); };

  useEffect(() => {
    const offs = [
      listen<DrawState>("trix://draw", (e) => { state.current = e.payload; setTool(e.payload.tool); }),
      listen("trix://draw-clear", () => { strokes.current = []; remote.current.clear(); redraw(); }),
      // Others drawing on this screen (from the call): their points are 0–1 across the screen.
      listen<(RemoteStroke | { kind: "clear" }) & { from: string; name?: string }>("trix://remote-draw", (e) => {
        const p = e.payload;
        if (p.kind === "clear") {
          strokes.current = strokes.current.filter((s) => !remote.current.has(s) || remote.current.get(s) !== p.from);
          for (const [s, from] of remote.current) if (from === p.from) remote.current.delete(s);
          return redraw();
        }
        const key = `${p.from}:${p.id}`;
        let s = byKey.current.get(key);
        if (!s) {
          s = { tool: p.tool, color: p.color, points: [], who: p.name };
          byKey.current.set(key, s);
          remote.current.set(s, p.from);
          strokes.current.push(s);
        }
        const pts = (p.points ?? []).map(([x, y]) => [x * innerWidth, y * innerHeight] as [number, number]);
        s.points = p.replace ? pts : [...s.points, ...pts];
        s.touched = performance.now();
        if (p.end) { s.ended = performance.now(); byKey.current.delete(key); }
        redraw();
      }),
    ];
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setDraw(null, state.current.color); };
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", redraw);
    return () => {
      offs.forEach((off) => void off.then((f) => f()));
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", redraw);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <>
    <canvas ref={canvas} className={`draw-layer ${tool ? "active" : ""}`}
      onPointerDown={(e) => {
        const { tool: active, color } = state.current;
        if (!active) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        current.current = { tool: active, color, points: [[e.clientX, e.clientY]] };
        strokes.current.push(current.current);
        redraw();
      }}
      onPointerMove={(e) => {
        const s = current.current;
        if (!s) return;
        if (s.tool === "arrow") s.points[1] = [e.clientX, e.clientY];
        else s.points.push([e.clientX, e.clientY]);
        redraw();
      }}
      onPointerUp={() => {
        if (current.current) current.current.ended = performance.now();
        current.current = null;
        redraw();
        void invoke("share_raise_bar").catch(() => {});
      }} />
    {/* While drawing, the pen is the pointer. */}
    <PointerLayer hidden={!!tool} />
    <WidgetLayer widgets={widgets} />
    </>
  );
}

/** The big pointer over the shared screen, following the real one (asked from the host each frame). */
function PointerLayer({ hidden }: { hidden: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { style, size } = usePointer();
  useEffect(() => {
    const c = canvas.current;
    const ctx = c?.getContext("2d");
    if (!c || !ctx) return;
    const clear = () => ctx.clearRect(0, 0, c.width, c.height);
    if (style === "off" || hidden) return clear();
    let live = true;
    const state = new PointerState();
    let last = "";
    const tick = async () => {
      if (!live) return;
      const at = await invoke<[number, number, boolean] | null>("share_pointer").catch(() => null);
      if (!live) return;
      const now = performance.now();
      const key = at ? at.join() : "";
      // Drawn again only when the pointer moved, clicked or still has something animating.
      if (key !== last || state.busy(now)) {
        last = key;
        const scale = window.devicePixelRatio || 1;
        if (c.width !== Math.round(innerWidth * scale)) { c.width = Math.round(innerWidth * scale); c.height = Math.round(innerHeight * scale); }
        ctx.setTransform(scale, 0, 0, scale, 0, 0);
        ctx.clearRect(0, 0, innerWidth, innerHeight);
        if (at) {
          state.move(at[0], at[1], at[2], now);
          drawPointer(ctx, style, size, at[0], at[1], state, now);
        }
      }
      window.setTimeout(() => void tick(), 16);
    };
    void tick();
    return () => { live = false; clear(); };
  }, [style, size, hidden]);
  return <canvas ref={canvas} className="pointer-layer" />;
}
