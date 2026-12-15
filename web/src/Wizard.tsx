import { useEffect, useState, type ReactNode } from 'react';
import { api, clock, WHOLE_CLIP_MAX, type Job, type Preview, type Ratio } from './api';
import { SlashButton } from './ui/components';

export type Source = { kind: 'link'; url: string } | { kind: 'file'; file: File };

// Every clip is 9:16 (TikTok, Reels, Shorts), so setup only asks how it fills the screen.
type Step = 'layout' | 'clips';
const STEPS: { id: Step; label: string }[] = [
  { id: 'layout', label: 'Layout' },
  { id: 'clips', label: 'Clips' },
];

const LAYOUTS: { id: Ratio; title: string; note: string }[] = [
  { id: '9:16_auto', title: 'Auto', note: 'Calm talk: follows the speaker. Busy or shaky: full shot + blur. Picks once per clip, never switches halfway.' },
  { id: '9:16', title: 'Follow the speaker', note: 'Fills the whole screen. The camera tracks whoever is talking.' },
  { id: '9:16_wide', title: 'Full shot + blur', note: 'The wide shot over blur, zoomed in as far as the clip allows. One zoom for the whole clip, drifting gently to keep everyone in.' },
  { id: '9:16_gaming', title: 'Gaming facecam', note: 'Facecam on top, gameplay below. Switches per shot.' },
];

const COUNTS: { n: 1 | 5 | 10; title: string; note: string }[] = [
  { n: 1, title: 'The best one', note: 'Fastest. One clip from the strongest moment.' },
  { n: 5, title: 'Up to 5', note: 'A batch to post across the week.' },
  { n: 10, title: 'Up to 10', note: 'Max volume. Slow: about 2 minutes per clip.' },
];

/** One still frame of the source as an image URL: the thumbnail for links, a grabbed frame for files. */
function useStill(source: Source, preview: Preview | null) {
  const [fileStill, setFileStill] = useState<string | null>(null);
  useEffect(() => {
    if (source.kind !== 'file') return;
    const url = URL.createObjectURL(source.file);
    const v = document.createElement('video');
    v.muted = true;
    v.preload = 'auto';
    v.src = url;
    v.onloadedmetadata = () => { v.currentTime = Math.min(1, (v.duration || 2) / 2); };
    v.onseeked = () => {
      const c = document.createElement('canvas');
      c.width = 640;
      c.height = Math.round((640 * v.videoHeight) / (v.videoWidth || 1)) || 360;
      c.getContext('2d')?.drawImage(v, 0, 0, c.width, c.height);
      setFileStill(c.toDataURL('image/jpeg', 0.8));
      URL.revokeObjectURL(url);
    };
    return () => URL.revokeObjectURL(url);
  }, [source]);
  return source.kind === 'file' ? fileStill : preview?.thumb ?? null;
}

function Still({ src, className = '' }: { src: string | null; className?: string }) {
  return src ? <img className={`mock-img ${className}`} src={src} alt="" draggable={false} /> : <span className={`mock-img mock-skeleton ${className}`} />;
}

// Same caption look the clips get (template_engine.js "tiktok"): one word, centre, pops in.
function Caption() {
  return <span className="mock-cap">NEVER</span>;
}

function LayoutMock({ layout, still }: { layout: Ratio; still: string | null }) {
  return (
    <div className="mock-stage mock-stage--tall">
      <div className="mock-frame mock-frame--9x16">
        {layout === '9:16' && <Still src={still} className="mock-pan" />}
        {layout === '9:16_auto' && (
          // The two looks it chooses between, taking turns.
          <>
            <span className="mock-auto mock-auto--follow"><Still src={still} className="mock-pan" /></span>
            <span className="mock-auto mock-auto--wide">
              <Still src={still} className="mock-blur-bg" />
              <span className="mock-band"><Still src={still} /></span>
            </span>
          </>
        )}
        {layout === '9:16_wide' && (
          <>
            <Still src={still} className="mock-blur-bg" />
            <span className="mock-band"><Still src={still} /></span>
          </>
        )}
        {layout === '9:16_gaming' && (
          <>
            <span className="mock-cam"><Still src={still} /></span>
            <span className="mock-game"><Still src={still} /></span>
          </>
        )}
        <Caption />
      </div>
    </div>
  );
}

