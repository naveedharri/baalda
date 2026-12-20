// SPDX-License-Identifier: Apache-2.0
import type { ReactElement } from "react";

// Icons for the onboarding screens.
// Stroke icons inherit `currentColor` unless the design fixes a darker shade.

export function ScratchIcon() {
  return (
    <svg width="30" height="30" viewBox="0 0 32 32" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8.5 3.5h9.5l6 6v6.5M24 25.5v1a2 2 0 0 1-2 2h-13.5a2 2 0 0 1-2-2v-21a2 2 0 0 1 2-2" stroke="#2a4a8f" strokeWidth="1.7" />
      <path d="M18 3.5v4a2 2 0 0 0 2 2h4" stroke="#2a4a8f" strokeWidth="1.7" />
      <path d="M10.5 14h6.5M10.5 18.5h4" stroke="#2a4a8f" strokeWidth="1.7" opacity="0.45" />
      <path d="M25.1 15.6a2 2 0 0 1 2.8 2.8l-8.3 8.3-3.9 1.1 1.1-3.9z" fill="#2a4a8f" fillOpacity="0.18" stroke="#2a4a8f" strokeWidth="1.7" />
      <path d="M23.5 17.2l2.8 2.8" stroke="#2a4a8f" strokeWidth="1.7" />
    </svg>
  );
}

export function TemplateIcon() {
  return (
    <svg width="30" height="30" viewBox="0 0 32 32" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="4" y="4" width="10.5" height="10.5" rx="3" stroke="#7a5a00" strokeWidth="1.7" />
      <rect x="4" y="17.5" width="10.5" height="10.5" rx="3" stroke="#7a5a00" strokeWidth="1.7" />
      <rect x="17.5" y="17.5" width="10.5" height="10.5" rx="3" stroke="#7a5a00" strokeWidth="1.7" />
      <rect x="17.5" y="4" width="10.5" height="10.5" rx="3" fill="#7a5a00" fillOpacity="0.2" stroke="#7a5a00" strokeWidth="1.7" />
      <path d="M20.4 9.4l2 2 3.2-3.8" stroke="#7a5a00" strokeWidth="1.8" />
    </svg>
  );
}

/** The brain-circuit AI mark. */
export function BrainCircuitIcon({ size = 30 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M15 6.4C13.7 4.7 10.7 4.6 9.6 6.6 7.3 6.4 5.6 8.5 6.3 10.6 4.4 11.6 4 14.4 5.4 15.9 4.1 17.6 4.6 20.4 6.6 21.2 6.5 23.5 8.5 25.3 10.6 24.7 11.6 26.6 14.1 27 15 25.6Z" stroke="#1f6a3a" strokeWidth="1.6" />
      <path d="M15 11.2c-1.7.1-3-.9-3.3-2.4M6.3 10.6c1.5.5 2.6 1.7 2.8 3.2M15 17.6c-2.1-.1-3.7 1.1-4 2.9M5.4 15.9c1.1-.7 2.5-.9 3.7-.5" stroke="#1f6a3a" strokeWidth="1.6" />
      <path d="M17 6.4C18.3 4.7 21.3 4.6 22.4 6.6 24.7 6.4 26.4 8.5 25.7 10.6 27.6 11.6 28 14.4 26.6 15.9 27.9 17.6 27.4 20.4 25.4 21.2 25.5 23.5 23.5 25.3 21.4 24.7 20.4 26.6 17.9 27 17 25.6Z" fill="#1f6a3a" fillOpacity="0.16" stroke="#1f6a3a" strokeWidth="1.6" />
      <path d="M17 11.4h2.3l1.4-1.4M17 16h3.9M17 20.4h2.2l1.4 1.4" stroke="#1f6a3a" strokeWidth="1.6" />
      <circle cx="21.6" cy="9.1" r="1.35" stroke="#1f6a3a" strokeWidth="1.4" />
      <circle cx="22.2" cy="16" r="1.35" stroke="#1f6a3a" strokeWidth="1.4" />
      <circle cx="21.5" cy="22.7" r="1.35" stroke="#1f6a3a" strokeWidth="1.4" />
    </svg>
  );
}

export function ArrowRight({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 12h14M13 6l6 6-6 6" />
    </svg>
  );
}

export function ArrowLeft({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M19 12H5M11 6l-6 6 6 6" />
    </svg>
  );
}

export function CheckMark({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m5 12.5 4.5 4.5L19 7.5" />
    </svg>
  );
}

export function CopyIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="9" y="9" width="12" height="12" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

const T = { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };

/** One icon per template id, with the tile colours from the canvas. */
export const TEMPLATE_ICONS: Record<string, { bg: string; fg: string; icon: ReactElement }> = {
  software: { bg: "#e4ecfc", fg: "#2a4a8f", icon: <svg {...T}><path d="m16 18 6-6-6-6" /><path d="m8 6-6 6 6 6" /></svg> },
  agency: { bg: "#f6d8ea", fg: "#8a2f63", icon: <svg {...T}><rect x="3" y="7" width="18" height="13" rx="2" /><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /></svg> },
  consulting: { bg: "#fbe3cf", fg: "#8a4b14", icon: <svg {...T}><rect x="8" y="2" width="8" height="4" rx="1" /><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" /><path d="m9 14 2 2 4-4" /></svg> },
  wiki: { bg: "#d7f0dd", fg: "#1f6a3a", icon: <svg {...T}><rect x="4" y="2" width="16" height="20" rx="2" /><path d="M9 22v-4h6v4" /><path d="M8 6h.01M12 6h.01M16 6h.01M8 10h.01M12 10h.01M16 10h.01M8 14h.01M12 14h.01M16 14h.01" /></svg> },
  sales: { bg: "#fef6d6", fg: "#7a5a00", icon: <svg {...T}><path d="m22 7-8.5 8.5-5-5L2 17" /><path d="M16 7h6v6" /></svg> },
  marketing: { bg: "#ece8fb", fg: "#5b3fd6", icon: <svg {...T}><path d="m3 11 18-5v12L3 14v-3z" /><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6" /></svg> },
  personal: { bg: "#d5f1f0", fg: "#1c6563", icon: <svg {...T}><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z" /><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z" /></svg> },
  research: { bg: "#fde2e1", fg: "#9a2f2a", icon: <svg {...T}><path d="M22 10 12 5 2 10l10 5 10-5Z" /><path d="M6 12v5c3 3 9 3 12 0v-5" /></svg> },
};
