import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { backend } from "./backend";
import { storedCorner } from "./callCard";
import { warmUpEffects } from "./cameraEffects";
import { warmUpNoise } from "./noiseSuppression";
import { ErrorBoundary } from "./ErrorBoundary";
import { friendlyError } from "./i18n";
import { useMatrixCallEngine } from "./calls";
import { CallScreen } from "./CallScreen";
import { setCallsInOwnWindow } from "./talkCalls";
import type { CallWindowParams } from "./talkCallHost";
import type { Conversation } from "./types";

// A Matrix 1:1 call in a webview of its own (opened by useMatrixCalls in the app): docked in the
// app, or moved into a window of its own and back, the call staying connected.

export function MatrixCallWindow({ p }: { p: CallWindowParams }) {
  const [docked, setDocked] = useState(() => p.docked !== false);
  const [notice, setNotice] = useState<string | null>(null);
  const calls = useMatrixCallEngine(p.conversation, p.name, p.matrix!, (e) => setNotice(friendlyError(e)));
  const call = calls.call;
  const callsRef = useRef(calls);
  callsRef.current = calls;

  useEffect(() => {
    const timer = window.setTimeout(() => { warmUpEffects(); warmUpNoise(); }, 0);
    const offs = [
      // Its window's close button: hang up properly first.
      listen("trix://leave-call", () => {
        const c = callsRef.current;
        if (!c.call || c.call.phase === "ended") void backend.closeCallWindow().catch(() => {});
        else c.hangup();
      }),
      listen<boolean>("trix://call-docked", (e) => setDocked(e.payload)),
      // "Show" in the app while minimised.
      listen("trix://call-expand", () => callsRef.current.setMinimized(false)),
    ];
    return () => { window.clearTimeout(timer); offs.forEach((off) => void off.then((f) => f())); };
  }, []);

  // Minimised: in the app the webview shrinks to the card, in its own window the window is minimised.
  const minimized = !!call?.minimized;
  useEffect(() => {
    if (!call) return;
    const card = docked && minimized ? document.querySelector<HTMLElement>(".call-mini") : null;
    if (!card) return void backend.dockCallWindow(minimized, 0).catch(() => {});
    const report = () => void backend.dockCallWindow(true, Math.ceil(card.getBoundingClientRect().height), storedCorner()).catch(() => {});
    report();
    const observer = new ResizeObserver(report);
    observer.observe(card);
    return () => observer.disconnect();
  }, [minimized, docked, !!call]); // eslint-disable-line react-hooks/exhaustive-deps

  // After a move: tells the app how big this page is laid out (a page may keep its old size).
  useEffect(() => {
    const report = () => void backend.callPageSize(window.innerWidth, window.innerHeight).catch(() => {});
    const timers = [300, 1200].map((ms) => window.setTimeout(report, ms));
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [docked]);

  // Call over: the webview goes too, after showing how it ended.
  useEffect(() => {
    if (call?.phase !== "ended") return;
    const timer = window.setTimeout(() => void backend.closeCallWindow().catch(() => {}), 2500);
    return () => window.clearTimeout(timer);
  }, [call?.phase]);

  const conversation = { id: p.conversation, orgId: p.account, name: p.name, avatar: p.avatar, kind: "direct" } as Conversation;
  const popOut = () => {
    calls.setMinimized(false);
    setCallsInOwnWindow(true);
    void backend.popOutCall().catch((e) => setNotice(String(e)));
  };
  const popIn = () => {
    setCallsInOwnWindow(false);
    void backend.popInCall().catch((e) => setNotice(String(e)));
  };
  return (
    <>
      <ErrorBoundary>
        <CallScreen calls={calls} conversation={conversation} inWindow={{ docked, onPopOut: docked ? popOut : undefined, onPopIn: docked ? undefined : popIn }} />
      </ErrorBoundary>
      {notice && <div className="notice call-window-notice" role="alert" onClick={() => setNotice(null)}>{notice}</div>}
    </>
  );
}
