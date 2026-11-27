// Keyboard and screen reader help for the whole app, in one place:
// - Things that act as buttons or checkboxes without being one (a chat row, a file's tick box)
//   respond to Enter and Space as real ones do.
// - Dialogs (all built on the .login-backdrop): announced as dialogs named after their heading;
//   focus moves in when one opens, Tab stays inside, and focus goes back where it was after.
// - F6 / Shift+F6 go to the next or previous part of the window: the rail, the list, the
//   conversation, the message box.

const FOCUSABLE = 'button:not([disabled]), a[href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const visible = (el: Element) => (el as HTMLElement).offsetParent !== null || getComputedStyle(el).position === "fixed";
const focusables = (root: Element) => [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(visible);

// ---- Enter and Space on role="button" / role="checkbox" ----

document.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  const el = e.target as HTMLElement | null;
  if (!el || el.tagName === "BUTTON" || el.tagName === "A" || el.isContentEditable) return;
  const role = el.getAttribute("role");
  if (role !== "button" && role !== "checkbox" && role !== "menuitem") return;
  // Only the element itself, not a key typed in a field inside it.
  if (e.defaultPrevented || el !== document.activeElement) return;
  e.preventDefault();
  el.click();
});

// ---- Dialogs ----

const openers = new WeakMap<Element, Element | null>();

function dialogOpened(backdrop: HTMLElement) {
  openers.set(backdrop, document.activeElement);
  const box = backdrop.firstElementChild as HTMLElement | null;
  if (box && !box.hasAttribute("role")) {
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    const heading = box.querySelector("h1, h2, h3");
    if (heading) {
      heading.id ||= `dialog-title-${Math.random().toString(36).slice(2, 8)}`;
      box.setAttribute("aria-labelledby", heading.id);
    }
  }
  // A field with autoFocus already has it; otherwise the first thing to use.
  requestAnimationFrame(() => {
    if (!backdrop.isConnected || backdrop.contains(document.activeElement)) return;
    focusables(backdrop)[0]?.focus();
  });
}

function dialogClosed(backdrop: Element) {
  const opener = openers.get(backdrop);
  // Back to where you were, unless you've moved on to something else meanwhile.
  requestAnimationFrame(() => {
    const lost = !document.activeElement || document.activeElement === document.body;
    if (lost && opener instanceof HTMLElement && opener.isConnected) opener.focus();
  });
}

new MutationObserver((changes) => {
  for (const change of changes) {
    for (const node of change.addedNodes) if (node instanceof HTMLElement && node.classList.contains("login-backdrop")) dialogOpened(node);
    for (const node of change.removedNodes) if (node instanceof HTMLElement && node.classList.contains("login-backdrop")) dialogClosed(node);
  }
}).observe(document.body, { childList: true, subtree: true });

// Tab and Shift+Tab go round inside the dialog on top.
document.addEventListener("keydown", (e) => {
  if (e.key !== "Tab") return;
  const backdrops = document.querySelectorAll(".login-backdrop");
  const top = backdrops[backdrops.length - 1];
  if (!top) return;
  const items = focusables(top);
  if (!items.length) return;
  const first = items[0]!;
  const last = items[items.length - 1]!;
  const inside = top.contains(document.activeElement);
  if (!inside || (e.shiftKey && document.activeElement === first)) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}, true);

// ---- F6: the parts of the window ----

/** The rail, the list beside it, the conversation (or the view filling the window), the message box. */
function regions(): HTMLElement[] {
  const parts = [
    document.querySelector<HTMLElement>("nav.rail"),
    document.querySelector<HTMLElement>(".panes > aside"),
    document.querySelector<HTMLElement>(".panes > main .messages, .panes > main, .panes > .files-pane, .panes > .calendar-pane"),
    document.querySelector<HTMLElement>(".panes .composer textarea"),
  ];
  return parts.filter((p): p is HTMLElement => !!p && visible(p));
}

function enter(region: HTMLElement) {
  if (region.matches("textarea, input")) return region.focus();
  // The conversation: its newest message (↑ and ↓ go on from there).
  const newest = region.matches(".messages") ? [...region.querySelectorAll<HTMLElement>(".msg")].pop() : undefined;
  if (newest) { newest.focus(); newest.scrollIntoView({ block: "nearest" }); return; }
  // The selected chat in a list, else the first thing to use, else the part itself.
  const target = region.querySelector<HTMLElement>(".selected[tabindex], .active") ?? focusables(region)[0];
  if (target) return target.focus();
  if (!region.hasAttribute("tabindex")) region.setAttribute("tabindex", "-1");
  region.focus();
}

document.addEventListener("keydown", (e) => {
  if (e.key !== "F6" || document.querySelector(".login-backdrop")) return;
  const parts = regions();
  if (!parts.length) return;
  e.preventDefault();
  const at = parts.findIndex((p) => p === document.activeElement || p.contains(document.activeElement));
  const next = at < 0 ? 0 : (at + (e.shiftKey ? parts.length - 1 : 1)) % parts.length;
  enter(parts[next]!);
});

export {};
