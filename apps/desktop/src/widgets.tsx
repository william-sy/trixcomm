import { useEffect, useState } from "react";
import { t } from "./i18n";

// Widgets on your shared screen: a timer, a stopwatch, a clock or a caption, placed in a corner of
// the drawing layer, which is captured with the screen, so everyone sees them in the share (also
// in Talk's own apps). Added and removed from the sharing bar ("trix://widget").

export type Corner = "tl" | "tr" | "bl" | "br";
export const CORNERS: readonly Corner[] = ["tr", "tl", "br", "bl"];

export type Widget =
  | { id: string; corner: Corner; kind: "timer"; minutes: number; ends: number }
  | { id: string; corner: Corner; kind: "stopwatch"; started: number }
  | { id: string; corner: Corner; kind: "clock" }
  | { id: string; corner: Corner; kind: "caption"; text: string };

export type WidgetKind = Widget["kind"];
export const WIDGET_KINDS: readonly WidgetKind[] = ["timer", "stopwatch", "clock", "caption"];

export type WidgetEvent = { action: "add"; widget: Widget } | { action: "remove"; id: string } | { action: "clear" };

const two = (n: number) => String(n).padStart(2, "0");
const clockOf = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  return h ? `${h}:${two(Math.floor((s % 3600) / 60))}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
};

/** A widget as text now: what it shows, and whether it wants attention (a timer near or at its end). */
export function widgetText(w: Widget, now: number): { text: string; label?: string; urgent?: boolean; done?: boolean } {
  if (w.kind === "timer") {
    const left = w.ends - now;
    return { text: left > 0 ? clockOf(left) : t("widget.timesUp"), label: "⏱", urgent: left > 0 && left <= 60_000, done: left <= 0 };
  }
  if (w.kind === "stopwatch") return { text: clockOf(now - w.started), label: "⏲" };
  if (w.kind === "clock") return { text: new Date(now).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }), label: "🕒" };
  return { text: w.text };
}

/** The widgets, in their corners (drawn on the captured layer). */
export function WidgetLayer({ widgets }: { widgets: Widget[] }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!widgets.length) return;
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [widgets.length]);
  if (!widgets.length) return null;
  return (
    <>
      {CORNERS.map((corner) => {
        const here = widgets.filter((w) => w.corner === corner);
        return here.length ? (
          <div key={corner} className={`share-widgets ${corner}`}>
            {here.map((w) => {
              const shown = widgetText(w, now);
              return (
                <div key={w.id} className={`share-widget ${w.kind} ${shown.urgent ? "urgent" : ""} ${shown.done ? "done" : ""}`}>
                  {shown.label && <span className="share-widget-label">{shown.label}</span>}
                  <span>{shown.text}</span>
                </div>
              );
            })}
          </div>
        ) : null;
      })}
    </>
  );
}

/** Keeps a list of widgets in step with the sharing bar's events. */
export function applyWidgetEvent(list: Widget[], e: WidgetEvent): Widget[] {
  if (e.action === "add") return [...list.filter((w) => w.id !== e.widget.id), e.widget];
  if (e.action === "remove") return list.filter((w) => w.id !== e.id);
  return [];
}
