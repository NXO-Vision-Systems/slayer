import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Avatar } from './Accounts';
import { ago, api, AUTO_PICK_COUNTS, clock, compact, WHOLE_CLIP_MAX, type ClipRange, type Platform, type StreamClip, type Streamer, type StreamerInfo } from './api';
import { SlashButton } from './ui/components';
import { PlatformLogo } from './ui/PlatformLogo';

const RANGES: { id: ClipRange; label: string }[] = [
  { id: '24h', label: '24 hours' },
  { id: '7d', label: '7 days' },
  { id: '30d', label: '30 days' },
];
const PLATFORM: Record<Platform, { label: string; color: string }> = {
  twitch: { label: 'Twitch', color: '#9146ff' },
  kick: { label: 'Kick', color: '#53fc18' },
};

export function PlatformBadge({ platform, size }: { platform: Platform; size?: number }) {
  return <PlatformLogo platform={platform} size={size} />;
}

/** Twitch and Kick channels matching what's typed so far, biggest first (debounced). */
export function useSuggestions(query: string) {
  const [list, setList] = useState<Streamer[]>([]);
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setList([]);
      return;
    }
    let live = true;
    const t = setTimeout(() => api.suggestStreamers(q).then((r) => live && setList(r.results), () => {}), 220);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [query]);
  return list;
}

// Search and the open streamer survive leaving the page (going to setup and coming back).
let remembered: { query: string; results: Streamer[] | null; searched: string; streamer: Streamer | null; range: ClipRange } =
  { query: '', results: null, searched: '', streamer: null, range: '24h' };

/** The little ⓘ that opens a streamer's details card. */
export function InfoButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className="st-info-btn" onClick={onClick} title="Details" aria-label="Details">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
        <circle cx="12" cy="12" r="9" /><path d="M12 11v6M12 7.5v.01" />
      </svg>
    </button>
  );
}

