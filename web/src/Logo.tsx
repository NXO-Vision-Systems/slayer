// Slayer mark: a 9:16 frame with a play button, cut by the same -22deg slash as the buttons.
export function SlayerMark({ size = 32 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <rect x="8" y="2.5" width="16" height="27" rx="4" fill="none" stroke="currentColor" strokeWidth="2.4" />
      <path d="M13.5 11.5v9l7-4.5z" fill="currentColor" />
      <path d="M3 27.5L29 4.5" stroke="#000" strokeWidth="5" strokeLinecap="round" />
      <path d="M3 27.5L29 4.5" stroke="url(#slayer-cut)" strokeWidth="2.2" strokeLinecap="round" />
      <defs>
        <linearGradient id="slayer-cut" x1="3" y1="27.5" x2="29" y2="4.5" gradientUnits="userSpaceOnUse">
          <stop offset=".3" stopColor="#2962ff" />
          <stop offset="1" stopColor="#d500f9" />
        </linearGradient>
      </defs>
    </svg>
  );
}

export function SlayerLockup({ size = 32 }: { size?: number }) {
  return (
    <span className="trug-lockup" style={{ fontSize: size * 0.9, gap: size * 0.22 }}>
      <SlayerMark size={size} />
      Slayer
    </span>
  );
}
