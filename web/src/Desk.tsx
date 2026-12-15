import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api, compact, type CrewMember, type Desk as DeskT, type DeskStep } from './api';
import { StatusPill } from './StatusPill';
import './settings.css';
import './ai.css';
import './posting.css';
import './desk.css';

// A crew member's desk, the big box beside his chat (the Automation app's layout): what he's doing,
// as pictures, refreshed while he works. Each role shows its own work (server.js deskOf):
//   Tony the steps of the cut, Ryan his title cards, Mike the clip he's watching, Chris the clips he
//   checks, Jay his Chrome.

const POLL_MS = 1500;

function useDesk(id: string) {
  const [desk, setDesk] = useState<DeskT | null>(null);
  useEffect(() => {
    let on = true;
    setDesk(null);
    const load = () => api.desk(id).then((d) => on && setDesk(d), () => {});
    load();
    const t = setInterval(load, POLL_MS);
    return () => { on = false; clearInterval(t); };
  }, [id]);
  return desk;
}

/** The big box: one picture (or a video), what it is, and LIVE while he's on it. */
function Stage({ live, label, progress, children }: { live: boolean; label: string | null; progress?: number | null; children: ReactNode }) {
  return (
    <div className="desk-stage">
      {children}
      {(live || label) && (
        <div className="desk-tag">
          {live && <span className="desk-live"><i />Live</span>}
          {label && <span>{label}</span>}
        </div>
      )}
      {live && (
        <span className="chats-line desk-line" data-unknown={progress == null || undefined}>
          <i style={progress != null ? { width: `${Math.max(4, progress * 100)}%` } : undefined} />
        </span>
      )}
    </div>
  );
}

function Empty({ title, text }: { title: string; text: string }) {
  return (
    <div className="desk-empty">
      <b>{title}</b>
      <span>{text}</span>
    </div>
  );
}

/** His steps so far, oldest first: click one to look at it big, the last one goes back to live. */
function Strip({ steps, shown, onShow }: { steps: DeskStep[]; shown: number | null; onShow: (i: number | null) => void }) {
  if (steps.length < 2) return null;
  return (
    <div className="desk-strip" role="list">
      {steps.map((s, i) => {
        const latest = i === steps.length - 1;
        return (
          <button key={s.url} role="listitem" className="desk-step" aria-current={(shown === null ? latest : shown === i) || undefined}
            onClick={() => onShow(latest ? null : i)} title={s.label}>
            <img src={s.url} alt="" loading="lazy" />
            <span>{s.label}</span>
          </button>
        );
      })}
    </div>
  );
}

// ─── TONY: the cut, step by step ───
function EditorDesk({ d }: { d: DeskT }) {
  const [shown, setShown] = useState<number | null>(null);
  useEffect(() => setShown(null), [d.at && d.steps[0]?.url]);
  const pick = shown != null ? d.steps[shown] : null;
  const big = pick ? { url: pick.url, label: pick.label } : d.live ?? (d.steps.at(-1) ? { url: d.steps.at(-1)!.url, label: d.steps.at(-1)!.label } : null);
  if (!big) return <Empty title="Nothing on his desk yet" text="When a clip comes in, you'll watch him cut it, frame it 9:16 and burn the captions in, step by step." />;
  return (
    <>
      <Stage live={!!d.working && !pick} label={pick ? pick.label : d.working ? d.live?.label ?? d.working.text : big.label} progress={d.working?.progress}>
        <img className="desk-img" src={big.url} alt="" />
      </Stage>
      <Strip steps={d.steps} shown={shown} onShow={setShown} />
    </>
  );
}

// ─── RYAN: the title cards ───
function WriterDesk({ d, name }: { d: DeskT; name: string }) {
  const card = d.steps.at(-1);
  if (!card && !d.title) return <Empty title="No title yet" text="He writes the title box on top of every clip. Each one shows up here as he makes it, and every rewrite under it." />;
  return (
    <>
      <Stage live={!!d.working} label={d.working?.text ?? d.label} progress={d.working?.progress}>
        <div className="desk-card">
          {card ? <img src={card.url} alt={d.title ?? ''} /> : <b>{d.title}</b>}
        </div>
      </Stage>
      {!!d.history?.length && (
        <ol className="desk-list">
          {d.history.map((h, i) => (
            <li key={i} data-now={i === d.history!.length - 1 || undefined}>
              <small>{h.by ? `${h.by} rewrote it` : `${name} wrote it`}</small>
              <span>“{h.title}”</span>
            </li>
          ))}
        </ol>
      )}
    </>
  );
}

// ─── MIKE: the clip he's watching, and what he said ───
const OUTCOME: Record<string, { tone: 'good' | 'warn' | 'bad'; text: string }> = {
  approved: { tone: 'good', text: 'Approved' }, kept: { tone: 'warn', text: 'Kept by you' }, needs_you: { tone: 'warn', text: 'Needs your call' },
  killed: { tone: 'bad', text: 'Killed' }, unchecked: { tone: 'warn', text: "Couldn't watch it" },
};
const VERDICT = { approve: 'Looks good', redo: 'Sent it back', kill: 'Kill' } as const;

