import type { CSSProperties } from 'react';
import './chats.css';

// The crew's faces: plush bears rendered in 3D for the Automation app (~/automation/src/assets/crew).
// Stills only (no video), so a long list costs nothing. Which bear a teammate wears is theirs to pick.
const faces = import.meta.glob('./assets/crew/*-face.webp', { eager: true, query: '?url', import: 'default' }) as Record<string, string>;
export type BearId = 'boss' | 'pix' | 'cap' | 'dex' | 'flo';
export const BEARS: Record<BearId, { face: string; color: string; label: string }> = {
  boss: { face: faces['./assets/crew/boss-face.webp'], color: '#6a86de', label: 'Blue, with a headset' },
  pix: { face: faces['./assets/crew/pix-face.webp'], color: '#52bfa8', label: 'Mint, with an antenna' },
  cap: { face: faces['./assets/crew/cap-face.webp'], color: '#efc35b', label: 'Honey, with a cap' },
  dex: { face: faces['./assets/crew/dex-face.webp'], color: '#e3786f', label: 'Coral, with a beret' },
  flo: { face: faces['./assets/crew/flo-face.webp'], color: '#f29a4a', label: 'Peach' },
};
export const BEAR_IDS = Object.keys(BEARS) as BearId[];

/** A teammate's bear face on a circle in its fur colour; three dots on it while they work. */
export function Bear({ bear, size, busy }: { bear: BearId; size: 's' | 'm' | 'l'; busy?: boolean }) {
  const b = BEARS[bear] ?? BEARS.boss;
  return (
    <span className="chats-bear-wrap">
      <span className={`chats-bear chats-bear--${size}`} style={{ '--c': b.color } as CSSProperties}>
        <img src={b.face} alt="" draggable={false} />
      </span>
      {busy && <span className="chats-busy" aria-label="Working"><i /><i /><i /></span>}
    </span>
  );
}
