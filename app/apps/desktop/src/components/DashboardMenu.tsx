// SPDX-License-Identifier: Apache-2.0
import { useEffect, useRef } from "react";

/** The dashboard header's ··· menu. */
export function DashboardMenu({ items }: { items: Array<{ label: string; run: () => void }> }) {
  const menu = useRef<HTMLDetailsElement>(null);
  const close = () => { if (menu.current) menu.current.open = false; };
  // Not closed by the menu losing focus: on a Mac a pressed button takes no
  // focus, so that closed the menu before the click arrived and nothing ran.
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (menu.current?.open && !menu.current.contains(event.target as Node)) close();
    };
    document.addEventListener("pointerdown", outside);
    // A click inside the page itself (its own frame) only takes the window's focus.
    window.addEventListener("blur", close);
    return () => { document.removeEventListener("pointerdown", outside); window.removeEventListener("blur", close); };
  }, []);
  return (
    <details ref={menu} className="dashboard-header-menu"
      onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); close(); menu.current?.querySelector<HTMLElement>("summary")?.focus(); } }}
      onBlur={(event) => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) close(); }}>
      <summary className="icon-btn" aria-label="Dashboard options" title="Dashboard options" onMouseDown={(event) => event.stopPropagation()}>···</summary>
      <div className="dashboard-header-menu-items">
        {items.map((item) => <button key={item.label} type="button" onClick={() => { close(); item.run(); }}>{item.label}</button>)}
      </div>
    </details>
  );
}