const since = (at: number) => {
  const m = Math.max(1, Math.round((Date.now() - at) / 60000));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${m % 60 ? `${m % 60}m` : ''}`.trim();
};

/** Everything public about a streamer: banner, photo, bio, live now or their last stream. */
export function StreamerDetails({ s, action, onClose }: { s: Streamer; action?: { label: string; done?: boolean; run: () => void }; onClose: () => void }) {
  const [info, setInfo] = useState<StreamerInfo | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    api.streamerInfo(s.platform, s.handle).then((r) => live && setInfo(r.info), (e: Error) => live && setError(e.message));
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => {
      live = false;
      window.removeEventListener('keydown', onKey);
    };
  }, [s.platform, s.handle, onClose]);
  const i = info;
  // On <body>: rows move on hover, and a moving parent would trap a fixed overlay inside it.
  return createPortal(
    <div className="sd-back" onClick={onClose}>
      <div className="sd" role="dialog" aria-label={`${s.name} details`} onClick={(e) => e.stopPropagation()}>
        <div className="sd-banner">
          {i?.banner && <img src={i.banner} alt="" />}
          <button className="sd-close" onClick={onClose} aria-label="Close">×</button>
        </div>
        <div className="sd-body">
          <div className="sd-head">
            <span className="sd-photo"><Avatar name={s.name} color={PLATFORM[s.platform].color} src={i?.avatar ?? s.avatar} size="l" /></span>
            <PlatformLogo platform={s.platform} size={32} />
          </div>
          <h2 className="sd-name sd-rise" style={{ '--i': 0 } as CSSProperties}>
            {i?.name ?? s.name}
            {(i?.verified ?? s.verified) && <i className="st-tick" title={i?.badge ?? 'Verified'}>✓</i>}
            {i?.live && <i className="st-live">LIVE</i>}
          </h2>
          <p className="sd-meta sd-rise" style={{ '--i': 1 } as CSSProperties}>
            {s.platform === 'twitch' ? 'twitch.tv' : 'kick.com'}/{s.handle}
            {(i?.followers ?? s.followers) != null && ` · ${compact((i?.followers ?? s.followers)!)} followers`}
            {i?.badge && ` · ${i.badge}`}
            {i?.joined && ` · since ${new Date(i.joined).getFullYear()}`}
          </p>
          {!i && !error && <div className="sd-loading"><span className="mock-skeleton" /><span className="mock-skeleton" /></div>}
          {error && <p className="form-error">{error}</p>}
          {i?.bio && <p className="sd-bio sd-rise" style={{ '--i': 2 } as CSSProperties}>{i.bio}</p>}
          {i?.live && (
            <div className="sd-box sd-box--live sd-rise" style={{ '--i': 3 } as CSSProperties}>
              <span className="sd-box-label"><i className="sd-dot" /> Live now{i.live.since ? ` · ${since(i.live.since)}` : ''}</span>
              <b>{i.live.title || 'Untitled stream'}</b>
              <small>{compact(i.live.viewers)} watching{i.live.game ? ` · ${i.live.game}` : ''}</small>
            </div>
          )}
          {i && !i.live && i.last && (
            <div className="sd-box sd-rise" style={{ '--i': 3 } as CSSProperties}>
              <span className="sd-box-label">Last stream{i.last.at ? ` · ${ago(i.last.at)}` : ''}</span>
              {i.last.title && <b>{i.last.title}</b>}
              {i.last.game && <small>{i.last.game}</small>}
            </div>
          )}
          <div className="sd-go sd-rise" style={{ '--i': 4 } as CSSProperties}>
            <a className="drop-alt sd-open" href={i?.url ?? s.url} target="_blank" rel="noreferrer">Open on {PLATFORM[s.platform].label} ↗</a>
            {action && <SlashButton size="s" disabled={action.done} onClick={action.run}>{action.label}</SlashButton>}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function StreamerRow({ s, onOpen }: { s: Streamer; onOpen: () => void }) {
  // The same name on Kick is often not the same person: say so when a small one isn't verified.
  const doubtful = s.platform === 'kick' && !s.verified && (s.followers ?? 0) < 50000;
  const [details, setDetails] = useState(false);
  return (
    <div className="st-result">
      <button className="st-result-main" onClick={onOpen}>
        <Avatar name={s.name} color={PLATFORM[s.platform].color} src={s.avatar} size="m" />
        <span className="st-result-text">
          <b>{s.name}{s.verified && <i className="st-tick" title="Verified">✓</i>}{s.live && <i className="st-live">LIVE</i>}</b>
          <small>
            {s.platform === 'twitch' ? 'twitch.tv' : 'kick.com'}/{s.handle}
            {s.followers != null && ` · ${compact(s.followers)} followers`}
          </small>
          {doubtful && <small className="st-doubt">Not verified. Could be someone else using the name.</small>}
        </span>
      </button>
      <PlatformBadge platform={s.platform} />
      <InfoButton onClick={() => setDetails(true)} />
      {details && <StreamerDetails s={s} action={{ label: 'See their clips', run: onOpen }} onClose={() => setDetails(false)} />}
    </div>
  );
}

function ClipTile({ clip, onPick }: { clip: StreamClip; onPick: () => void }) {
  return (
    <button className="st-clip" onClick={onPick} title={clip.title}>
      <span className="st-thumb">
        {clip.thumb ? <img src={clip.thumb} alt="" loading="lazy" draggable={false} /> : <span className="mock-skeleton st-thumb-empty" />}
        <span className="st-pill st-pill--views">{compact(clip.views)} views</span>
        {clip.duration != null && <span className="st-pill st-pill--time">{clock(clip.duration)}</span>}
        <span className="st-go">Clip it →</span>
      </span>
      <span className="st-clip-title">{clip.title || 'Untitled clip'}</span>
      <span className="t-caption">
        {clip.createdAt ? ago(clip.createdAt) : ''}
        {clip.duration != null && clip.duration > WHOLE_CLIP_MAX ? ' · long, AI picks the moment' : ''}
      </span>
    </button>
  );
}

// Hands the top clips to Slayer: each gets the viral check, only the ones that clear the bar are made.
function AutoPick({ range, onStart }: { range: ClipRange; onStart: (count: number) => Promise<void> }) {
  const [count, setCount] = useState<number>(10);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function start() {
    setBusy(true);
    setError('');
    try {
      await onStart(count);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <div className="card st-auto">
      <div className="st-auto-text">
        <b>Auto-pick</b>
        <span className="t-caption">
          Slayer watches the top {count} clips from the last {RANGES.find((r) => r.id === range)!.label},
          makes only the ones that pass the 3 checks and score 50+ (chat + AI), and skips the rest. Clips you already made or it already skipped cost nothing.
        </span>
      </div>
      <div className="st-auto-go">
        <div className="st-auto-counts" role="radiogroup" aria-label="How many clips to check">
          {AUTO_PICK_COUNTS.map((n) => (
            <button key={n} role="radio" aria-checked={count === n} className="st-range" onClick={() => setCount(n)} disabled={busy}>{n}</button>
          ))}
        </div>
        <SlashButton size="s" onClick={start} disabled={busy}>{busy ? 'Starting…' : `Auto-pick top ${count}`}</SlashButton>
      </div>
      {error && <p className="form-error">{error}</p>}
    </div>
  );
}

function StreamerClips({ streamer, onBack, onPick, onAutoPick }: {
  streamer: Streamer; onBack: () => void; onPick: (url: string) => void; onAutoPick: (range: ClipRange, count: number) => Promise<void>;
}) {
  const [range, setRange] = useState<ClipRange>(remembered.range);
  const [clips, setClips] = useState<StreamClip[] | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const switched = useRef(false);

  useEffect(() => {
    remembered.range = range;
    let live = true;
    setClips(null);
    setError('');
    api.streamerClips(streamer, range).then(({ clips }) => {
      if (!live) return;
      // Off-stream days leave 24 hours empty: show the week instead of a blank page (once).
      if (!clips.length && range === '24h' && !switched.current) {
        switched.current = true;
        setNote('Nothing clipped in the last 24 hours, so here are the last 7 days.');
        setRange('7d');
        return;
      }
      setClips(clips);
    }, (e: Error) => live && setError(e.message));
    return () => { live = false; };
  }, [streamer, range]);

  return (
    <>
      <div className="st-head">
        <button className="drop-alt st-back" onClick={onBack}>← Search</button>
        <Avatar name={streamer.name} color={PLATFORM[streamer.platform].color} src={streamer.avatar} size="m" />
        <div className="st-head-text">
          <h1 className="t-title-l">{streamer.name}</h1>
          <a className="t-caption st-open" href={streamer.url} target="_blank" rel="noreferrer">Open on {PLATFORM[streamer.platform].label} ↗</a>
        </div>
        <PlatformBadge platform={streamer.platform} />
      </div>

      <div className="st-ranges" role="tablist">
        {RANGES.map((r) => (
          <button key={r.id} role="tab" aria-selected={range === r.id} className="st-range" onClick={() => { setNote(''); setRange(r.id); }}>
            {r.label}
          </button>
        ))}
        <span className="t-caption st-ranges-note">Most viewed first. Pick one and it goes straight to setup.</span>
      </div>
      {note && <p className="t-caption st-note">{note}</p>}

      {error && <p className="form-error">{error}</p>}
      {!clips && !error && (
        <div className="st-grid">{Array.from({ length: 8 }, (_, i) => <span key={i} className="mock-skeleton st-clip-skel" />)}</div>
      )}
      {clips && !clips.length && <p className="t-caption st-note">No clips in the last {RANGES.find((r) => r.id === range)!.label}. Try a longer range.</p>}
      {clips && !!clips.length && <AutoPick range={range} onStart={(count) => onAutoPick(range, count)} />}
      {clips && !!clips.length && (
        <div className="st-grid">
          {clips.map((c) => <ClipTile key={c.id} clip={c} onPick={() => onPick(c.url)} />)}
        </div>
      )}
    </>
  );
}

export function Streamers({ onPick, onAutoPick }: {
  onPick: (url: string) => void; onAutoPick: (s: Streamer, range: ClipRange, count: number) => Promise<void>;
}) {
  const [query, setQuery] = useState(remembered.query);
  const [results, setResults] = useState<Streamer[] | null>(remembered.results);
  const [searched, setSearched] = useState(remembered.searched);
  const [unreachable, setUnreachable] = useState<string[]>([]);
  const [streamer, setStreamer] = useState<Streamer | null>(remembered.streamer);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const suggestions = useSuggestions(query);
  // Typed something new since the last search: the suggestions take over from its results.
  const typing = query.trim() !== searched && suggestions.length > 0;

  useEffect(() => {
    remembered = { ...remembered, query, results, searched, streamer };
  }, [query, results, searched, streamer]);

  async function search(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const found = await api.lookupStreamer(query.trim());
      setResults(found.results);
      setSearched(found.name);
      setUnreachable(found.unreachable);
    } catch (err) {
      setError((err as Error).message);
      setResults(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="streamers">
      {streamer ? (
        <StreamerClips streamer={streamer} onBack={() => setStreamer(null)} onPick={onPick} onAutoPick={(range, count) => onAutoPick(streamer, range, count)} />
      ) : (
        <>
          <h1 className="t-title-l">Streamer clips</h1>
          <p className="t-caption lobby-lead">Clips their community already cut on Twitch and Kick, most viewed first. Raw stream footage, ready for the hype edit.</p>
          <form className="search-pill st-search" onSubmit={search}>
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Streamer's exact name, e.g. kaicenat" autoFocus disabled={busy} />
            <SlashButton size="s" type="submit" disabled={busy || !query.trim()}>{busy ? 'Looking…' : 'Search'}</SlashButton>
          </form>
          {error && <p className="form-error">{error}</p>}
          {!!unreachable.length && <p className="t-caption st-note">Couldn't reach {unreachable.join(' or ')} just now, so results from there are missing.</p>}
          {typing && (
            <div className="st-results">
              {suggestions.map((s) => <StreamerRow key={`${s.platform}:${s.handle}`} s={s} onOpen={() => setStreamer(s)} />)}
            </div>
          )}
          {!typing && results && !results.length && (
            <p className="t-caption st-note">No Twitch or Kick channel called "{searched}". Use the exact name from their channel link.</p>
          )}
          {!typing && results && !!results.length && (
            <div className="st-results">
              {results.map((s) => <StreamerRow key={s.platform} s={s} onOpen={() => setStreamer(s)} />)}
            </div>
          )}
        </>
      )}
    </main>
  );
}
