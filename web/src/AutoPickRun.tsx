import { useEffect, useState } from 'react';
import { clock, compact, elapsed, type BatchItem, type Job as JobT, type Stage } from './api';
import { StatusPill } from './StatusPill';
import { PlatformBadge } from './Streamers';
import { SlashButton } from './ui/components';

const RANGE_NAMES = { '24h': 'last 24 hours', '7d': 'last 7 days', '30d': 'last 30 days' } as const;
// Past the viral check, the pipeline is framing and captioning: the clip passed.
const MAKING: Stage[] = ['crop', 'captions'];

function ItemState({ item, stage }: { item: BatchItem; stage: Stage }) {
  switch (item.status) {
    case 'waiting': return <span className="t-caption">Waiting</span>;
    case 'running': return <span className="ap-live">{MAKING.includes(stage) ? 'Passed, making it…' : 'Checking…'}</span>;
    case 'made': return item.boss === 'needs_you'
      ? <StatusPill tone="warn">{`Made · needs you`}</StatusPill>
      : <StatusPill tone="good">{`${item.boss === 'approved' ? 'Approved' : 'Made'} · ${item.score}`}</StatusPill>;
    case 'killed': return <StatusPill tone="bad">{`Killed by boss · ${item.score}`}</StatusPill>;
    case 'skipped': return <StatusPill tone="bad">{`Skipped · ${item.score}`}</StatusPill>;
    case 'checked_before': return <StatusPill tone="bad">{`Skipped before · ${item.score}`}</StatusPill>;
    case 'made_before': return <StatusPill tone="good">Made before</StatusPill>;
    case 'unchecked': return <StatusPill tone="warn">Couldn’t check</StatusPill>;
    case 'failed': return <StatusPill tone="warn">Failed</StatusPill>;
  }
}

/** An auto-pick run: the streamer's top clips, each one checked, made or skipped. */
export function AutoPickRun({ job, onCancel, onClips, onStreamers }: { job: JobT; onCancel: () => void; onClips: () => void; onStreamers: () => void }) {
  const [now, setNow] = useState(Date.now());
  const running = job.status === 'running';
  const batch = job.batch!;
  const items = batch.items;

  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running]);

  const settled = items.filter((i) => i.status !== 'waiting' && i.status !== 'running').length;
  const made = items.filter((i) => i.status === 'made').length;
  const skipped = items.filter((i) => i.status === 'skipped' || i.status === 'killed').length;
  const unchecked = items.filter((i) => i.status === 'unchecked').length;
  const heading = running ? `Auto-picking ${batch.streamer}`
    : job.status === 'canceled' ? 'Canceled'
    : job.status === 'error' ? 'Something broke'
    : made ? `${made} clip${made === 1 ? '' : 's'} made` : 'Nothing worth making';

  return (
    <main className="job">
      <div className="job-col">
        <h1 className="t-title-l">{heading}</h1>
        <div className="job-source">
          {batch.platform && <PlatformBadge platform={batch.platform} />}
          <span className="t-caption job-source-name">
            Top {batch.count} clips{batch.streamers && batch.streamers.length > 1 ? ` from ${batch.streamers.join(' and ')}` : ''}, {RANGE_NAMES[batch.range]}
          </span>
        </div>

        {job.status === 'error' && <div className="card job-result"><div className="t-body job-error">{job.error}</div></div>}
        {!running && !!unchecked && (
          <p className="t-caption ap-warn">
            {unchecked} clip{unchecked === 1 ? '' : 's'} couldn’t be checked (no AI connected), so {unchecked === 1 ? 'it wasn’t' : 'they weren’t'} made. Run it again later.
          </p>
        )}

        {items.length > 0 && (
          <>
            <div className="fast-bar job-bar"><span style={{ width: `${(settled / items.length) * 100}%` }} /></div>
            <div className="job-foot t-caption">
              <span>{settled} of {items.length} done · {made} made · {skipped} skipped</span>
              <span>{elapsed((job.endedAt ?? now) - job.startedAt)}</span>
            </div>
          </>
        )}
        {running && !items.length && <p className="t-caption">Getting {batch.streamer}’s top clips…</p>}

        <div className="ap-list">
          {items.map((item) => (
            <div key={item.url} className="ap-row" data-status={item.status}>
              <a className="ap-thumb" href={item.url} target="_blank" rel="noreferrer" title="Open the original clip">
                {item.thumb ? <img src={item.thumb} alt="" loading="lazy" draggable={false} /> : <span className="mock-skeleton" />}
              </a>
              <div className="ap-text">
                <b>{item.title || 'Untitled clip'}</b>
                <small>{batch.streamers && batch.streamers.length > 1 && item.streamer ? `${item.streamer} · ` : ''}{compact(item.views)} views{item.duration != null ? ` · ${clock(item.duration)}` : ''}</small>
                {item.reason && <small className="ap-reason">{item.reason}</small>}
              </div>
              <div className="ap-state">
                <ItemState item={item} stage={job.stage} />
                {item.clip && <a className="ap-dl" href={item.clip} download={item.file}>Download</a>}
              </div>
            </div>
          ))}
        </div>

        <div className="job-actions">
          {running ? (
            <SlashButton size="m" tone="dark" onClick={onCancel}>Cancel</SlashButton>
          ) : (
            <>
              {made > 0 && <SlashButton size="l" onClick={onClips}>See my clips</SlashButton>}
              <SlashButton size="l" tone={made > 0 ? 'dark' : 'white'} onClick={onStreamers}>Back to streamers</SlashButton>
            </>
          )}
        </div>
      </div>
    </main>
  );
}
