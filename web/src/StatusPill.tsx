import type { ReactNode } from "react";
// A status badge: tinted pill, small icon, short label. Used instead of bare coloured dots.
type Tone = "good" | "warn" | "bad";
const ICON: Record<Tone, ReactNode> = {
  good: <path d="M3.5 8.5l3 3 6-7" />,
  warn: (
    <>
      <path d="M2.5 11.5a5.5 5.5 0 0 1 11 0" />
      <path d="M8 11.5l2.5-3" />
    </>
  ),
  bad: (
    <>
      <path d="M5.5 2.5h5l3 3v5l-3 3h-5l-3-3v-5z" />
      <path d="M5.5 8h5" />
    </>
  ),
};

export function StatusPill({ tone, children }: { tone: Tone; children: string }) {
  return (
    <span className="status-pill" data-tone={tone}>
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {ICON[tone]}
      </svg>
      {children}
    </span>
  );
}
