import { useEffect, useState, type CSSProperties, type FormEvent } from 'react';
import { Avatar } from './Accounts';
import { api, compact, type Account, type AccountSettings, type AccountStreamer, type ClipRange, type CrewMember, type Job, type Streamer } from './api';
import { Bear, BEAR_IDS, BEARS, type BearId } from './Bears';
import { ClipBackdrop } from './ClipBackdrop';
import { InfoButton, PlatformBadge, StreamerDetails, useSuggestions } from './Streamers';
import { SlashButton } from './ui/components';
import './accountsetup.css';

// An account's own rules, set up the first time it's opened (and changed later from the picker).
// Everything here is used for real: the streamers feed its runs, the bar gates the viral check,
// the rules go to the boss, the daily run starts by itself (server.js, ACCOUNT SETTINGS).


const DEFAULTS: AccountSettings = {
  streamers: [], range: '24h', count: 10, bar: 50, rules: '',
  daily: { on: true, time: '09:00' }, live: { on: true, budget: 30 },
};
const BUDGETS = [10, 20, 30, 50];
const RANGES: { id: ClipRange; label: string }[] = [{ id: '24h', label: '24 hours' }, { id: '7d', label: '7 days' }, { id: '30d', label: '30 days' }];
const COUNTS = [5, 10, 20] as const;
const STEPS = ['Streamers', 'Clips', 'Team', 'Boss', 'Auto-run', 'Review'];
const S = { streamers: 0, clips: 1, team: 2, boss: 3, daily: 4, review: 5 } as const;
const ROLE_NAMES: Record<string, string> = { boss: 'Boss', scout: 'Scout', editor: 'Editor', writer: 'Writer' };

// What a bar means, in plain words. The score is chat (0-50) + the AI (0-50), after 3 yes/no checks
// (safe, something happens, makes sense with no context): server.js BAR_MIN/BAR_MAX, clip_review.js.
function barWord(bar: number) {
  if (bar < 45) return { word: 'Loose', note: 'More clips, weaker ones. Anything real that passes the 3 checks.' };
  if (bar < 55) return { word: 'Balanced', note: 'Real moments chat reacted to make it, everyday stuff doesn’t.' };
  if (bar < 65) return { word: 'Picky', note: 'Only moments chat went crazy for. Some days nothing makes it.' };
  return { word: 'Bangers only', note: 'Chat’s biggest moments that are also great clips. Expect most days to make 0–1.' };
}

const to12h = (time: string) => {
  const [h, m] = time.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};

type Related = Streamer & { why: string };

