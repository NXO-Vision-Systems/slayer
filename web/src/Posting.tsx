import { useCallback, useEffect, useState } from 'react';
import { api, ago, type JayState, type PostItem } from './api';
import { StatusPill } from './StatusPill';
import { Bear } from './Bears';
import './ai.css';
import './posting.css';

// TikTok posting: Jay (nxo_clip/modules/poster.js) puts clips up from his own Chrome, signed in to
// this account once, spaced out like a person would. His sign-in, his pace, and his line.

const GAPS = [60, 90, 120, 180];
const PER_DAY = [2, 3, 4, 6, 8];
const clock = (at: number) => new Date(at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const STATUS: Record<PostItem['status'], { tone: 'good' | 'warn' | 'bad'; text: string }> = {
  queued: { tone: 'warn', text: 'In line' },
  posting: { tone: 'warn', text: 'Posting' },
  posted: { tone: 'good', text: 'Posted' },
  failed: { tone: 'bad', text: 'Failed' },
};

function Toggle({ on, onChange, label }: { on: boolean; onChange: (on: boolean) => void; label: string }) {
  return <button className="sx-toggle" role="switch" aria-checked={on} aria-label={label} onClick={() => onChange(!on)}><i /></button>;
}

function Seg<T extends number>({ value, options, label, unit, onChange }: { value: T; options: T[]; label: string; unit: (n: T) => string; onChange: (n: T) => void }) {
  return (
    <div className="sx-seg" role="radiogroup" aria-label={label}>
      {options.map((n) => <button key={n} role="radio" aria-checked={n === value} onClick={() => onChange(n)}>{unit(n)}</button>)}
    </div>
  );
}

function PostRow({ item, step, run }: { item: PostItem; step: string | null; run: (fn: () => Promise<JayState>) => Promise<boolean> }) {
  const [caption, setCaption] = useState(item.caption);
  useEffect(() => setCaption(item.caption), [item.caption]);
  const status = STATUS[item.status];
  const waiting = item.status === 'queued';
  return (
    <div className="post-row">
      <img className="post-thumb" src={`/api/clips/${encodeURIComponent(item.file)}/thumb.jpg`} alt="" loading="lazy" />
      <div className="ai-main">
        {waiting ? (
          <textarea className="post-caption" value={caption} rows={2} maxLength={2000} aria-label="Caption"
            onChange={(e) => setCaption(e.target.value)}
            onBlur={() => caption.trim() && caption !== item.caption && run(() => api.jay.edit(item.id, caption))} />
        ) : <div className="post-caption post-caption--static">{item.caption}</div>}
        <div className="ai-meta">
          {item.status === 'posting' && step ? <span>{step}…</span>
            : item.postedAt ? <span>Posted {ago(item.postedAt)}</span>
              : <span>Added {ago(item.addedAt)}{item.by === 'auto' ? ' by auto-post' : ''}</span>}
        </div>
        {item.error && <div className="ai-note ai-note--bad">{item.error}</div>}
      </div>
      <StatusPill tone={status.tone}>{status.text}</StatusPill>
      <div className="ai-tools">
        {item.status === 'failed' && <button className="sx-btn ai-btn" onClick={() => run(() => api.jay.retry(item.id))}>Try again</button>}
        {item.status !== 'posting' && (
          <button className="ai-icon ai-icon--danger" title={item.status === 'posted' ? 'Remove from this list (stays on TikTok)' : 'Take it out of line'} aria-label="Remove"
            onClick={() => run(() => api.jay.remove(item.id))}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
          </button>
        )}
      </div>
    </div>
  );
}

export function Posting() {
  const [s, setS] = useState<JayState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = useCallback(() => api.jay.get().then(setS, (e: Error) => setError(e.message)), []);
  useEffect(() => {
    load();
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, [load]);

  const run = async (step: () => Promise<JayState>) => {
    setBusy(true);
    setError('');
    try {
      setS(await step());
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (!s) return <div className="sx-empty">{error || 'Loading…'}</div>;
  const handle = s.handle ? `@${s.handle}` : 'this account';
  const signIn = !s.who ? { tone: 'warn' as const, text: 'Not checked' }
    : !s.who.signedIn ? { tone: 'bad' as const, text: 'Signed out' }
      : { tone: 'good' as const, text: s.who.handle ? `@${s.who.handle}` : 'Signed in' };
  const line = s.items.filter((i) => i.status === 'queued' || i.status === 'posting');
  const done = s.items.filter((i) => i.status === 'posted' || i.status === 'failed');
  const full = s.postedToday >= s.settings.perDay;
  const next = full ? 'tomorrow' : s.nextAt && s.nextAt > Date.now() ? `after ${clock(s.nextAt)}` : 'now';

  return (
    <div className="ai">
      <section className="sx-section">
        <h2>TikTok posting</h2>
        <div className="sx-desc">
          Jay posts your clips to {handle} from his own Chrome, the same way you would by hand. No TikTok approval, no AI, $0. He spaces posts out so it looks like a person, and stops to ping you if TikTok wants a check.
        </div>
        {error && <div className="sx-error">{error}</div>}
      </section>

      {s.blocked && (
        <div className="post-stuck" role="alert">
          <b>Jay is stuck</b>
          <span>{s.blocked.reason}</span>
          <div className="ai-signin-go">
            <button className="sx-btn" disabled={busy} onClick={() => run(api.jay.show)}>Open Jay's Chrome</button>
            <button className="sx-btn sx-primary" disabled={busy} onClick={() => run(api.jay.check)}>Done, try again</button>
          </div>
        </div>
      )}

      <section className="ai-group">
        <header className="ai-group-head">
          <Bear bear="pix" size="m" />
          <div>
            <h3>Jay's Chrome <span className="ai-tag">Chrome Beta</span></h3>
            <p>Sign in to {handle} there once and he remembers it. He only ever posts to {handle}. Google Chrome Beta has to be installed (separate from your own Chrome).</p>
          </div>
          <StatusPill tone={signIn.tone}>{signIn.text}</StatusPill>
        </header>
        <div className="ai-row ai-row--setting">
          <div className="ai-main">
            <div className="ai-name ai-name--static">Sign in</div>
            <div className="ai-note">
              {s.who?.signedIn ? `Checked ${ago(s.who.at)}.` : 'Open his Chrome, sign in to TikTok yourself, then hit "I\'m signed in".'}
            </div>
          </div>
          <div className="ai-signin-go">
            <button className="sx-btn" disabled={busy || !!s.busy} onClick={() => run(api.jay.show)}>Open Jay's Chrome</button>
            <button className="sx-btn" disabled={busy || !!s.busy} onClick={() => run(api.jay.check)}>{s.who?.signedIn ? 'Check again' : "I'm signed in"}</button>
          </div>
        </div>
        <div className="ai-row ai-row--setting">
          <div className="ai-main">
            <div className="ai-name ai-name--static">Auto-post approved clips</div>
            <div className="ai-note">When the boss approves a clip, it goes in line by itself. Off: only clips you send with Post to TikTok.</div>
          </div>
          <Toggle on={s.settings.auto} label="Auto-post approved clips" onChange={(auto) => run(() => api.jay.settings({ auto }))} />
        </div>
        <div className="ai-row ai-row--setting">
          <div className="ai-main">
            <div className="ai-name ai-name--static">Time between posts</div>
            <div className="ai-note">Plus up to 20 random minutes, so it isn't clockwork.</div>
          </div>
          <Seg value={s.settings.gap} options={GAPS} label="Time between posts" unit={(n) => (n % 60 ? `${n / 60}h`.replace('.5h', '½h') : `${n / 60}h`)} onChange={(gap) => run(() => api.jay.settings({ gap }))} />
        </div>
        <div className="ai-row ai-row--setting">
          <div className="ai-main">
            <div className="ai-name ai-name--static">Posts a day</div>
            <div className="ai-note">Blasting a new account gets it buried. Start low.</div>
          </div>
          <Seg value={s.settings.perDay} options={PER_DAY} label="Posts a day" unit={(n) => String(n)} onChange={(perDay) => run(() => api.jay.settings({ perDay }))} />
        </div>
      </section>

      <section className="ai-group">
        <header className="ai-group-head ai-group-head--plain">
          <div>
            <h3>In line <span className="ai-tag">{line.length}</span></h3>
            <p>{s.postedToday} of {s.settings.perDay} posted today · next one {line.length ? next : 'when you add a clip'}. Captions can be changed until it posts.</p>
          </div>
          <button className="sx-btn" disabled={busy || !!s.busy || !line.some((i) => i.status === 'queued')} onClick={() => run(api.jay.postNow)}>
            {s.busy ? 'Posting…' : 'Post next now'}
          </button>
        </header>
        {line.map((i) => <PostRow key={i.id} item={i} step={s.busy?.id === i.id ? s.busy.step : null} run={run} />)}
        {!line.length && <div className="ai-empty">Nothing in line. Hit Post to TikTok on a clip in your library{s.settings.auto ? ', or wait for the boss to approve one' : ''}.</div>}
      </section>

      {!!done.length && (
        <section className="ai-group">
          <header className="ai-group-head ai-group-head--plain">
            <div>
              <h3>Done</h3>
              <p>What he posted, and what didn't make it.</p>
            </div>
          </header>
          {done.map((i) => <PostRow key={i.id} item={i} step={null} run={run} />)}
        </section>
      )}
    </div>
  );
}