function BossDesk({ d, crew }: { d: DeskT; crew: CrewMember[] }) {
  if (!d.video) return <Empty title="Nothing to watch yet" text="He watches every finished clip right here before it counts, and writes down what's wrong with it." />;
  const name = (role: string) => crew.find((m) => m.role === role)?.name ?? role;
  const outcome = d.outcome ? OUTCOME[d.outcome] : null;
  return (
    <div className="desk-split">
      <Stage live={!!d.working} label={d.working?.text ?? null} progress={d.working?.progress}>
        <video key={d.video} className="desk-video" src={d.video} autoPlay muted loop playsInline controls />
      </Stage>
      <div className="desk-notes">
        {d.clipTitle && <div className="desk-notes-title">“{d.clipTitle}”</div>}
        {outcome && !d.working && <StatusPill tone={outcome.tone}>{outcome.text}</StatusPill>}
        {d.notes?.map((n, i) => (
          <div key={i} className="desk-note" data-verdict={n.verdict}>
            <small>Look {i + 1} · {VERDICT[n.verdict] ?? n.verdict}</small>
            <p>{n.note}</p>
            {n.issues.map((x, j) => <span key={j} className="desk-issue"><b>@{name(x.who)}</b> {x.text}</span>)}
          </div>
        ))}
        {!d.notes?.length && d.verdict && <p className="desk-verdict">{d.verdict}</p>}
        {d.working && !d.notes?.length && <p className="desk-verdict">Watching it now…</p>}
      </div>
    </div>
  );
}

// ─── CHRIS: what he grabbed and the scores ───
const BATCH: Record<string, string> = {
  waiting: 'Waiting', running: 'Checking', made: 'Made', skipped: 'Skipped', killed: 'Killed', unchecked: "Couldn't check",
  failed: 'Failed', made_before: 'Made before', checked_before: 'Checked before',
};
function ScoutDesk({ d }: { d: DeskT }) {
  const frame = d.steps.at(-1);
  if (d.batch?.length) {
    return (
      <div className="desk-batch">
        {d.batch.map((b, i) => (
          <div key={i} className="desk-batch-item" data-status={b.status}>
            <div className="desk-batch-thumb">
              {b.thumb ? <img src={b.thumb} alt="" loading="lazy" /> : null}
              {b.score != null && <span className="desk-score" data-low={b.score < 50 || undefined}>{b.score}</span>}
            </div>
            <span className="desk-batch-title">{b.title}</span>
            <small>{compact(b.views)} views · {BATCH[b.status] ?? b.status}</small>
          </div>
        ))}
      </div>
    );
  }
  if (!frame) return <Empty title="Nothing checked yet" text="He grabs the clip, watches it, and scores it out of 100 before anyone spends time on it. It all shows up here." />;
  return (
    <>
      <Stage live={!!d.working} label={d.working?.text ?? d.label} progress={d.working?.progress}>
        <img className="desk-img" src={frame.url} alt="" />
        {d.score != null && <span className="desk-score desk-score--big" data-low={d.score < 50 || undefined}>{d.score}</span>}
      </Stage>
      {(d.title || d.verdict) && (
        <div className="desk-caption">
          {d.title && <b>{d.title}</b>}
          {d.verdict && <span>{d.verdict}</span>}
        </div>
      )}
    </>
  );
}

// ─── JAY: his Chrome, live ───
/** A picture that refreshes every `every` ms, swapped in only once the next one has loaded (no flicker). */
function LiveImage({ src, every }: { src: (t: number) => string; every: number }) {
  const [url, setUrl] = useState(() => src(Date.now()));
  const next = useRef<HTMLImageElement | null>(null);
  useEffect(() => {
    const t = setInterval(() => {
      const img = new Image();
      img.onload = () => setUrl(img.src);
      img.src = src(Date.now());
      next.current = img;
    }, every);
    return () => clearInterval(t);
  }, [src, every]);
  return <img className="desk-img desk-img--screen" src={url} alt="" />;
}

function PosterDesk({ d }: { d: DeskT }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try { await fn(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <>
      {d.blocked && (
        <div className="post-stuck desk-stuck" role="alert">
          <b>He's stuck</b>
          <span>{d.blocked.reason}</span>
          <div className="ai-signin-go">
            <button className="sx-btn" disabled={busy} onClick={() => run(api.jay.show)}>Open his Chrome</button>
            <button className="sx-btn sx-primary" disabled={busy} onClick={() => run(api.jay.check)}>Done, try again</button>
          </div>
        </div>
      )}
      {d.screen ? (
        <Stage live={!!d.working} label={d.working?.text ?? 'His Chrome'} progress={null}>
          <LiveImage src={api.jayScreen} every={1000} />
        </Stage>
      ) : (
        <div className="desk-stage desk-stage--off">
          <Empty title="His Chrome is closed" text="It opens by itself when he posts. Open it now to watch him, or to check he's still signed in to TikTok." />
          <button className="sx-btn" disabled={busy} onClick={() => run(api.jay.wake)}>{busy ? 'Opening…' : 'Show his screen'}</button>
        </div>
      )}
      {error && <p className="form-error">{error}</p>}
      <div className="desk-caption">
        {d.next?.length ? (
          <>
            <b>Up next</b>
            <div className="desk-next">
              {d.next.map((n, i) => (
                <div key={i} className="desk-next-item">
                  <img src={n.thumb} alt="" loading="lazy" />
                  <span>{n.caption}</span>
                </div>
              ))}
            </div>
          </>
        ) : <span>Nothing in line. Hit Post to TikTok on a clip, or turn on auto-post in Settings → TikTok posting.</span>}
      </div>
    </>
  );
}

export function Desk({ member, crew }: { member: CrewMember; crew: CrewMember[] }) {
  const d = useDesk(member.id);
  if (!d) return <div className="desk-body"><div className="desk-stage desk-stage--off" /></div>;
  return (
    <div className="desk-body">
      {d.role === 'editor' && <EditorDesk d={d} />}
      {d.role === 'writer' && <WriterDesk d={d} name={member.name} />}
      {d.role === 'boss' && <BossDesk d={d} crew={crew} />}
      {d.role === 'scout' && <ScoutDesk d={d} />}
      {d.role === 'poster' && <PosterDesk d={d} />}
    </div>
  );
}
