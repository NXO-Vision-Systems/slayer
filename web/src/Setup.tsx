import { useEffect, useState, type ReactNode } from 'react';
import type { Check } from './api';
import { StatusPill } from './StatusPill';
import { Posting } from './Posting';
import './settings.css';

const LABEL = { good: 'Ready', warn: 'Works, limited', bad: 'Missing' } as const;

type Section = 'post' | 'check';
const NAV: { id: Section; label: string; icon: ReactNode }[] = [
  { id: 'post', label: 'TikTok posting', icon: <><path d="M12 15V3M7 8l5-5 5 5" /><path d="M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6" /></> },
  { id: 'check', label: 'Setup check', icon: <><path d="M4 12.5l5 5L20 6.5" /></> },
];

// Settings: Jay's TikTok posting, and whether this Mac has what clipping needs.
export function Setup({ checks, outputDir, onRecheck, onClose, start = 'post' }: { checks: Check[] | null; outputDir: string; onRecheck: () => void; onClose: () => void; start?: Section }) {
  const [section, setSection] = useState<Section>(start);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="sx-layer" onClick={onClose}>
      <div className="sx-card" onClick={(e) => e.stopPropagation()}>
        <nav className="sx-side" aria-label="Settings">
          <div className="sx-group">Settings</div>
          {NAV.map((n) => (
            <button key={n.id} className="sx-nav" aria-current={section === n.id} onClick={() => setSection(n.id)}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{n.icon}</svg>
              {n.label}
            </button>
          ))}
        </nav>
        <div className="sx-main">
          <button className="sx-close" aria-label="Close" onClick={onClose}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>

          {section === 'post' && <Posting />}

          {section === 'check' && <>
          <section className="sx-section">
            <h2>Setup check</h2>
            <div className="sx-desc">Everything the clipper needs on this computer. Red means clips will fail until you fix it.</div>
            {!checks && <div className="sx-empty">Checking…</div>}
            {checks?.map((c) => (
              <div key={c.id} className="sx-row">
                <div>
                  <div className="sx-title">{c.name}</div>
                  <div className="sx-desc">{c.detail}</div>
                  {c.fix && <code className="sx-kbd setup-fix">{c.fix}</code>}
                </div>
                <div className="sx-control">
                  <StatusPill tone={c.tone}>{LABEL[c.tone]}</StatusPill>
                </div>
              </div>
            ))}
          </section>

          <section className="sx-section">
            <h2>Where clips go</h2>
            <div className="sx-row">
              <div>
                <div className="sx-title">{outputDir || '…'}</div>
                <div className="sx-desc">Every finished clip is saved here as an .mp4.</div>
              </div>
              <div className="sx-control">
                <button className="sx-btn" onClick={onRecheck}>Check again</button>
              </div>
            </div>
          </section>
          </>}
        </div>
      </div>
    </div>
  );
}
