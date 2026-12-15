import { useCallback, useEffect, useState } from 'react';
import { Accounts, Avatar } from './Accounts';
import { AccountSetup } from './AccountSetup';
import { api, AUTO_PICK_OPTIONS, setCurrentAccount, type Account, type Check, type Job as JobT } from './api';
import { AutoPickRun } from './AutoPickRun';
import { Chats, type ChatFocus } from './Chats';
import { Clips } from './Clips';
import { Create } from './Create';
import { Job } from './Job';
import { Setup } from './Setup';
import { Streamers } from './Streamers';

type Page = 'accounts' | 'account-setup' | 'create' | 'streamers' | 'job' | 'clips' | 'chats';

// Accounts whose clips get the hype edit unless it's switched off in setup.
const HYPE_NICHES = ['Gaming', 'Comedy'];
type Health = { checks: Check[]; outputDir: string };

const OFFLINE: Health = {
  checks: [{ id: 'server', name: 'Server', tone: 'bad', detail: "Can't reach server.js, so nothing can run.", fix: 'node server.js' }],
  outputDir: '',
};

export function App() {
  // Opens on the account picker, Netflix-style: every session starts by choosing who it's for.
  const [page, setPage] = useState<Page>('accounts');
  const [account, setAccount] = useState<Account | null>(null);
  const [setupFor, setSetupFor] = useState<Account | null>(null); // the account being set up
  // A message to open Chats on: the boss's "need your call" for a clip (its /media URL).
  const [chatFocus, setChatFocus] = useState<ChatFocus | null>(null);
  // Every run from here on uses this account's settings.
  const pickAccount = (a: Account) => { setAccount(a); setCurrentAccount(a.id); };
  const [job, setJob] = useState<JobT | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [setup, setSetup] = useState(false);
  // A streamer clip picked on the Streamers page: Create opens straight on its setup.
  const [pickedLink, setPickedLink] = useState<string | null>(null);
  const openCreate = () => { setPickedLink(null); setPage('create'); };

  const recheck = useCallback(() => {
    setHealth(null);
    api.health().then(setHealth, () => setHealth(OFFLINE));
  }, []);

  useEffect(() => {
    recheck();
    // Reopening the app mid-render drops you back on the progress screen.
    api.current().then(({ job }) => {
      if (job?.status === 'running') {
        setJob(job);
        setPage('job');
      }
    }, () => {});
  }, [recheck]);

  // Poll while a job runs; jump to the clips when it finishes, if you're still watching it.
  useEffect(() => {
    if (job?.status !== 'running') return;
    const t = setInterval(async () => {
      try {
        const { job: next } = await api.current();
        if (!next) return;
        setJob(next);
        // An auto-pick stays on its list: what got skipped and why is the point of it.
        if (next.status === 'done' && !next.batch) setPage((p) => (p === 'job' ? 'clips' : p));
      } catch (_) {}
    }, 1500);
    return () => clearInterval(t);
  }, [job?.id, job?.status]);

  const running = job?.status === 'running';

  return (
    <div className="lobby">
      <header className="lobby-header">
        <button className="lobby-logo" onClick={() => (account ? openCreate() : setPage('accounts'))}>Slayer</button>
        {page !== 'accounts' && page !== 'account-setup' && (
        <nav className="app-nav">
          <button className="nav-link" aria-current={page === 'create'} onClick={openCreate}>Create</button>
          {/* The crew's chats and the library they fill: one switch, side by side. */}
          <span className="nav-pair" role="group" aria-label="Chats and library">
            <button className="nav-link" aria-current={page === 'chats'} onClick={() => setPage('chats')}>Chats</button>
            <button className="nav-link" aria-current={page === 'clips'} onClick={() => setPage('clips')}>Library</button>
          </span>
          <button className="nav-link" aria-current={page === 'streamers'} onClick={() => setPage('streamers')}>Streamers</button>
          {job && (
            <button className="nav-link" aria-current={page === 'job'} onClick={() => setPage('job')}>
              {running && <i className="nav-live" />}
              {running ? 'Clipping now' : 'Last run'}
            </button>
          )}
          <button className="nav-link" onClick={() => setSetup(true)}>Settings</button>
        </nav>
        )}
        {account && page !== 'accounts' && page !== 'account-setup' && (
          <button className="acct-chip" onClick={() => setPage('accounts')} title="Switch account">
            <Avatar name={account.name} color={account.color} src={account.avatar} size="s" />
            <span>@{account.handle}</span>
          </button>
        )}
      </header>

      {page === 'accounts' && (
        <Accounts
          onPick={(a) => {
            pickAccount(a);
            setPage('chats'); // the crew's chats are home: a run going now shows live on their desks
          }}
          onSettings={(a) => {
            setSetupFor(a);
            setPage('account-setup');
          }}
        />
      )}

      {page === 'account-setup' && setupFor && (
        <AccountSetup
          account={setupFor}
          onCancel={() => setPage('accounts')}
          onDone={(a, started) => {
            pickAccount(a);
            if (started) setJob(started);
            setPage('chats');
          }}
        />
      )}

      {page === 'create' && (
        <Create
          key={pickedLink ?? 'blank'}
          startLink={pickedLink}
          checks={health?.checks ?? null}
          hypeByDefault={HYPE_NICHES.includes(account?.niche ?? '')}
          onSetup={() => setSetup(true)}
          onStarted={(j) => {
            setJob(j);
            setPage('job');
          }}
        />
      )}
      {page === 'job' && job?.batch && (
        <AutoPickRun
          job={job}
          onCancel={() => api.cancel().then(({ job }) => job && setJob(job))}
          onClips={() => setPage('clips')}
          onStreamers={() => setPage('streamers')}
        />
      )}
      {page === 'job' && job && !job.batch && (
        <Job
          job={job}
          onCancel={() => api.cancel().then(({ job }) => job && setJob(job))}
          onRestart={openCreate}
          onSetup={() => setSetup(true)}
          onForce={() => api.startLink(job.source, { ...job.options, force: true }).then(({ job }) => setJob(job))}
        />
      )}
      {page === 'streamers' && (
        <Streamers
          onPick={(url) => { setPickedLink(url); setPage('create'); }}
          onAutoPick={(s, range, count) => api.autoPick(s, range, count, AUTO_PICK_OPTIONS).then(({ job }) => { setJob(job); setPage('job'); })}
        />
      )}
      {/* Keyed by account: switching accounts loads that account's library and chats fresh. */}
      {page === 'clips' && <Clips key={account?.id} onCreate={openCreate} onJob={(j) => { setJob(j); setPage('job'); }}
        onAsk={(c) => { setChatFocus({ member: 'boss', clip: c.url, title: c.title, note: c.boss?.note }); setPage('chats'); }} />}
      {page === 'chats' && <Chats key={account?.id} focus={chatFocus} onFocused={() => setChatFocus(null)} onJob={setJob} />}

      {setup && <Setup checks={health?.checks ?? null} outputDir={health?.outputDir ?? ''} onRecheck={recheck} onClose={() => setSetup(false)} />}
    </div>
  );
}
