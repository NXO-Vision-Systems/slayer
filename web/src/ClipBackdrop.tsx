// Home backdrop: a slow wall of vertical clips, blurred behind the hero like Trug's market chart.
// Your Slayer clips plus the showcase Shorts fill it; placeholder tiles cover any slots left over.
// Layout is fixed (no randomness) so it never jumps between renders.
import { useEffect, useState } from 'react';
import { api, type Clip } from './api';
import { SHOWCASE, shortThumb } from './showcase';

type WallClip = { thumb: string; hook?: string; score?: number; credit?: string };

const CAPTIONS: [string, string][] = [
  ['nobody tells you', 'this'],
  ['I went', 'broke'],
  ['that changed', 'everything'],
  ['stop doing', 'this'],
  ['he really', 'said that'],
  ['the secret is', 'volume'],
  ['watch', 'till the end'],
  ['I was', 'wrong'],
  ['this is', 'insane'],
];
const TINTS = ['41,98,255', '213,0,249', '8,153,129', '255,152,0', '91,156,246'];
const COLUMNS = 7;
const PER_COLUMN = 5;
const SLOTS = COLUMNS * PER_COLUMN;
const MAX_REPEATS = 4; // past this, a clip repeating looks cheap; placeholders fill the rest

function PlaceholderTile({ n }: { n: number }) {
  const [lead, hot] = CAPTIONS[n % CAPTIONS.length];
  const tint = TINTS[(n * 3) % TINTS.length];
  return (
    <div className="cb-tile" style={{ backgroundImage: `radial-gradient(circle at ${20 + ((n * 37) % 60)}% 18%, rgba(${tint},.28), transparent 62%)` }}>
      <span className="cb-score">{68 + ((n * 7) % 30)}</span>
      <span className="cb-head" />
      <span className="cb-body" />
      <span className="cb-cap">
        {lead} <em>{hot}</em>
      </span>
    </div>
  );
}

function ClipTile({ clip }: { clip: WallClip }) {
  return (
    <div className="cb-tile cb-tile--real" style={{ backgroundImage: `url("${clip.thumb}")` }}>
      {clip.score != null && clip.score > 0 && <span className="cb-score">{clip.score}</span>}
      {clip.credit && <span className="cb-credit">{clip.credit}</span>}
      {clip.hook && <span className="cb-hook">{clip.hook}</span>}
    </div>
  );
}

const SHOWCASE_TILES: WallClip[] = SHOWCASE.map((s) => ({ thumb: shortThumb(s.id), hook: s.title, credit: s.channel }));

/** Which clip (if any) goes in each slot: your best clips first, then the showcase, spread evenly. */
function assignSlots(clips: Clip[]): (WallClip | null)[] {
  const own: WallClip[] = clips
    .filter((c) => c.thumb)
    .sort((a, b) => (b.virality_score ?? -1) - (a.virality_score ?? -1))
    .map((c) => ({ thumb: c.thumb!, hook: c.hook, score: c.virality_score }));
  const pool = [...own, ...SHOWCASE_TILES].slice(0, SLOTS);
  const slots: (WallClip | null)[] = Array(SLOTS).fill(null);
  const count = Math.min(SLOTS, pool.length * MAX_REPEATS);
  for (let k = 0; k < count; k++) slots[Math.floor((k * SLOTS) / count)] = pool[k % pool.length];
  return slots;
}

export function ClipBackdrop() {
  const [slots, setSlots] = useState(() => assignSlots([]));

  useEffect(() => {
    // Decorative only: if the clip list fails, the showcase still fills the wall.
    api.clips().then((d) => setSlots(assignSlots(d.clips)), () => {});
  }, []);

  return (
    <div className="cb" aria-hidden="true">
      {Array.from({ length: COLUMNS }, (_, c) => {
        const tiles = Array.from({ length: PER_COLUMN }, (_, i) => c * PER_COLUMN + i);
        return (
          // Each column holds its tiles twice so the loop (translateY -50%) is seamless.
          <div key={c} className="cb-col" style={{ animationDuration: `${70 + c * 9}s` }}>
            {[...tiles, ...tiles].map((n, i) => {
              const clip = slots[n];
              return clip ? <ClipTile key={i} clip={clip} /> : <PlaceholderTile key={i} n={n} />;
            })}
          </div>
        );
      })}
    </div>
  );
}
