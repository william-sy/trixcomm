// Before the app loads: a call's own window says "Starting the call…" in the app's language
// (Settings), else the system's; React replaces it when it renders. Its own file, not inline in
// index.html: the content security policy allows no inline scripts.
if (location.hash.startsWith("#talk-call=")) {
  let lang = "system";
  try { lang = JSON.parse(localStorage.getItem("ms_trix.settings") || "{}").language || "system"; } catch { /* the system's */ }
  if (lang === "system") lang = navigator.language;
  const root = document.getElementById("root");
  if (root) root.innerHTML = `<div class="boot-call"><i></i><span>${/^nl/.test(lang) ? "Gesprek starten…" : "Starting the call…"}</span></div>`;
}
export {};
