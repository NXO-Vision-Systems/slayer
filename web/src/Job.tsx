import { useEffect, useState } from 'react';
import { clock, elapsed, type Job as JobT, type Stage } from './api';
import { StatusPill } from './StatusPill';
import { Chip, SlashButton } from './ui/components';

const FRAME_NAMES = { '9:16_auto': 'Auto layout', '9:16': 'Follow the speaker', '9:16_wide': 'Full shot + blur', '9:16_blur': 'Blurred', '9:16_gaming': 'Gaming' } as const;

const STEPS: { id: Stage; title: string; sub: string }[] = [
  { id: 'video', title: 'Get the video', sub: 'Download the link or read your upload' },
  { id: 'transcript', title: 'Write the transcript', sub: 'Every word, with timestamps' },
  { id: 'moments', title: 'Find the best moments', sub: 'AI scores each one. Only 65+ gets made.' },
  { id: 'crop', title: 'Crop to 9:16', sub: '' },
  { id: 'captions', title: 'Burn in captions', sub: 'Word by word, TikTok style' },
];

// Rough share of total time per stage; rendering is most of it.
const STAGE_START: Record<Stage, number> = { video: 0, transcript: 10, moments: 30, crop: 45, captions: 45 };

function progress(job: JobT) {
  if (job.status === 'done') return 100;
  const i = STEPS.findIndex((s) => s.id === job.stage);
  if (i < 3) return STAGE_START[job.stage] + 4;
  const total = job.clipsExpected ?? job.options.clips;
  const partial = job.stage === 'captions' ? 0.8 : 0.15;
  return Math.min(98, 45 + 55 * ((job.clipsDone + partial) / Math.max(1, total)));
}