/** "Who else should we clip?": the people in the picked streamers' streams, checked as real channels. */
function Recommended({ picked, onAdd, onInfo }: { picked: AccountStreamer[]; onAdd: (s: AccountStreamer) => void; onInfo: (s: Streamer) => void }) {
  const [list, setList] = useState<Related[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const key = (s: { platform: string; handle: string }) => `${s.platform}:${s.handle.toLowerCase()}`;
  const pickedKeys = new Set(picked.map(key));
  // "KaiCenat, rayasianboy and IShowSpeed"
  const names = picked.length > 1 ? `${picked.slice(0, -1).map((s) => s.name).join(', ')} and ${picked[picked.length - 1].name}` : picked[0]?.name ?? '';

  async function load() {
    setBusy(true);
    setError('');
    try {
      // Every picked streamer's people, merged, each once, in the order they came back.
      const all = await Promise.all(picked.map((s) => api.relatedStreamers(s.platform, s.handle).then((r) => r.results, () => [] as Related[])));
      const seen = new Set<string>();
      const merged = all.flat().filter((r) => !seen.has(key(r)) && seen.add(key(r)));
      setList(merged);
      if (!merged.length) setError('Nobody came back. No AI is connected right now.');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  // New streamer picked: the old recommendations are for someone else.
  const pickedSig = picked.map(key).join(',');
  useEffect(() => setList(null), [pickedSig]);

  if (!picked.length) return null;
  const shown = (list ?? []).filter((r) => !pickedKeys.has(key(r)));
  return (
    <div className="as-rec as-rise" style={{ '--i': 3 } as CSSProperties}>
      {!list && !busy && (
        <button className="as-rec-btn" onClick={load}>
          <span className="as-rec-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="9" cy="8" r="3.5" /><path d="M2.5 20a6.5 6.5 0 0 1 13 0" /><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18.5 20a6.5 6.5 0 0 0-2.5-5.2" />
            </svg>
          </span>
          <span><b>Who else should we clip?</b><small>Streamers who keep showing up with {names}</small></span>
        </button>
      )}
      {busy && (
        <div className="as-rec-busy" role="status">
          <span className="as-rec-spin" aria-hidden="true" />
          <span>Reading {names}’s streams and clips… <small>can take up to a minute</small></span>
        </div>
      )}
      {error && <p className="form-error">{error}</p>}
      {!!shown.length && (
        <>
          <span className="as-label">Recommended for {names}</span>
          <div className="as-results">
            {shown.map((r, i) => (
              <div key={key(r)} className="as-result as-rise" style={{ '--i': i } as CSSProperties}>
                <Avatar name={r.name} color={r.platform === 'twitch' ? '#9146ff' : '#53fc18'} src={r.avatar} size="m" />
                <span className="as-result-text">
                  <b>{r.name}{r.verified && <i className="st-tick" title="Verified">✓</i>}{r.live && <i className="st-live">LIVE</i>}</b>
                  <small>{r.why}</small>
                  <small>{r.platform === 'twitch' ? 'twitch.tv' : 'kick.com'}/{r.handle}{r.followers != null && ` · ${compact(r.followers)} followers`}</small>
                </span>
                <PlatformBadge platform={r.platform} />
                <InfoButton onClick={() => onInfo(r)} />
                <SlashButton size="xs" disabled={picked.length >= 6} onClick={() => onAdd({ platform: r.platform, handle: r.handle, name: r.name, avatar: r.avatar })}>Add</SlashButton>
              </div>
            ))}
          </div>
        </>
      )}
      {list && !shown.length && !error && <p className="t-caption">You already added everyone it found.</p>}
    </div>
  );
}

/** The first streamer search: names people type, real channels back (with their photos). */
function StreamerPicker({ picked, onAdd, onRemove }: { picked: AccountStreamer[]; onAdd: (s: AccountStreamer) => void; onRemove: (s: AccountStreamer) => void }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Streamer[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [searched, setSearched] = useState('');
  const [infoOf, setInfoOf] = useState<Streamer | null>(null);
  const suggestions = useSuggestions(query);
  // While typing, the biggest matching channels; after a search, its exact results.
  const shown = query.trim() !== searched && suggestions.length ? suggestions : results;
  const has = (s: { platform: string; handle: string }) => picked.some((p) => p.platform === s.platform && p.handle === s.handle);

  async function search(e: FormEvent) {
    e.preventDefault();
    if (!query.trim()) return;
    setBusy(true);
    setError('');
    try {
      const found = await api.lookupStreamer(query.trim());
      setResults(found.results);
      setSearched(query.trim());
      if (!found.results.length) setError(`No Twitch or Kick channel called "${found.name}". Use the exact name from their channel link.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="as-picked">
        {picked.map((s) => (
          <button key={`${s.platform}:${s.handle}`} className="as-chip" onClick={() => onRemove(s)} title="Remove">
            {s.avatar ? <img src={s.avatar} alt="" /> : <span className="as-chip-blank">{s.name[0]}</span>}
            <span>{s.name}</span>
            <PlatformBadge platform={s.platform} size={20} />
            <i aria-hidden="true">×</i>
          </button>
        ))}
        {!picked.length && <span className="t-caption as-picked-none">Nobody yet. Search a streamer below.</span>}
      </div>

      <form className="search-pill as-search as-rise" style={{ '--i': 2 } as CSSProperties} onSubmit={search}>
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Streamer's exact name, e.g. kaicenat" disabled={busy} autoFocus />
        <SlashButton size="s" type="submit" disabled={busy || !query.trim()}>{busy ? 'Looking…' : 'Search'}</SlashButton>
      </form>
      {error && <p className="form-error as-rise">{error}</p>}

      {!!shown?.length && (
        <div className="as-results">
          {shown.map((r, i) => {
            const added = has(r);
            // Big Kick channels are real; a small unverified one with a famous name often isn't.
            const doubtful = r.platform === 'kick' && !r.verified && (r.followers ?? 0) < 50000;
            return (
              <div key={`${r.platform}:${r.handle}`} className="as-result as-rise" style={{ '--i': i } as CSSProperties}>
                <Avatar name={r.name} color={r.platform === 'twitch' ? '#9146ff' : '#53fc18'} src={r.avatar} size="m" />
                <span className="as-result-text">
                  <b>{r.name}{r.verified && <i className="st-tick" title="Verified">✓</i>}{r.live && <i className="st-live">LIVE</i>}</b>
                  <small>
                    {r.platform === 'twitch' ? 'twitch.tv' : 'kick.com'}/{r.handle}
                    {r.followers != null && ` · ${compact(r.followers)} followers`}
                  </small>
                  {doubtful && <small className="st-doubt">Not verified. Could be someone else using the name.</small>}
                </span>
                <PlatformBadge platform={r.platform} />
                <InfoButton onClick={() => setInfoOf(r)} />
                <SlashButton size="xs" tone={added ? 'dark' : 'white'} disabled={added || picked.length >= 6}
                  onClick={() => {
                    onAdd({ platform: r.platform, handle: r.handle, name: r.name, avatar: r.avatar });
                    // Done with this search: the picked list and the recommendations take over.
                    setQuery('');
                    setResults(null);
                  }}>
                  {added ? 'Added' : 'Add'}
                </SlashButton>
              </div>
            );
          })}
        </div>
      )}
      <Recommended picked={picked} onAdd={onAdd} onInfo={setInfoOf} />

      {infoOf && (
        <StreamerDetails s={infoOf} onClose={() => setInfoOf(null)} action={{
          label: has(infoOf) ? 'Added' : 'Add to this account', done: has(infoOf) || picked.length >= 6,
          run: () => { onAdd({ platform: infoOf.platform, handle: infoOf.handle, name: infoOf.name, avatar: infoOf.avatar }); setInfoOf(null); },
        }} />
      )}
    </>
  );
}

function Segments<T extends string | number>({ value, options, onChange, label }: { value: T; options: { id: T; label: string }[]; onChange: (v: T) => void; label: string }) {
  const at = options.findIndex((o) => o.id === value);
  return (
    <div className="as-seg" role="radiogroup" aria-label={label} style={{ '--n': options.length, '--at': at } as CSSProperties}>
      <span className="as-seg-thumb" aria-hidden="true" />
      {options.map((o) => (
        <button key={String(o.id)} role="radio" aria-checked={o.id === value} onClick={() => onChange(o.id)}>{o.label}</button>
      ))}
    </div>
  );
}

export function AccountSetup({ account, onDone, onCancel }: {
  account: Account;
  onDone: (account: Account, job?: Job) => void;
  onCancel: () => void;
}) {
  const editing = !!account.settings;
  // Older saves have no live run yet: they get the defaults for it.
  const [s, setS] = useState<AccountSettings>(account.settings ? { ...DEFAULTS, ...account.settings, live: { ...DEFAULTS.live, on: account.settings.live?.on ?? true, budget: account.settings.live?.budget ?? DEFAULTS.live.budget } } : DEFAULTS);
  // -1 = the hello screen (first setup only), STEPS.length = saved.
  const [step, setStep] = useState(editing ? 0 : -1);
  const [dir, setDir] = useState<'fwd' | 'back'>('fwd');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<Account | null>(null);
  // The crew every account comes with: names and bears are yours, the four of them are not optional.
  const [team, setTeam] = useState<CrewMember[] | null>(null);
  const [crewBefore, setCrewBefore] = useState<CrewMember[]>([]);
  useEffect(() => {
    api.chats().then(({ crew }) => { setTeam(crew); setCrewBefore(crew); }, () => {});
  }, []);
  const boss = team?.find((m) => m.role === 'boss');
  // Picking a bear a teammate already wears swaps theirs over, so no two look the same.
  const wear = (id: string, bear: BearId) => setTeam((t) => {
    if (!t) return t;
    const mine = t.find((m) => m.id === id)!.bear;
    return t.map((m) => (m.id === id ? { ...m, bear } : m.bear === bear ? { ...m, bear: mine } : m));
  });
  const set = (patch: Partial<AccountSettings>) => setS((x) => ({ ...x, ...patch }));
  const go = (to: number) => {
    setDir(to > step ? 'fwd' : 'back');
    setError('');
    setStep(to);
  };

  // Escape backs out.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);

  async function save() {
    setBusy(true);
    setError('');
    try {
      const { account: next } = await api.saveAccountSettings(account.id, s);
      // Only teammates who changed, one at a time (a bear swap touches two of them).
      for (const m of team ?? []) {
        const was = crewBefore.find((x) => x.id === m.id);
        if (was && (was.name !== m.name.trim() || was.bear !== m.bear)) await api.saveCrew(m.id, { name: m.name.trim(), bear: m.bear });
      }
      setSaved(next);
      go(STEPS.length);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function runNow() {
    if (!saved) return;
    setBusy(true);
    setError('');
    try {
      const { job } = await api.runAccount(saved.id);
      onDone(saved, job);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  const bw = barWord(s.bar);
  const perRun = s.streamers.length * s.count;
  const canNext = (step !== S.streamers || s.streamers.length > 0) && (step !== S.team || !!team?.every((m) => m.name.trim()));
  const first = s.streamers[0]?.name ?? 'the streamer';
  const SUGGEST = [
    'Only IRL clips, no gaming.',
    `Only clips where ${first} is the one on camera.`,
    'Kill clips where the streamer is just watching a video.',
    'Kill anything with ads or sponsor segments.',
  ];

  return (
    <main className="home who as">
      <div className="home-backdrop">
        <ClipBackdrop />
      </div>
      <div className="home-veil home-veil--deep" />

      <div className="as-shell">
        {step >= 0 && step < STEPS.length && (
          <header className="as-top">
            <div className="as-who">
              <Avatar name={account.name} color={account.color} src={account.avatar} size="s" />
              <span>{account.name}</span>
            </div>
            <ol className="as-steps" aria-label="Setup steps">
              {STEPS.map((name, i) => (
                <li key={name} data-state={i < step ? 'done' : i === step ? 'now' : 'next'}>
                  <button onClick={() => i < step && go(i)} disabled={i >= step}>{name}</button>
                </li>
              ))}
            </ol>
            <div className="as-line" aria-hidden="true"><i style={{ width: `${((step + 1) / STEPS.length) * 100}%` }} /></div>
          </header>
        )}

        <div className={`as-step as-step--${dir}`} key={step}>
          {step === -1 && (
            <div className="as-hello">
              <div className="as-hello-ring as-rise" style={{ '--i': 0 } as CSSProperties}>
                <Avatar name={account.name} color={account.color} src={account.avatar} />
              </div>
              <h1 className="as-title as-rise" style={{ '--i': 1 } as CSSProperties}>Let’s set up {account.name}</h1>
              <p className="t-lead as-lead as-rise" style={{ '--i': 2 } as CSSProperties}>
                Who it clips, how picky it is, what Mike kills, and when it runs by itself. Takes a minute.
              </p>
              <div className="as-rise" style={{ '--i': 3 } as CSSProperties}>
                <SlashButton size="l" onClick={() => go(0)}>Start</SlashButton>
              </div>
            </div>
          )}

          {step === S.streamers && (
            <section>
              <h1 className="as-title as-rise" style={{ '--i': 0 } as CSSProperties}>Who is @{account.handle} about?</h1>
              <p className="t-caption as-lead as-rise" style={{ '--i': 1 } as CSSProperties}>
                Its runs only pull clips from these streamers. One is a niche the algorithm learns fast; two means the account doesn’t starve when one takes a week off.
              </p>
              <StreamerPicker
                picked={s.streamers}
                onAdd={(x) => set({ streamers: [...s.streamers, x] })}
                onRemove={(x) => set({ streamers: s.streamers.filter((p) => !(p.platform === x.platform && p.handle === x.handle)) })}
              />
            </section>
          )}

          {step === S.clips && (
            <section>
              <h1 className="as-title as-rise" style={{ '--i': 0 } as CSSProperties}>Which clips, and how picky?</h1>
              <div className="as-field as-rise" style={{ '--i': 1 } as CSSProperties}>
                <span className="as-label">Top clips from the last</span>
                <Segments label="Range" value={s.range} options={RANGES} onChange={(range) => set({ range })} />
              </div>
              <div className="as-field as-rise" style={{ '--i': 2 } as CSSProperties}>
                <span className="as-label">Clips to check per streamer</span>
                <Segments label="Clips to check per streamer" value={s.count} options={COUNTS.map((n) => ({ id: n, label: String(n) }))} onChange={(count) => set({ count })} />
              </div>
              <div className="as-field as-rise" style={{ '--i': 3 } as CSSProperties}>
                <span className="as-label">The bar: score a clip needs (chat + AI) before it gets made</span>
                <div className="as-bar">
                  <b key={s.bar} className="as-bar-num">{s.bar}</b>
                  <span className="as-bar-word">
                    <strong>{bw.word}</strong>
                    <small>{bw.note}</small>
                  </span>
                </div>
                <input className="as-range" type="range" min={30} max={80} step={1} value={s.bar}
                  style={{ '--p': `${((s.bar - 30) / 50) * 100}%` } as CSSProperties}
                  onChange={(e) => set({ bar: Number(e.target.value) })} aria-label="Viral bar" />
              </div>
              <p className="t-caption as-sum as-rise" style={{ '--i': 4 } as CSSProperties}>
                Each run checks up to <b>{perRun}</b> clip{perRun === 1 ? '' : 's'} and makes the ones that pass the 3 checks and score <b>{s.bar}+</b>. Clips already made or skipped are passed over for free.
              </p>
            </section>
          )}

          {step === S.team && (
            <section>
              <h1 className="as-title as-rise" style={{ '--i': 0 } as CSSProperties}>Meet your team</h1>
              <p className="t-caption as-lead as-rise" style={{ '--i': 1 } as CSSProperties}>
                Every account comes with all four. Nobody can be cut, each one owns a step of every clip. Their names and bears are yours.
              </p>
              {!team && <div className="as-team">{[0, 1, 2, 3].map((i) => <span key={i} className="mock-skeleton as-mate-skel" />)}</div>}
              <div className="as-team">
                {team?.map((m, i) => (
                  <div key={m.id} className="as-mate as-rise" style={{ '--i': i + 2, '--c': BEARS[m.bear].color } as CSSProperties}>
                    <div className="as-mate-top">
                      <span key={m.bear} className="as-mate-bear"><Bear bear={m.bear} size="l" /></span>
                      <span className="as-mate-role">
                        <b>{ROLE_NAMES[m.role]}</b>
                        <small><svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></svg> Required</small>
                      </span>
                    </div>
                    <input className="as-mate-name" value={m.name} maxLength={30} placeholder="Name them"
                      onChange={(e) => setTeam((t) => t!.map((x) => (x.id === m.id ? { ...x, name: e.target.value } : x)))} />
                    <p className="as-mate-job">{m.job}</p>
                    <div className="as-mate-bears" role="radiogroup" aria-label={`${m.name}'s bear`}>
                      {BEAR_IDS.map((b) => {
                        const owner = team.find((x) => x.bear === b && x.id !== m.id);
                        return (
                          <button key={b} role="radio" aria-checked={m.bear === b} title={owner ? `${BEARS[b].label}: swaps with ${owner.name}` : BEARS[b].label}
                            style={{ '--c': BEARS[b].color } as CSSProperties} onClick={() => wear(m.id, b)}>
                            <img src={BEARS[b].face} alt="" draggable={false} />
                            {owner && <i>{owner.name[0]}</i>}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {step === S.boss && (
            <section>
              <div className="as-mike as-rise" style={{ '--i': 0 } as CSSProperties}>
                <span className="as-mike-face" style={{ '--c': BEARS[boss?.bear ?? 'boss'].color } as CSSProperties}><img src={BEARS[boss?.bear ?? 'boss'].face} alt="" /></span>
                <div>
                  <h1 className="as-title">Anything {boss?.name || 'the boss'} should kill on this account?</h1>
                  <p className="t-caption">On top of his own rules (slurs, filler, fan-only clips). Breaking one of these is a kill.</p>
                </div>
              </div>
              <div className="as-suggest">
                {SUGGEST.map((t, i) => {
                  const on = s.rules.includes(t);
                  return (
                    <button key={t} className="as-pill as-rise" style={{ '--i': i + 1 } as CSSProperties} aria-pressed={on}
                      onClick={() => set({ rules: on ? s.rules.replace(t, '').replace(/\n{2,}/g, '\n').trim() : [s.rules.trim(), t].filter(Boolean).join('\n') })}>
                      {on ? '✓ ' : '+ '}{t}
                    </button>
                  );
                })}
              </div>
              <textarea className="as-rules as-rise" style={{ '--i': 5 } as CSSProperties} rows={5} maxLength={2000} value={s.rules}
                onChange={(e) => set({ rules: e.target.value })} placeholder="Or write your own. One rule per line. Leave empty for none." />
            </section>
          )}

          {step === S.daily && (
            <section>
              <h1 className="as-title as-rise" style={{ '--i': 0 } as CSSProperties}>When should it run by itself?</h1>
              <button className="as-toggle as-rise" style={{ '--i': 1 } as CSSProperties} role="switch" aria-checked={s.live.on}
                onClick={() => set({ live: { ...s.live, on: !s.live.on } })}>
                <span className="as-toggle-text">
                  <b>When they go live <span className="as-rec-tag">Best</span></b>
                  <small>
                    {s.live.on
                      ? 'Checks every 5 minutes. While they’re live, every 15 minutes the 2 newest clips from that stream get checked, then a catch-up when it ends.'
                      : 'Off: live streams are ignored'}
                  </small>
                </span>
                <span className="as-switch" aria-hidden="true"><i /></span>
              </button>
              <div className={`as-live as-rise${s.live.on ? '' : ' as-time--off'}`} style={{ '--i': 2 } as CSSProperties}>
                <div className="as-field">
                  <span className="as-label">Daily budget: clips it may check a day</span>
                  <Segments label="Daily budget" value={s.live.budget} options={BUDGETS.map((n) => ({ id: n, label: String(n) }))}
                    onChange={(budget) => s.live.on && set({ live: { ...s.live, budget } })} />
                  <span className="t-caption">Each check is one AI request. At 8 an hour, 30 covers almost 4 hours of live. It resets every day.</span>
                </div>
              </div>

              <button className="as-toggle as-rise" style={{ '--i': 3 } as CSSProperties} role="switch" aria-checked={s.daily.on}
                onClick={() => set({ daily: { ...s.daily, on: !s.daily.on } })}>
                <span className="as-toggle-text">
                  <b>Daily backup</b>
                  <small>{s.daily.on ? `Every day at ${to12h(s.daily.time)}${s.live.on ? ', only if nobody went live that day' : ''}` : 'Off'}</small>
                </span>
                <span className="as-switch" aria-hidden="true"><i /></span>
              </button>
              <div className={`as-time as-rise${s.daily.on ? '' : ' as-time--off'}`} style={{ '--i': 4 } as CSSProperties}>
                <span className="as-label">At</span>
                <input type="time" value={s.daily.time} disabled={!s.daily.on} onChange={(e) => e.target.value && set({ daily: { ...s.daily, time: e.target.value } })} />
              </div>
              <p className="t-caption as-sum as-rise" style={{ '--i': 5 } as CSSProperties}>
                Only clips from a stream that’s live or ended in the last 24 hours. A clip made today from an old stream is dead on arrival. Slayer has to be open on this Mac; if another run is going, it waits its turn.
              </p>
            </section>
          )}

          {step === S.review && (
            <section>
              <h1 className="as-title as-rise" style={{ '--i': 0 } as CSSProperties}>{account.name}, ready</h1>
              <div className="as-review">
                <div className="as-row as-rise" style={{ '--i': 1 } as CSSProperties}>
                  <span className="as-label">Streamers</span>
                  <span className="as-faces">
                    {s.streamers.map((x) => (
                      <span key={x.handle} className="as-face">
                        {x.avatar ? <img src={x.avatar} alt="" /> : <span className="as-chip-blank">{x.name[0]}</span>}
                        {x.name}
                      </span>
                    ))}
                  </span>
                  <button className="as-edit" onClick={() => go(S.streamers)}>Edit</button>
                </div>
                <div className="as-row as-rise" style={{ '--i': 2 } as CSSProperties}>
                  <span className="as-label">Clips</span>
                  <span>Checks the top {s.count} per streamer, last {RANGES.find((r) => r.id === s.range)!.label} · bar <b>{s.bar}</b> ({bw.word.toLowerCase()})</span>
                  <button className="as-edit" onClick={() => go(S.clips)}>Edit</button>
                </div>
                <div className="as-row as-rise" style={{ '--i': 3 } as CSSProperties}>
                  <span className="as-label">Team</span>
                  <span className="as-faces">
                    {team?.map((m) => (
                      <span key={m.id} className="as-face as-face--bear">
                        <img src={BEARS[m.bear].face} alt="" style={{ background: BEARS[m.bear].color }} />
                        {m.name}
                      </span>
                    ))}
                  </span>
                  <button className="as-edit" onClick={() => go(S.team)}>Edit</button>
                </div>
                <div className="as-row as-rise" style={{ '--i': 3 } as CSSProperties}>
                  <span className="as-label">{boss?.name || 'Boss'} kills</span>
                  <span className="as-rules-sum">{s.rules || 'Only his own rules'}</span>
                  <button className="as-edit" onClick={() => go(S.boss)}>Edit</button>
                </div>
                <div className="as-row as-rise" style={{ '--i': 4 } as CSSProperties}>
                  <span className="as-label">Auto-run</span>
                  <span>
                    {[s.live.on && `When live (up to ${s.live.budget} checks a day)`, s.daily.on && `${s.live.on ? 'backup' : 'every day'} at ${to12h(s.daily.time)}`].filter(Boolean).join(' · ') || 'Off: only when you press Run'}
                  </span>
                  <button className="as-edit" onClick={() => go(S.daily)}>Edit</button>
                </div>
              </div>
            </section>
          )}

          {step === STEPS.length && saved && (
            <div className="as-hello">
              <svg className="as-check" viewBox="0 0 64 64" aria-hidden="true">
                <circle cx="32" cy="32" r="29" />
                <path d="M20 33l8 8 16-18" />
              </svg>
              <h1 className="as-title as-rise" style={{ '--i': 1 } as CSSProperties}>{saved.name} is set up</h1>
              <p className="t-lead as-lead as-rise" style={{ '--i': 2 } as CSSProperties}>
                {s.daily.on ? `It runs every day at ${to12h(s.daily.time)}. ` : ''}Want the first run now?
              </p>
              <div className="as-go as-rise" style={{ '--i': 3 } as CSSProperties}>
                <SlashButton size="l" tone="dark" onClick={() => onDone(saved)}>Later</SlashButton>
                <SlashButton size="l" onClick={runNow} disabled={busy}>{busy ? 'Starting…' : 'Run it now'}</SlashButton>
              </div>
              {error && <p className="form-error">{error}</p>}
            </div>
          )}
        </div>

        {step >= 0 && step < STEPS.length && (
          <footer className="as-foot">
            <button className="drop-alt" onClick={() => (step === 0 ? onCancel() : go(step - 1))}>{step === 0 ? 'Cancel' : '← Back'}</button>
            {error && <p className="form-error as-foot-error">{error}</p>}
            {step < STEPS.length - 1 ? (
              <SlashButton size="m" onClick={() => go(step + 1)} disabled={!canNext}>{canNext ? 'Continue' : step === S.streamers ? 'Add a streamer' : 'Name everyone'}</SlashButton>
            ) : (
              <SlashButton size="m" onClick={save} disabled={busy}>{busy ? 'Saving…' : editing ? 'Save changes' : 'Save'}</SlashButton>
            )}
          </footer>
        )}
      </div>
    </main>
  );
}
