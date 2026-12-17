import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * A tip at the foot of a settings page. It is drawn in the settings dialog's
 * tip slot, below the page's scrolling area and level with the link at the
 * bottom of the side menu, so it stays put while the page scrolls. Outside a
 * settings dialog it is drawn in place.
 */
export const SettingsTipSlot = createContext<HTMLElement | null>(null);

export function SettingsTip({ children }: { children: ReactNode }) {
  return (
    <SettingsFoot>
      <p className="settings-tip">
        <TipIcon />
        <span>{children}</span>
      </p>
    </SettingsFoot>
  );
}

/** Anything else kept at the foot of a settings page, in the same place. */
export function SettingsFoot({ children }: { children: ReactNode }) {
  const slot = useContext(SettingsTipSlot);
  return slot ? createPortal(children, slot) : <>{children}</>;
}

function TipIcon() {
  return (
    <svg className="settings-tip-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m4 17 6-6-6-6" />
      <path d="M12 19h8" />
    </svg>
  );
}
