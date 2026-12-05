import { useEffect, useState } from "react";

// Maths in messages: Matrix's data-mx-maths (Element sends it; the Zulip adapter writes its $$…$$
// and ```math that way), set with KaTeX. KaTeX and its stylesheet load only once a message
// needs them.

type Katex = { renderToString: (tex: string, options: { displayMode: boolean; throwOnError: boolean }) => string };

let katex: Katex | null = null;
let loading: Promise<void> | null = null;
const waiting = new Set<() => void>();

/** Whether KaTeX is ready; starts loading it when `needed`, and re-renders once it's there. */
export function useMathReady(needed: boolean): boolean {
  const [, bump] = useState(0);
  useEffect(() => {
    if (!needed || katex) return;
    const ready = () => bump((n) => n + 1);
    waiting.add(ready);
    loading ??= Promise.all([import("katex"), import("katex/dist/katex.min.css")]).then(([m]) => {
      katex = (m as unknown as { default?: Katex }).default ?? (m as unknown as Katex);
      for (const f of waiting) f();
      waiting.clear();
    });
    return () => { waiting.delete(ready); };
  }, [needed]);
  return !!katex;
}

/** Sets each data-mx-maths element's formula (a <div> as a block, a <span> in the line). */
export function renderMath(root: Element) {
  if (!katex) return;
  for (const el of root.querySelectorAll("[data-mx-maths]")) {
    const tex = el.getAttribute("data-mx-maths") ?? "";
    el.innerHTML = katex.renderToString(tex, { displayMode: el.tagName === "DIV", throwOnError: false });
    el.classList.add("math");
  }
}
