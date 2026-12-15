import { useCallback, useEffect, useState } from 'react';
import { api, type Clip, type Job } from './api';
import './needs.css';

// The clips the boss left to you ("needs you"), floating on top of the chat like an iMessage
// notification until you decide each one:
//   Post            into Jay's line for TikTok (counts as kept)
//   Fix it anyway   the crew makes it again, the boss fixing instead of killing
//   Trash           out of the library, and a 👎 the scout and the boss learn from
const POLL_MS = 10000;

export function NeedsBar({ onJob }: { onJob?: (job: Job) => void }) {
  const [clips, setClips] = useState<Clip[]>([]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(() => api.clips().then((d) => setClips(d.clips.filter((c) => c.boss?.status === 'needs_you')), () => {}), []);
  useEffect(() => {
    load();
    const t = setInterval(load, POLL_MS);
    return () => clearInterval(t);
  }, [load]);
  useEffect(() => { if (!clips.length) setOpen(false); }, [clips.length]);

  async function decide(c: Clip, action: 'post' | 'trash' | 'fix') {
    setBusy(`${c.file}:${action}`);
    setError('');
    try {
      if (action === 'fix') onJob?.((await api.fixClip(c.file)).job);
      else await api.decideClip(c.file, action);
      setClips((list) => list.filter((x) => x.file !== c.file));
      load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  if (!clips.length) return null;
  return (
    <div className="needs" data-open={open || undefined}>
      <button className="needs-bar" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="needs-icon" aria-hidden="true">⚠️</span>
        <span className="needs-head">
          <b>{clips.length} clip{clips.length > 1 ? 's' : ''} need{clips.length > 1 ? '' : 's'} your call</b>
          <span className="needs-sub">Post, fix or trash</span>
        </span>
        <i aria-hidden="true">{open ? '⌃' : '⌄'}</i>
      </button>
      {open && (
        <div className="needs-list">
          {clips.map((c) => (
            <div key={c.file} className="needs-item">
              <video className="needs-video" src={c.url} poster={c.thumb} controls preload="metadata" playsInline />
              <div className="needs-text">
                <b>{c.title ? `“${c.title}”` : 'Untitled clip'}</b>
                {c.boss?.note && <p>{c.boss.note}</p>}
                <div className="needs-go">
                  <button className="needs-btn needs-btn--post" disabled={!!busy} onClick={() => decide(c, 'post')}>{busy === `${c.file}:post` ? 'Adding…' : 'Post'}</button>
                  <button className="needs-btn" disabled={!!busy} onClick={() => decide(c, 'fix')} title="The crew makes it again; the boss fixes it instead of killing it">{busy === `${c.file}:fix` ? 'Starting…' : 'Fix it anyway'}</button>
                  <button className="needs-btn needs-btn--trash" disabled={!!busy} onClick={() => decide(c, 'trash')} title="Out of the library, and Chris learns you didn't want it">{busy === `${c.file}:trash` ? 'Trashing…' : 'Trash'}</button>
                </div>
              </div>
            </div>
          ))}
          {error && <p className="form-error">{error}</p>}
        </div>
      )}
    </div>
  );
}
