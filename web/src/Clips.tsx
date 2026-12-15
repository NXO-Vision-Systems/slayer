import { useEffect, useMemo, useState } from 'react';
import { api, clock, type Clip, type ClipSource, type Job, type RunResult, type SourcePlatform } from './api';
import { Chip, SlashButton } from './ui/components';
import { StatusPill } from './StatusPill';
import { TWITCH_GLITCH } from './ui/PlatformLogo';
import './sources.css';

type Data = { clips: Clip[]; sources: Record<string, ClipSource>; lastRun: RunResult | null; outputDir: string };
// A library card: one stream (every Twitch/Kick clip cut from it) or one video/upload.
type Group = {
  id: string; source: ClipSource | null; clips: Clip[]; newest: number; best: number;
  stream?: { streamer: string; platform: SourcePlatform; start: number; cuts: number; title: string | null; avatar: string | null };
};

const OLDER = 'older'; // clips made before Slayer started saving where they came from
const SITE_NAMES: Record<SourcePlatform, string> = { youtube: 'YouTube', twitch: 'Twitch', kick: 'Kick', upload: 'Upload', web: 'Web' };

// The pipeline's note for clips taken whole says nothing about the clip, so it isn't shown.
const isFillerHook = (hook?: string) => !hook || /^Whole clip\b/i.test(hook);
// The default bar (clip_review.js): clips found inside long videos all cleared their own; a picked
// Twitch/Kick clip gets made either way, so a weak one says so.
const POST_IT = 50;
// Clips with no broadcast id (Twitch/Kick couldn't say): this close together counts as one stream.
const STREAM_GAP = 6 * 60 * 60 * 1000;
const streamDay = (at: number) => new Date(at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
// "KaiCenat" (from the clip's info) reads better than "kaicenat" (from the link).
const nicer = (a: string, b: string) => (/[A-Z]/.test(b) && !/[A-Z]/.test(a) ? b : a);

function ClipCard({ clip, from, onJob, onAsk }: { clip: Clip; from?: string | null; onJob: (job: Job) => void; onAsk: (clip: Clip) => void }) {
  const score = clip.virality_score;
  const [fixing, setFixing] = useState(false);
  const [fixError, setFixError] = useState('');
  const [post, setPost] = useState(clip.post);
  const [rating, setRating] = useState(clip.rating?.value ?? null);
  // Your 👍/👎: Chris scores new clips and Mike judges them by what you liked and hated.
  async function rate(value: 'up' | 'down') {
    const next = rating === value ? null : value;
    setRating(next);
    try {
      await api.rateClip(clip.file, next);
    } catch (e) {
      setRating(rating);
      setFixError((e as Error).message);
    }
  }
  const [posting, setPosting] = useState(false);
  // In Jay's line for TikTok (Settings → TikTok posting runs the line).
  async function queue() {
    setPosting(true);
    setFixError('');
    try {
      const s = await api.jay.queue(clip.file);
      const item = s.items.find((i) => i.file === clip.file);
      if (item) setPost({ id: item.id, status: item.status, postedAt: item.postedAt ?? null });
    } catch (e) {
      setFixError((e as Error).message);
    } finally {
      setPosting(false);
    }
  }
  // A clip stuck on you (or never checked) can be made again with the boss fixing, not killing it.
  const fixable = clip.boss?.status === 'needs_you' || clip.boss?.status === 'unchecked';
  async function fix() {
    setFixing(true);
    setFixError('');
    try {
      onJob((await api.fixClip(clip.file)).job);
    } catch (e) {
      setFixError((e as Error).message);
      setFixing(false);
    }
  }
  const hook = isFillerHook(clip.hook) ? clip.text_preview : clip.hook;
  return (
    <div className="card clip-card">
      <video className="clip-video" src={clip.url} controls preload="metadata" playsInline poster={clip.thumb} />
      <div className="clip-info">
        {hook && <div className="clip-hook">{hook}</div>}
        {from && <div className="clip-from t-caption">From the clip “{from}”</div>}
        <div className="clip-meta">
          {score != null && score > 0 && score < POST_IT && <StatusPill tone="bad">Weak, skip it</StatusPill>}
          {clip.boss?.status === 'approved' && <StatusPill tone="good">Boss approved</StatusPill>}
          {clip.boss?.status === 'needs_you' && (
            <button className="clip-ask" onClick={() => onAsk(clip)} title="Open the boss's message about this clip">
              <StatusPill tone="warn">Boss: needs you ›</StatusPill>
            </button>
          )}
          {clip.boss?.status === 'kept' && <StatusPill tone="warn">Kept by you</StatusPill>}
          {post?.status === 'posted' && <StatusPill tone="good">On TikTok</StatusPill>}
          {(post?.status === 'queued' || post?.status === 'posting') && <StatusPill tone="warn">{post.status === 'posting' ? 'Posting…' : 'In line for TikTok'}</StatusPill>}
          {clip.start_seconds != null && clip.end_seconds != null && clip.end_seconds > 0 && (
            <Chip>{clock(clip.start_seconds)} – {clock(clip.end_seconds)}</Chip>
          )}
        </div>
        {clip.boss?.note && fixable && <div className="clip-boss t-caption">{clip.boss.note}</div>}
        <div className="clip-actions">
          <div className="clip-rate" role="group" aria-label="Rate this clip (teaches Chris and Mike your taste)">
            <button aria-pressed={rating === 'up'} title="Good clip: more like this" onClick={() => rate('up')}>👍</button>
            <button aria-pressed={rating === 'down'} title="Bad clip: less like this" onClick={() => rate('down')}>👎</button>
          </div>
          <a className="slash slash--xs slash--dark clip-dl" href={clip.url} download={clip.file}>
            <span>Download</span>
          </a>
          {(!post || post.status === 'failed') && (
            <button className="slash slash--xs clip-fix" onClick={queue} disabled={posting} title="Jay posts it from his Chrome when the gap since the last post has passed">
              <span>{posting ? 'Adding…' : post?.status === 'failed' ? 'Post again' : 'Post to TikTok'}</span>
            </button>
          )}
          {fixable && (
            <button className="slash slash--xs clip-fix" onClick={fix} disabled={fixing} title="Make it again: the boss fixes the title, captions and cut, and can't kill it (except for safety)">
              <span>{fixing ? 'Starting…' : 'Fix it anyway'}</span>
            </button>
          )}
        </div>
        {fixError && <p className="form-error">{fixError}</p>}
        {score != null && score > 0 && (
          <span className="lobby-num clip-score" data-n={score} title="Viral score out of 100">
            {score}
          </span>
        )}
      </div>
    </div>
  );
}

export function PlatformBadge({ platform }: { platform: SourcePlatform }) {
  return (
    <span className={`src-badge src-badge--${platform}`} title={SITE_NAMES[platform]} aria-label={SITE_NAMES[platform]}>
      {platform === 'youtube' && (
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.6 15.6V8.4L15.8 12z" fill="currentColor" /></svg>
      )}
      {platform === 'twitch' && (
        <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d={TWITCH_GLITCH} /></svg>
      )}
      {platform === 'kick' && (
        <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M3 3h6v5h2V6h2V3h8v6h-2v2h-2v2h2v2h2v6h-8v-3h-2v-2H9v5H3Z" /></svg>
      )}
      {platform === 'upload' && (
        <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 16V4M7 9l5-5 5 5M4 20h16" />
        </svg>
      )}
      {platform === 'web' && (
        <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
          <path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1" />
        </svg>
      )}
    </span>
  );
}

function groupTitle(g: Group) {
  if (g.stream) return g.stream.title || `${g.stream.streamer}'s stream`;
  if (!g.source) return 'Older clips';
  return g.source.title || (g.source.platform === 'upload' ? 'Uploaded video' : `${SITE_NAMES[g.source.platform]} video`);
}

/** The source's own thumbnail; for a stream or upload without one, a frame from its best clip. */
function GroupThumb({ g }: { g: Group }) {
  const fallback = g.clips[0]?.thumb;
  const [src, setSrc] = useState(g.source?.thumb || fallback);
  const own = !!g.source?.thumb && src === g.source.thumb;
  return (
    <div className={`src-thumb${own ? '' : ' src-thumb--frame'}`}>
      {src && <img src={src} alt="" loading="lazy" onError={() => setSrc(src === fallback ? undefined : fallback)} />}
      {!own && src && <img className="src-thumb-fg" src={src} alt="" loading="lazy" />}
      {g.source && <PlatformBadge platform={g.source.platform} />}
    </div>
  );
}

/** The streamer's photo, then their name: who the stream belongs to. */
function Streamer({ s }: { s: NonNullable<Group['stream']> }) {
  const [broken, setBroken] = useState(false);
  return (
    <div className="src-streamer">
      {s.avatar && !broken ? <img src={s.avatar} alt="" onError={() => setBroken(true)} /> : <span className="src-streamer-blank">{s.streamer[0]}</span>}
      <span>{s.streamer}</span>
    </div>
  );
}

function SourceCard({ g, onOpen }: { g: Group; onOpen: () => void }) {
  return (
    <button className="card src-card" onClick={onOpen}>
      <GroupThumb g={g} />
      <div className="src-info">
        <div className="src-title">{groupTitle(g)}</div>
        {g.stream && <Streamer s={g.stream} />}
        <div className="src-meta t-caption">
          {g.stream ? <span>{streamDay(g.stream.start)}</span> : g.source?.channel && <span>{g.source.channel}</span>}
          <span>{g.clips.length} clip{g.clips.length === 1 ? '' : 's'}</span>
          {g.best > 0 && <span className="src-best" data-weak={g.best < POST_IT || undefined}>Best {g.best}</span>}
        </div>
      </div>
    </button>
  );
}

export function Clips({ onCreate, onJob, onAsk }: { onCreate: () => void; onJob: (job: Job) => void; onAsk: (clip: Clip) => void }) {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    api.clips().then(setData, (e: Error) => setError(e.message));
  }, []);

  const groups = useMemo(() => {
    const byId = new Map<string, Group>();
    const add = (id: string, source: ClipSource | null, c: Clip) => {
      const g = byId.get(id) ?? { id, source, clips: [], newest: 0, best: 0 };
      g.clips.push(c);
      g.newest = Math.max(g.newest, c.createdAt ?? 0);
      g.best = Math.max(g.best, c.virality_score ?? 0);
      byId.set(id, g);
      return g;
    };
    // Twitch/Kick clips go under their streamer first, then get split into streams by time.
    const byStreamer = new Map<string, { c: Clip; source: ClipSource; at: number }[]>();
    for (const c of data?.clips ?? []) {
      const source = (c.source && data?.sources[c.source]) || null;
      if (source?.streamer && (source.platform === 'twitch' || source.platform === 'kick')) {
        const key = `${source.platform}:${source.streamer.toLowerCase()}`;
        byStreamer.set(key, [...(byStreamer.get(key) ?? []), { c, source, at: source.clippedAt ?? c.createdAt ?? 0 }]);
      } else add(source?.id ?? OLDER, source, c);
    }
    for (const [key, list] of byStreamer) {
      list.sort((a, b) => a.at - b.at);
      let start = list[0].at;
      let prev = start;
      for (const { c, source, at } of list) {
        if (at - prev > STREAM_GAP) start = at;
        prev = at;
        // The real broadcast when Twitch/Kick told us; otherwise clips close in time.
        const g = add(source.streamId ? `stream:${source.streamId}` : `stream:${key}:${start}`, source, c);
        const cuts = new Set(g.clips.map((x) => x.source));
        g.stream = {
          streamer: nicer(g.stream?.streamer ?? source.streamer!, source.streamer!), platform: source.platform,
          start: Math.min(g.stream?.start ?? at, at), cuts: cuts.size,
          title: g.stream?.title || source.streamTitle || null, avatar: g.stream?.avatar || source.avatar || null,
        };
      }
    }
    for (const g of byId.values()) {
      g.clips.sort((a, b) => (b.virality_score ?? -1) - (a.virality_score ?? -1));
      // The card's picture: the source of the best clip in it.
      if (g.stream) g.source = (g.clips[0].source && data?.sources[g.clips[0].source]) || g.source;
    }
    // Newest video first; the catch-all group always goes last.
    return [...byId.values()].sort((a, b) => (a.id === OLDER ? 1 : b.id === OLDER ? -1 : b.newest - a.newest));
  }, [data]);

  const group = groups.find((g) => g.id === open) ?? null;
  // "Other moments found" belongs to whichever video the last run came from.
  const lastRunFiles = new Set(data?.lastRun?.clips.map((c) => c.file));
  const rejected = group?.clips.some((c) => lastRunFiles.has(c.file)) ? data?.lastRun?.rejected ?? [] : [];

  if (group) {
    const s = group.source;
    return (
      <main className={`clips${rejected.length ? '' : ' clips--wide'}`}>
        <section className="clips-main">
          <button className="drop-alt src-back" onClick={() => setOpen(null)}>← Library</button>
          <div className="src-head">
            <GroupThumb g={group} />
            <div className="src-head-text">
              <h1 className="t-title-l src-head-title">{groupTitle(group)}</h1>
              {group.stream && <Streamer s={group.stream} />}
              <div className="src-meta t-caption">
                {group.stream ? <span>{streamDay(group.stream.start)}</span> : s?.channel && <span>{s.channel}</span>}
                <span>{group.clips.length} clip{group.clips.length === 1 ? '' : 's'}</span>
                {group.stream && <span>from {group.stream.cuts} {SITE_NAMES[group.stream.platform]} clip{group.stream.cuts === 1 ? '' : 's'}</span>}
                {group.stream ? (
                  <a className="src-link" href={group.stream.platform === 'twitch' ? `https://www.twitch.tv/${group.stream.streamer}` : `https://kick.com/${group.stream.streamer}`} target="_blank" rel="noreferrer">
                    Open {group.stream.streamer} on {SITE_NAMES[group.stream.platform]} ↗
                  </a>
                ) : s?.url && (
                  <a className="src-link" href={s.url} target="_blank" rel="noreferrer">Open on {SITE_NAMES[s.platform]} ↗</a>
                )}
              </div>
            </div>
          </div>
          <div className="clip-grid">
            {group.clips.map((c) => <ClipCard key={c.file} clip={c} from={group.stream && c.source ? data?.sources[c.source]?.title : null} onJob={onJob} onAsk={onAsk} />)}
          </div>
        </section>

        {!!rejected.length && (
          <aside className="lobby-topics clips-side">
            <div className="clips-side-head">
              <div className="t-card-title">Other moments found</div>
              <div className="t-caption">Not made into clips this run. Ask for more clips to get the top ones.</div>
            </div>
            <div className="topic-list">
              {rejected.map((r, i) => (
                <div key={i} className="topic-row reject-row">
                  <span className="topic-names">
                    <span>{clock(r.start_seconds)} – {clock(r.end_seconds)}</span>
                    {r.reason && <small>{r.reason}</small>}
                  </span>
                  <span className="topic-count">{r.virality_score}/100</span>
                </div>
              ))}
            </div>
          </aside>
        )}
      </main>
    );
  }

  return (
    <main className="clips clips--wide">
      <section className="clips-main">
        <div className="clips-head">
          <div>
            <h1 className="t-title-l">Library</h1>
            <p className="t-caption lobby-lead">
              {data ? `${data.clips.length} clips from ${groups.length} stream${groups.length === 1 ? '' : 's'} and video${groups.length === 1 ? '' : 's'} · saved to ${data.outputDir}` : error || 'Loading…'}
            </p>
          </div>
          <SlashButton size="l" onClick={onCreate}>Make more clips</SlashButton>
        </div>

        {data && !data.clips.length && (
          <div className="card clips-empty">
            <div className="t-card-title">No clips yet</div>
            <div className="t-caption">Paste a link and your clips show up here.</div>
            <SlashButton size="s" tone="dark" onClick={onCreate}>Make your first clip</SlashButton>
          </div>
        )}

        <div className="src-grid">
          {groups.map((g) => <SourceCard key={g.id} g={g} onOpen={() => setOpen(g.id)} />)}
        </div>
      </section>
    </main>
  );
}
