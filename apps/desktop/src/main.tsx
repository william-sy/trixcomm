import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ErrorBoundary } from "./ErrorBoundary";
import "./styles.css";
// The emoji styles to choose from (Settings → Emoji & stickers); a font loads only once it's used.
import "twemoji-colr-font/twemoji.css";
import "@fontsource/noto-emoji/400.css";
import "./keys";
import "./a11y";
import { applySettings, loadSettings } from "./settings";
import { ShareOverlay, isShareOverlay } from "./ShareOverlay";
import { CallWindow, isCallWindow } from "./OwnCallWindow";
import { ReminderWindow, isReminderWindow } from "./MeetingReminder";


// Before the first render, so there is no flash of the wrong theme.
applySettings(loadSettings());

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      {isShareOverlay ? <ShareOverlay /> : isCallWindow ? <CallWindow /> : isReminderWindow ? <ReminderWindow /> : <App />}
    </ErrorBoundary>
  </StrictMode>,
);
