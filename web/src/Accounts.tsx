import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { api, type Account } from './api';
import { ClipBackdrop } from './ClipBackdrop';
import { PlusIcon, SlashButton } from './ui/components';

const NICHES = ['Podcasts', 'Gaming', 'Sports', 'Comedy', 'Motivation', 'Money', 'Other'];
const PREVIEW_COLOR = '#2962ff';

function initials(name: string) {
  const parts = name.replace(/[^A-Za-z0-9 ]/g, ' ').trim().split(/\s+/);
  return ((parts[0]?.[0] ?? '') + (parts[1]?.[0] ?? parts[0]?.[1] ?? '')).toUpperCase() || '?';
}

// The TikTok profile photo when there is one, else initials on the account's color.
export function Avatar({ name, color, src, size = 'l' }: { name: string; color: string; src?: string | null; size?: 'l' | 'm' | 's' }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [src]);
  const photo = src && !broken;
  return (
    <span className={`acct-avatar acct-avatar--${size}${photo ? ' acct-avatar--photo' : ''}`} style={{ '--c': color } as CSSProperties}>
      {photo ? <img src={src} alt="" onError={() => setBroken(true)} /> : initials(name)}
    </span>
  );
}

// TikTok's own profile card (their official creator embed). The container is filled by hand
// from the checked handle, not by React: TikTok's embed.js swaps the placeholder for an iframe
// with the real photo, bio and follower count, and React must not own those nodes.
function TikTokCard({ handle }: { handle: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'loading' | 'shown' | 'failed'>('loading');

  useEffect(() => {
    if (!box.current || !/^[A-Za-z0-9._]{2,24}$/.test(handle)) return;
    box.current.innerHTML =
      `<blockquote class="tiktok-embed" cite="https://www.tiktok.com/@${handle}" data-unique-id="${handle}" ` +
      `data-embed-type="creator" style="max-width:340px;min-width:288px;margin:0">` +
      `<section><a target="_blank" rel="noreferrer" href="https://www.tiktok.com/@${handle}?refer=creator_embed">@${handle}</a></section></blockquote>`;
    // embed.js only scans the page when it loads, so load a fresh copy for this card.
    document.getElementById('tiktok-embed-js')?.remove();
    const script = document.createElement('script');
    script.id = 'tiktok-embed-js';
    script.async = true;
    script.src = 'https://www.tiktok.com/embed.js';
    document.body.appendChild(script);
    setState('loading');
    const poll = setInterval(() => {
      if (box.current?.querySelector('iframe')) { setState('shown'); clearInterval(poll); }
    }, 250);
    const giveUp = setTimeout(() => { clearInterval(poll); setState((s) => (s === 'shown' ? s : 'failed')); }, 9000);
    return () => { clearInterval(poll); clearTimeout(giveUp); };
  }, [handle]);

  return (
    <div className="tt-card">
      <div ref={box} className="tt-embed" data-state={state} />
      {state === 'loading' && <span className="tt-note">Loading TikTok's profile card…</span>}
      {state === 'failed' && <span className="tt-note">TikTok's card didn't load here. The name on the right came from TikTok, so you can still confirm.</span>}
    </div>
  );
}

type Found = { handle: string; name: string; avatar: string | null };

// The handle inside a pasted profile link or typed @handle. Share short links (vm.tiktok.com/...)
// return null here: only the server can follow them to see whose account they are.
function handleIn(text: string) {
  const inLink = text.match(/tiktok\.com\/@([A-Za-z0-9._]{2,24})/i);
  if (inLink) return inLink[1];
  return /^@?[A-Za-z0-9._]{2,24}$/.test(text) ? text.replace(/^@/, '') : null;
}

function AddAccount({ onAdded, onCancel }: { onAdded: (a: Account) => void; onCancel: () => void }) {
  const [handle, setHandle] = useState('');
  const [name, setName] = useState('');
  const [niche, setNiche] = useState('');
  const [phase, setPhase] = useState<'form' | 'looking' | 'confirm'>('form');
  const [found, setFound] = useState<Found | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [offline, setOffline] = useState(false);
  const typed = handle.trim();
  const parsed = handleIn(typed);
  const shown = name.trim() || found?.name || parsed || 'New';

  // Step 1: ask TikTok whether the handle exists before anything is saved.
  async function find(e: FormEvent) {
    e.preventDefault();
    setPhase('looking');
    setError('');
    setOffline(false);
    try {
      setFound(await api.lookupTikTok(typed));
      setPhase('confirm');
    } catch (err) {
      const msg = (err as Error).message;
      setError(msg);
      setOffline(/reach TikTok/i.test(msg));
      setPhase('form');
    }
  }

  // Step 2: saved only after "Yes, that's it" (or "Add without checking" when TikTok is unreachable).
  async function save() {
    setBusy(true);
    setError('');
    try {
      const { account } = await api.addAccount({ handle: found?.handle ?? parsed ?? typed, name, niche });
      onAdded(account);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
      setPhase('form');
    }
  }

  if (phase === 'confirm' && found) {
    return (
      <div className="acct-add acct-confirm">
        <TikTokCard handle={found.handle} />
        <div className="acct-add-fields">
          <span className="t-group">Found on TikTok</span>
          <h2 className="t-title-m">Is it this one?</h2>
          <div className="acct-found">
            <Avatar name={shown} color={PREVIEW_COLOR} src={found.avatar} size="m" />
            <span>
              <b>{found.name}</b>
              <small>@{found.handle}{niche ? ` · ${niche}` : ''}</small>
            </span>
          </div>
          <p className="t-caption">Check the photo and name on TikTok's card. Clips you make while this account is picked are meant for it.</p>
          {error && <p className="form-error">{error}</p>}
          <div className="acct-add-foot">
            <button type="button" className="drop-alt acct-cancel" onClick={() => setPhase('form')}>No, go back</button>
            <SlashButton size="l" onClick={save} disabled={busy}>{busy ? 'Adding…' : "Yes, that's it"}</SlashButton>
          </div>
        </div>
      </div>
    );
  }

  const looking = phase === 'looking';
  return (
    <form className="acct-add" onSubmit={find}>
      <span className={`acct-avatar-wrap${looking ? ' acct-avatar-wrap--looking' : ''}`}>
        <Avatar name={shown} color={PREVIEW_COLOR} />
      </span>
      <div className="acct-add-fields">
        <h2 className="t-title-m">Add a TikTok account</h2>
        <label className="acct-field">
          <span className="t-group">TikTok profile link</span>
          <span className={`acct-input${error && !offline ? ' acct-input--bad' : ''}`}>
            <input value={handle} onChange={(e) => { setHandle(e.target.value); setError(''); setOffline(false); }} placeholder="Paste it here: tiktok.com/@yourclips" autoFocus required disabled={looking} />
          </span>
          <span className="t-caption acct-hint">
            {parsed && /tiktok\.com/i.test(typed) ? `Account in that link: @${parsed}` : 'On TikTok: Profile → Share → Copy link. A @handle works too.'}
          </span>
        </label>
        <label className="acct-field">
          <span className="t-group">Name on the circle (optional)</span>
          <span className="acct-input">
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Uses the TikTok name if empty" maxLength={40} disabled={looking} />
          </span>
        </label>
        <div className="acct-field">
          <span className="t-group">What it posts</span>
          <div className="acct-niches">
            {NICHES.map((n) => (
              <button key={n} type="button" className="acct-niche" aria-pressed={niche === n} onClick={() => setNiche(niche === n ? '' : n)} disabled={looking}>
                {n}
              </button>
            ))}
          </div>
        </div>
        {error && (
          <p className="form-error">
            {error}
            {offline && <button type="button" className="drop-alt acct-anyway" onClick={save} disabled={busy}>Add without checking</button>}
          </p>
        )}
        <div className="acct-add-foot">
          <button type="button" className="drop-alt acct-cancel" onClick={onCancel}>Cancel</button>
          <SlashButton size="l" type="submit" disabled={looking || busy || !typed}>{looking ? `Finding ${parsed ? '@' + parsed : 'account'}…` : 'Find account'}</SlashButton>
        </div>
      </div>
    </form>
  );
}

// onSettings: an account opened before it's set up, or its Settings tapped.
export function Accounts({ onPick, onSettings }: { onPick: (account: Account) => void; onSettings: (account: Account) => void }) {
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [managing, setManaging] = useState(false);
  const [fresh, setFresh] = useState<string | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api.accounts().then(({ accounts }) => setAccounts(accounts), (e: Error) => setError(e.message));
  }, []);

  async function remove(a: Account) {
    if (!confirm(`Remove @${a.handle}? Its clips stay in your Downloads folder.`)) return;
    try {
      await api.deleteAccount(a.id);
      setAccounts((list) => (list ?? []).filter((x) => x.id !== a.id));
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const empty = accounts !== null && accounts.length === 0;

  return (
    <main className="home who">
      <div className="home-backdrop">
        <ClipBackdrop />
      </div>
      <div className="home-veil home-veil--deep" />

      <div className="home-center who-center">
        {adding ? (
          <AddAccount
            onCancel={() => setAdding(false)}
            onAdded={(a) => {
              setAccounts((list) => [...(list ?? []), a]);
              setFresh(a.id);
              setAdding(false);
            }}
          />
        ) : (
          <>
            <h1 className="who-title" data-text="Who are we clipping for?">
              <span className="who-face">Who are we clipping for?</span>
            </h1>
            <p className="t-lead who-lead">
              {empty ? 'Add your first TikTok account to start.' : managing ? 'Tap an account to remove it.' : 'Pick the TikTok account these clips are for.'}
            </p>

            <div className="who-row">
              {accounts?.map((a, i) => (
                <div key={a.id} className="who-slot" style={{ animationDelay: `${i * 60}ms` }}>
                  <button
                    className={`who-acct${a.id === fresh ? ' who-acct--fresh' : ''}${managing ? ' who-acct--manage' : ''}`}
                    onClick={() => (managing ? remove(a) : a.settings ? onPick(a) : onSettings(a))}
                  >
                    <Avatar name={a.name} color={a.color} src={a.avatar} />
                    {managing && <span className="who-x" aria-hidden="true">×</span>}
                    <span className="who-name">{a.name}</span>
                    <span className="who-handle">
                      {a.settings ? a.settings.streamers.map((s) => s.name).join(' · ') : `@${a.handle}`}
                    </span>
                  </button>
                  {!managing && (
                    <button className="who-settings" onClick={() => onSettings(a)}>{a.settings ? 'Settings' : 'Set up'}</button>
                  )}
                </div>
              ))}
              {!managing && accounts !== null && (
                <button className="who-acct who-acct--add" style={{ animationDelay: `${(accounts.length) * 60}ms` }} onClick={() => setAdding(true)}>
                  <span className="acct-avatar acct-avatar--l acct-avatar--plus" aria-hidden="true"><PlusIcon /></span>
                  <span className="who-name">Add account</span>
                  <span className="who-handle">TikTok</span>
                </button>
              )}
            </div>

            {error && <p className="form-error">{error}</p>}
            {!!accounts?.length && (
              <button className="who-manage" onClick={() => setManaging(!managing)}>
                {managing ? 'Done' : 'Manage accounts'}
              </button>
            )}
          </>
        )}
      </div>
    </main>
  );
}
