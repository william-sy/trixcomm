import type { ReactNode } from "react";

// The building blocks of every settings page, so they all look alike: groups with a heading, and
// in them rows with the setting's name (and a hint under it) on the left and its control on the
// right. Controls that need the width (colour swatches, pictures, tests) go under the name.

/** A heading and a card of rows. */
export function Group({ title, children, className = "" }: { title?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`set-group ${className}`}>
      {title && <h2>{title}</h2>}
      <div className="set-card">{children}</div>
    </section>
  );
}

/** One setting: name and hint on the left, its control on the right (or under it when `wide`). */
export function Row({ label, hint, children, wide }: { label?: ReactNode; hint?: ReactNode; children?: ReactNode; wide?: boolean }) {
  return (
    <div className={`set-row ${wide ? "wide" : ""}`}>
      {(label || hint) && (
        <div className="set-label">
          {label && <span>{label}</span>}
          {hint && <p className="hint">{hint}</p>}
        </div>
      )}
      {children !== undefined && <div className="set-control">{children}</div>}
    </div>
  );
}

/** A setting that's on or off: its name on the left, a switch on the right. */
export function Toggle({ label, hint, checked, disabled, onChange }: { label: ReactNode; hint?: ReactNode; checked: boolean; disabled?: boolean; onChange: (on: boolean) => void }) {
  return (
    <label className="set-row toggle">
      <div className="set-label">
        <span>{label}</span>
        {hint && <p className="hint">{hint}</p>}
      </div>
      <input type="checkbox" role="switch" className="switch" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}