export function Job({ job, onCancel, onRestart, onSetup, onForce }: { job: JobT; onCancel: () => void; onRestart: () => void; onSetup: () => void; onForce: () => void }) {
  const [now, setNow] = useState(Date.now());
  const [details, setDetails] = useState(false);
  const running = job.status === 'running';

  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running]);

  const current = STEPS.findIndex((s) => s.id === job.stage);
  const total = job.clipsExpected ?? job.options.clips;
  const clipNo = Math.min(job.clipsDone + 1, total);
  const lastLine = job.log[job.log.length - 1] || 'Starting…';
  const weakClip = job.status === 'no_clip' && job.result?.whole_clip && !job.result?.killed;
  const killed = job.status === 'no_clip' && job.result?.killed;

  return (
    <main className="job">
      <div className="job-col">
        <h1 className="t-title-l">{running ? 'Making your clips' : killed ? 'Killed by the boss' : weakClip ? 'Skipped, it won’t pop' : job.status === 'no_clip' ? 'No clip was good enough' : job.status === 'canceled' ? 'Canceled' : job.status === 'error' ? 'Something broke' : 'Done'}</h1>
        <div className="job-source">
          <span className="t-caption job-source-name">{job.source}</span>
          <Chip>{FRAME_NAMES[job.options.ratio]}</Chip>
          <Chip>{job.options.quality}p</Chip>
          <Chip>{job.options.clips === 1 ? 'Best 1' : `Up to ${job.options.clips}`}</Chip>
          {job.options.topic && <Chip>Focus: {job.options.topic}</Chip>}
          {job.options.title && <Chip>TikTok title</Chip>}
          {job.options.editorCut && <Chip>Editor cut</Chip>}
          {job.options.speakerColors && <Chip>Speaker colors</Chip>}
          {job.options.soundTags && <Chip>Sound tags</Chip>}
          {job.options.hype && <Chip>Hype edit</Chip>}
          {job.options.force && <Chip>Made anyway</Chip>}
        </div>

        {weakClip && (
          <div className="card job-result">
            <div className="t-card-title">This clip scored {job.result?.best_rejected_score ?? 0}/100</div>
            <p className="t-caption">Slayer skips clips under 65, so you never post filler. Nothing was rendered. The check can be wrong by about 10 points, so if you know it's heat, make it anyway.</p>
            {job.result?.best_rejected_reason && <div className="callout t-body">{job.result.best_rejected_reason}</div>}
          </div>
        )}

        {killed && (
          <div className="card job-result">
            <div className="t-card-title">The boss watched the finished clip and killed it</div>
            <p className="t-caption">It's not in your clips. The file is in the .rejected folder if you want to see it. His reason:</p>
            {job.result?.best_rejected_reason && <div className="callout t-body">{job.result.best_rejected_reason}</div>}
          </div>
        )}

        {job.status === 'no_clip' && !weakClip && !killed && (
          <div className="card job-result">
            <div className="t-card-title">The best moment scored {job.result?.best_rejected_score ?? 0}/100</div>
            <p className="t-caption">Slayer only makes clips that score 65 or more, so you never post filler. Try a video with stronger moments, or set a focus topic.</p>
            {job.result?.best_rejected_reason && <div className="callout t-body">{job.result.best_rejected_reason}</div>}
            {!!job.result?.rejected.length && (
              <div className="job-rejects">
                {job.result.rejected.slice(0, 5).map((r, i) => (
                  <div key={i} className="topic-row">
                    <span>{clock(r.start_seconds)} – {clock(r.end_seconds)}</span>
                    <span className="topic-count">{r.virality_score}/100</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {job.status === 'error' && (
          <div className="card job-result">
            <StatusPill tone="bad">Failed</StatusPill>
            <div className="t-body job-error">{job.error}</div>
            <p className="t-caption">Most failures are a missing tool or key. The setup check shows what to fix.</p>
          </div>
        )}

        {(running || job.status === 'canceled') && (
          <>
            <div className="card job-steps">
              {STEPS.map((s, i) => {
                const state = i < current ? 'done' : i === current && running ? 'active' : 'waiting';
                const multi = i >= 3 && total > 1 && i <= current;
                return (
                  <div key={s.id} className="job-step" data-state={state}>
                    <span className="job-dot">{state === 'done' ? <CheckIcon /> : i + 1}</span>
                    <span>
                      <div className="job-title">{s.title}</div>
                      <div className="t-caption">{s.id === 'crop' ? `${FRAME_NAMES[job.options.ratio]} framing` : s.sub}</div>
                    </span>
                    <span className="job-state">
                      {multi ? `Clip ${clipNo} of ${total}` : state === 'done' ? <StatusPill tone="good">Done</StatusPill> : state === 'active' ? 'Working…' : ''}
                    </span>
                  </div>
                );
              })}
            </div>
            <div className="fast-bar job-bar"><span style={{ width: `${progress(job)}%` }} /></div>
            <div className="job-foot t-caption">
              <span>{elapsed((job.endedAt ?? now) - job.startedAt)} so far</span>
              <span>Usually 3–10 minutes per clip</span>
            </div>
          </>
        )}

        <div className="job-now">
          <button className="drop-alt job-details" onClick={() => setDetails(!details)}>{details ? 'Hide details' : 'Show details'}</button>
          {!details && running && <div className="t-caption job-last">{lastLine}</div>}
          {details && <pre className="job-log">{job.log.slice(-40).join('\n') || 'No output yet.'}</pre>}
        </div>

        <div className="job-actions">
          {running ? (
            <SlashButton size="m" tone="dark" onClick={onCancel}>Cancel</SlashButton>
          ) : (
            <>
              <SlashButton size="l" onClick={onRestart}>Try another video</SlashButton>
              {weakClip && /^https?:\/\//.test(job.source) && <SlashButton size="l" tone="dark" onClick={onForce}>Make it anyway</SlashButton>}
              {job.status === 'error' && <SlashButton size="l" tone="dark" onClick={onSetup}>Open setup check</SlashButton>}
            </>
          )}
        </div>
      </div>
    </main>
  );
}

function CheckIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.5 8.5l3 3 6-7" />
    </svg>
  );
}