// The hype edit (nxo_clip/modules/hype_edit.js) in miniature: a popping word and the
// green / red screen flashes the big moments get.
function HypeMock({ still }: { still: string | null }) {
  return (
    <span className="hype-mock" aria-hidden="true">
      <Still src={still} />
      <span className="hype-mock-flash" />
      <span className="mock-cap hype-mock-cap">YEAH!</span>
    </span>
  );
}

// One on/off setting on the Clips step. `art` is an optional little preview on the left.
function Toggle({ on, onChange, title, note, art }: { on: boolean; onChange: (on: boolean) => void; title: string; note: string; art?: ReactNode }) {
  return (
    <button type="button" className={`wz-hype${art ? '' : ' wz-toggle'}`} role="switch" aria-checked={on} onClick={() => onChange(!on)}>
      {art}
      <span className="wz-hype-text">
        <span className="wz-card-title">{title}</span>
        <span className="t-caption">{note}</span>
      </span>
      <span className="sx-toggle"><i /></span>
    </button>
  );
}

export function Wizard({ source, hypeByDefault, leaving, onBack, onStarted }: { source: Source; hypeByDefault: boolean; leaving: boolean; onBack: () => void; onStarted: (job: Job) => void }) {
  const [step, setStep] = useState(0);
  const [dir, setDir] = useState<'fwd' | 'back'>('fwd');
  const [layout, setLayout] = useState<Ratio>('9:16_auto');
  const [clips, setClips] = useState<1 | 5 | 10>(1);
  const [topic, setTopic] = useState('');
  const [hype, setHype] = useState(hypeByDefault);
  const [cutCaptions, setCutCaptions] = useState(true);
  const [editorCut, setEditorCut] = useState(true);
  const [speakerColors, setSpeakerColors] = useState(true);
  const [soundTags, setSoundTags] = useState(true);
  const [titleBox, setTitleBox] = useState(true);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewError, setPreviewError] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const still = useStill(source, preview);

  useEffect(() => {
    if (source.kind !== 'link') return;
    let live = true;
    api.preview(source.url).then((p) => live && setPreview(p), (e: Error) => live && setPreviewError(e.message));
    return () => { live = false; };
  }, [source]);

  const go = (to: number) => {
    setDir(to > step ? 'fwd' : 'back');
    setError('');
    setStep(to);
  };

  async function start() {
    setBusy(true);
    setError('');
    const opts = { ratio: layout, quality: 1080 as const, clips: whole ? 1 as const : clips, topic: whole ? '' : topic.trim(), hype, cutCaptions, editorCut, speakerColors, soundTags, title: titleBox };
    try {
      const { job } = source.kind === 'file' ? await api.startFile(source.file, opts) : await api.startLink(source.url, opts);
      onStarted(job);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  const title = source.kind === 'file' ? source.file.name : preview?.title || (previewError ? source.url : 'Reading your link…');
  const meta = source.kind === 'file'
    ? `${(source.file.size / 1e6).toFixed(0)} MB upload`
    : previewError || [preview?.duration ? clock(preview.duration) : null, preview?.channel, preview?.site].filter(Boolean).join(' · ');
  const current = STEPS[step].id;
  const layoutName = LAYOUTS.find((l) => l.id === layout)!.title;
  // A short link (a Twitch/Kick clip) is used whole: no count to pick, no moment to hunt.
  const whole = !!preview?.duration && preview.duration <= WHOLE_CLIP_MAX;

  return (
    <section className={`wz${leaving ? ' wz--leaving' : ''}`}>
      <div className="wz-source">
        <span className="wz-thumb"><Still src={still} /></span>
        <span className="wz-source-text">
          <b>{title}</b>
          <small className={previewError ? 'wz-warn' : ''}>{meta || ' '}</small>
        </span>
        <button className="drop-alt wz-change" onClick={onBack}>Change</button>
      </div>

      <ol className="wz-steps">
        {STEPS.map((s, i) => (
          <li key={s.id} data-state={i < step ? 'done' : i === step ? 'active' : 'todo'}>
            <button disabled={i > step} onClick={() => go(i)}>
              <span className="wz-dot">{i < step ? '✓' : i + 1}</span>
              {s.label}
            </button>
          </li>
        ))}
      </ol>

      <div key={current} className="wz-body" data-dir={dir}>
        {current === 'layout' && (
          <>
            <h1 className="t-title-l wz-title">How should it fill the screen?</h1>
            <p className="t-caption wz-lead">Every clip is 9:16 for TikTok, Reels and Shorts. This is your video in each look.</p>
            <div className="wz-cards wz-cards--layouts">
              {LAYOUTS.map((l) => (
                <button key={l.id} className="wz-card" aria-pressed={layout === l.id} onClick={() => setLayout(l.id)}>
                  <LayoutMock layout={l.id} still={still} />
                  <span className="wz-card-title">{l.title}</span>
                  <span className="t-caption">{l.note}</span>
                </button>
              ))}
            </div>
          </>
        )}

        {current === 'clips' && (
          <>
            {whole ? (
              <>
                <h1 className="t-title-l wz-title">Already a clip</h1>
                <p className="t-caption wz-lead">
                  It's {clock(preview!.duration!)} long, so there's no moment hunting.{' '}
                  {editorCut ? 'The editor cut trims it down to what matters.' : 'Slayer uses all of it.'}{' '}
                  It gets a viral check first and is skipped if it's weak.
                </p>
              </>
            ) : (
              <>
                <h1 className="t-title-l wz-title">How many clips?</h1>
                <p className="t-caption wz-lead">Only moments that score 65+ get made, so you might get fewer.</p>
                <div className="wz-cards wz-cards--counts">
                  {COUNTS.map((c) => (
                    <button key={c.n} className="wz-card wz-count" aria-pressed={clips === c.n} onClick={() => setClips(c.n)}>
                      <span className="wz-count-n">{c.n}</span>
                      <span className="wz-card-title">{c.title}</span>
                      <span className="t-caption">{c.note}</span>
                    </button>
                  ))}
                </div>
                <label className="search-pill wz-topic">
                  <input value={topic} onChange={(e) => setTopic(e.target.value)} placeholder="Focus on a topic (optional), e.g. when he talks about money" />
                </label>
              </>
            )}
            <Toggle on={titleBox} onChange={setTitleBox} title="TikTok title"
              art={<span className="title-mock" aria-hidden="true">kai cenat wingmans for ray 😭</span>}
              note="AI watches the clip and writes a hook around the best moment, lowercase, in a white box near the top. Emoji only for a big reaction. Shares the viral check's AI request." />
            <Toggle on={editorCut} onChange={setEditorCut} title="Editor cut"
              note="AI keeps the lines the moment needs (setup, the funny part, the payoff), cuts between sentences and takes out dead air. Like a person edited it." />
            <Toggle on={speakerColors} onChange={setSpeakerColors} title="Speaker colors"
              note="The main person in white, then yellow, pink, cyan for each new person who talks." />
            <Toggle on={soundTags} onChange={setSoundTags} title="Sound tags"
              note="*LAUGHS*, *SCREAMS*, *GASPS* in the captions, only in the gaps where nobody's talking. AI listens for them (uses one AI request)." />
            <Toggle on={cutCaptions} onChange={setCutCaptions} title="Remove the stream's own captions"
              note="Some streamers run live captions, burned into the video. Slayer finds that strip and trims it off, so only your captions show. No captions there, nothing gets cut." />
            <Toggle on={hype} onChange={setHype} title="Hype edit" art={<HypeMock still={still} />}
              note="Screen flash + boom on the 2–4 biggest moments. White flash + whoosh on real cuts. For streamers, IRL and funny clips, not serious podcasts." />
            <div className="wz-summary">
              <span className="chip">9:16</span>
              <span className="chip">{layoutName}</span>
              <span className="chip">Highest quality</span>
              <span className="chip">{whole ? 'Whole clip' : clips === 1 ? 'Best 1' : `Up to ${clips}`}</span>
              {titleBox && <span className="chip">TikTok title</span>}
              {editorCut && <span className="chip">Editor cut</span>}
              {speakerColors && <span className="chip">Speaker colors</span>}
              {soundTags && <span className="chip">Sound tags</span>}
              {cutCaptions && <span className="chip">No stream captions</span>}
              {hype && <span className="chip">Hype edit</span>}
            </div>
          </>
        )}
      </div>

      {error && <p className="form-error">{error}</p>}
      <div className="wz-foot">
        <button className="drop-alt wz-back" onClick={() => (step === 0 ? onBack() : go(step - 1))}>← Back</button>
        {current === 'clips' ? (
          <SlashButton size="xl" onClick={start} disabled={busy}>{busy ? 'Starting…' : 'Start clipping'}</SlashButton>
        ) : (
          <SlashButton size="l" onClick={() => go(step + 1)}>Continue</SlashButton>
        )}
      </div>
    </section>
  );
}
