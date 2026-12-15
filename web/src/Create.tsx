import { useRef, useState, type FormEvent } from 'react';
import { type Check, type Job } from './api';
import { ClipBackdrop } from './ClipBackdrop';
import { SlayerLockup } from './Logo';
import { SlashButton } from './ui/components';
import { Wizard, type Source } from './Wizard';
import './settings.css';

// link -> (leaving) -> setup, and back. The half-step lets the outgoing page
// animate out before the next one animates in.
type Phase = 'link' | 'to-setup' | 'setup' | 'to-link';
const LEAVE_MS = 260;

export function Create({ checks, startLink, hypeByDefault, onStarted, onSetup }: {
  checks: Check[] | null; startLink: string | null; hypeByDefault: boolean; onStarted: (job: Job) => void; onSetup: () => void;
}) {
  // startLink: a clip picked on the Streamers page opens straight on its setup.
  const [link, setLink] = useState(startLink ?? '');
  const [source, setSource] = useState<Source | null>(startLink ? { kind: 'link', url: startLink } : null);
  const [phase, setPhase] = useState<Phase>(startLink ? 'setup' : 'link');
  const [error, setError] = useState('');
  const picker = useRef<HTMLInputElement>(null);

  const blocker = checks?.find((c) => c.tone === 'bad');
  const ready = checks && !blocker;

  function toSetup(next: Source) {
    setSource(next);
    setError('');
    setPhase('to-setup');
    setTimeout(() => setPhase('setup'), LEAVE_MS);
  }

  function toLink() {
    setPhase('to-link');
    setTimeout(() => setPhase('link'), LEAVE_MS);
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    const url = link.trim();
    if (!/^https?:\/\/\S+$/.test(url)) return setError('Paste a full YouTube or Twitch link, starting with https://');
    toSetup({ kind: 'link', url });
  }

  const showLink = phase === 'link' || phase === 'to-setup';

  return (
    <main className="home">
      <div className="home-backdrop">
        <ClipBackdrop />
      </div>
      <div className={`home-veil${showLink ? '' : ' home-veil--deep'}`} />

      {showLink ? (
        <div className={`home-center${phase === 'to-setup' ? ' is-leaving' : ' is-entering'}`}>
          <div className="home-brand">
            <SlayerLockup size={56} />
          </div>
          <button className="home-kicker" data-tone={!checks ? 'warn' : ready ? 'good' : 'bad'} onClick={onSetup}>
            <i />
            {!checks ? 'Checking setup…' : ready ? 'Ready to clip' : `Setup needed: ${blocker!.name}`}
          </button>
          <h1 className="t-hero home-hero create-hero">Paste a link. Get viral clips.</h1>
          <p className="t-lead home-lead">Slayer finds the best moments, crops to whoever is talking, and burns in captions.</p>

          <form className="drop" onSubmit={submit}>
            <label className="drop-field">
              <LinkIcon />
              <input value={link} onChange={(e) => setLink(e.target.value)} placeholder="Paste a YouTube or Twitch link" autoFocus />
            </label>
            <SlashButton size="xl" type="submit">Get clips</SlashButton>
          </form>
          <button className="drop-alt" type="button" onClick={() => picker.current?.click()}>
            or upload a video file
          </button>
          <input
            ref={picker}
            type="file"
            accept="video/*"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) toSetup({ kind: 'file', file: f });
            }}
          />
          {error && <p className="form-error">{error}</p>}
        </div>
      ) : (
        <div className="home-center home-center--wizard">
          <Wizard source={source!} hypeByDefault={hypeByDefault} leaving={phase === 'to-link'} onBack={toLink} onStarted={onStarted} />
        </div>
      )}

      {showLink && (
        <div className="tape">
          <span className="tape-tag">How it works</span>
          <div className="steps-run">
            <span><b>1</b> Paste a link or upload</span>
            <span className="steps-arrow">→</span>
            <span><b>2</b> Pick the format and layout</span>
            <span className="steps-arrow">→</span>
            <span><b>3</b> AI keeps only moments scoring 65+</span>
          </div>
        </div>
      )}
    </main>
  );
}

function LinkIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1" />
      <path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1" />
    </svg>
  );
}
