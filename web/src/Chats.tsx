import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api, type ChatState, type CrewMember, type Job, type Thread } from './api';
import { PlusIcon, SlashButton } from './ui/components';
import { Bear } from './Bears';
import { Desk } from './Desk';
import { NeedsBar } from './NeedsBar';
import './chats.css';

// Chats, laid out like the Automation app: the crew (nxo_clip/modules/crew.js) down the left, the
// picked member's desk in the middle (what he's doing, live), and your chat with him on the right.
// Each one posts his own work in his chat, @tags who's next, and answers when you text him.
// Per TikTok account; everything lives on the server.

const GAP = 60 * 60 * 1000; // a time stamp between messages more than an hour apart
const POLL_MS = 1500;

// The list's time: today shows the clock, this week the day, older the date.
function listTime(at: number) {
  if (!at) return '';
  const d = new Date(at);
  const days = Math.floor((new Date().setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / 864e5);
  if (days <= 0) return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  if (days === 1) return 'Yesterday';
  if (days < 7) return d.toLocaleDateString('en-US', { weekday: 'long' });
  return d.toLocaleDateString('en-CA');
}

// The stamp above a run of messages: "Today 12:10 AM", "Thursday 12:07 AM".
function stamp(at: number) {
  const time = new Date(at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  const day = listTime(at);
  return /AM|PM/.test(day) ? `Today ${time}` : `${day} ${time}`;
}

/** Name and, for the boss, his rules: his custom instructions for every check and every reply. */
function Info({ member, rules, onClose, onSaved }: { member: CrewMember; rules: string; onClose: () => void; onSaved: (s: Pick<ChatState, 'crew' | 'rules'>) => void }) {
  const [name, setName] = useState(member.name);
  const [text, setText] = useState(rules);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const boss = member.role === 'boss';

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      onSaved(await api.saveCrew(member.id, { name, ...(boss ? { rules: text } : {}) }));
      onClose();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <div className="chats-info-back" onClick={onClose}>
      <form className="card chats-info" onClick={(e) => e.stopPropagation()} onSubmit={save}>
        <div className="chats-info-head">
          <Bear bear={member.bear} size="l" />
          <div>
            <b>{member.name} <small>({member.role})</small></b>
            <p className="t-caption">{member.job}</p>
          </div>
        </div>
        <label className="chats-field">
          <span className="t-caption">Name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={30} />
        </label>
        {boss && (
          <label className="chats-field">
            <span className="t-caption">His rules. He follows them on every clip he checks and every text he sends. Clear it to go back to the default.</span>
            <textarea value={text} onChange={(e) => setText(e.target.value)} rows={10} maxLength={4000} />
          </label>
        )}
        {error && <p className="form-error">{error}</p>}
        <div className="chats-info-go">
          <SlashButton type="button" size="s" tone="dark" onClick={onClose}>Cancel</SlashButton>
          <SlashButton type="submit" size="s" disabled={busy}>{busy ? 'Saving…' : 'Save'}</SlashButton>
        </div>
      </form>
    </div>
  );
}

// @Name in a post, lit up when it's a crew member or you.
function Tagged({ text, names }: { text: string; names: Set<string> }) {
  const parts = text.split(/(@[\p{L}\p{N}_]+)/u);
  return <>{parts.map((p, i) => (p.startsWith('@') && names.has(p.slice(1).toLowerCase()) ? <b key={i} className="chats-tag">{p}</b> : p))}</>;
}

const ROLE: Record<string, string> = { boss: 'Boss', scout: 'Scout', editor: 'Editor', writer: 'Writer', poster: 'Poster' };
// The crew in the order the work moves: the boss first.
const ORDER = ['boss', 'scout', 'editor', 'writer', 'poster'];
const unreadIn = (t?: Thread) => (t ? t.messages.slice(t.read).filter((m) => m.from !== 'me').length : 0);
const PICKED = 'slayer-chat';

/** The gear in the chat's corner: chat settings (clear this member's chat). */
function ChatSettings({ member, count, onCleared }: { member: CrewMember; count: number; onCleared: () => void }) {
  const [open, setOpen] = useState(false);
  const [sure, setSure] = useState(false);
  const [error, setError] = useState('');
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => !box.current?.contains(e.target as Node) && (setOpen(false), setSure(false));
    const key = (e: KeyboardEvent) => e.key === 'Escape' && (setOpen(false), setSure(false));
    addEventListener('pointerdown', down);
    addEventListener('keydown', key);
    return () => { removeEventListener('pointerdown', down); removeEventListener('keydown', key); };
  }, [open]);
  async function clear() {
    try {
      await api.clearChat(member.id);
      setOpen(false);
      setSure(false);
      onCleared();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return (
    <div className="chats-gear" ref={box}>
      <button className="chats-gear-btn" aria-label="Chat settings" title="Chat settings" aria-expanded={open} onClick={() => { setOpen(!open); setSure(false); setError(''); }}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68 1.65 1.65 0 0 0 10 3.17V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
      </button>
      {open && (
        <div className="chats-gear-menu" role="menu">
          <div className="chats-gear-head">Chat settings</div>
          {!sure ? (
            <button className="chats-gear-item chats-gear-item--danger" role="menuitem" disabled={!count} onClick={() => setSure(true)}>
              Clear chat
              <small>{count ? `${count} message${count === 1 ? '' : 's'} with ${member.name}` : 'Nothing to clear'}</small>
            </button>
          ) : (
            <div className="chats-gear-sure">
              <span>Clear all {count} messages with {member.name}? Clips and the library stay. He forgets what was said.</span>
              <div>
                <button className="chats-gear-no" onClick={() => setSure(false)}>Cancel</button>
                <button className="chats-gear-yes" onClick={clear}>Clear chat</button>
              </div>
            </div>
          )}
          {error && <p className="chats-gear-error">{error}</p>}
        </div>
      )}
    </div>
  );
}

// A clip's "needs you" to open Chats on: the boss's message about it (found by the clip's /media URL).
// When that message is gone (a cleared chat), his note on the clip shows instead, pinned at the bottom.
export type ChatFocus = { member: string; clip: string; title?: string; note?: string };

export function Chats({ focus, onFocused, onJob }: { focus?: ChatFocus | null; onFocused?: () => void; onJob?: (job: Job) => void }) {
  const [state, setState] = useState<ChatState | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [pinned, setPinned] = useState<ChatFocus | null>(null);
  const [picked, setPicked] = useState(() => { try { return localStorage.getItem(PICKED) || 'boss'; } catch { return 'boss'; } });
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [info, setInfo] = useState<CrewMember | null>(null);
  const bottom = useRef<HTMLDivElement>(null);

  // Only a whole answer replaces what's on screen (a server mid-restart can send half of one).
  const refresh = useCallback(() => api.chats().then((s) => { if (s?.threads && s.crew && s.working && s.typing) setState(s); }, () => {}), []);
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, POLL_MS);
    return () => clearInterval(t);
  }, [refresh]);

  const crew = state?.crew ?? [];
  const members = useMemo(() => ORDER.map((r) => crew.find((m) => m.role === r)).filter(Boolean) as CrewMember[], [crew]);
  const me = members.find((m) => m.id === picked) ?? members[0];
  const thread = me ? state?.threads[me.id] : undefined;
  const messages = thread?.messages ?? [];
  const typing = !!me && !!state?.typing.includes(me.id);
  const names = useMemo(() => new Set(['you', ...crew.map((m) => m.name.toLowerCase())]), [crew]);
  const work = me ? state?.working[me.id] : undefined;

  function pick(id: string) {
    setPicked(id);
    setPinned(null);
    setDraft('');
    setError('');
    try { localStorage.setItem(PICKED, id); } catch { /* remembered for this visit only */ }
  }

  // Looking at his chat marks it read; new posts (and the dots) scroll into view.
  const unread = unreadIn(thread) > 0;
  useEffect(() => {
    if (unread && me) api.readChat(me.id).then(refresh, () => {});
  }, [unread, me, refresh]);
  useEffect(() => {
    if (!flash) bottom.current?.scrollIntoView({ block: 'end' });
  }, [messages.length, typing, me?.id, flash]);

  // Opened on a message: his chat, scrolled to it, lit up for a few seconds.
  useEffect(() => {
    if (!focus) return;
    if (picked !== focus.member) { pick(focus.member); return; }
    if (!state) return;
    const asks = (state.threads[focus.member]?.messages ?? []).filter((m) => m.clip === focus.clip && m.text.startsWith('⚠️'));
    const target = asks.at(-1);
    onFocused?.();
    if (!target) {
      setPinned(focus);
      setFlash('pinned');
      requestAnimationFrame(() => bottom.current?.scrollIntoView({ block: 'end' }));
      setTimeout(() => setFlash(null), 4000);
      return;
    }
    setFlash(target.id);
    requestAnimationFrame(() => document.getElementById(`msg-${target.id}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }));
    setTimeout(() => setFlash(null), 4000);
  }, [focus, picked, state]);

  async function send(e: FormEvent) {
    e.preventDefault();
    const text = draft.trim();
    if (!text || typing || !me) return;
    setDraft('');
    setError('');
    try {
      await api.sendChat(me.id, text);
      refresh();
    } catch (err) {
      setError((err as Error).message);
      setDraft(text);
    }
  }

  return (
    <main className="chats chats--desks">
      <aside className="chats-side">
        <div className="chats-list">
          <div className="chats-section">Crew</div>
          {members.map((m) => {
            const busy = state?.working[m.id];
            const t = state?.threads[m.id];
            const lastPost = t?.messages.at(-1);
            const count = unreadIn(t);
            return (
              <button key={m.id} className="chats-row chats-member" aria-current={m.id === me?.id} data-working={busy ? true : undefined} onClick={() => pick(m.id)}>
                <Bear bear={m.bear} size="m" busy={!!busy} />
                <span className="chats-row-text">
                  <span className="chats-row-top">
                    <b>{m.name} <small className="chats-role">({ROLE[m.role] ?? m.role})</small></b>
                    <small>{busy ? 'working' : listTime(lastPost?.at ?? 0)}</small>
                  </span>
                  <span className="chats-preview">{busy ? `${busy.text}…` : lastPost ? `${lastPost.from === 'me' ? 'You: ' : ''}${lastPost.text.split('\n')[0]}` : m.job}</span>
                </span>
                {count > 0 && m.id !== me?.id && <span className="chats-badge">{count}</span>}
              </button>
            );
          })}
        </div>
      </aside>

      {me && (
        <section className="desk-col">
          <header className="desk-head">
            <button className="desk-who" onClick={() => setInfo(me)} title={me.role === 'boss' ? 'Name and rules' : 'Name'}>
              <Bear bear={me.bear} size="l" busy={!!work} />
              <span>
                <b>{me.name} <small>· {ROLE[me.role] ?? me.role}</small></b>
                <span className="t-caption">{me.job}</span>
              </span>
            </button>
            <span className="desk-now" data-working={work ? true : undefined}>{work ? `Now: ${work.text}…` : 'Waiting for work'}</span>
          </header>
          <Desk member={me} crew={crew} />
        </section>
      )}

      {me && (
        <section className="chats-main chats-main--side">
          {/* iMessage's header: their face, and the name pill under it (tap for name and rules). */}
          <header className="chats-head chats-head--side">
            <ChatSettings member={me} count={messages.length} onCleared={refresh} />
            <button className="chats-head-btn" onClick={() => setInfo(me)} title={me.role === 'boss' ? 'Name and rules' : 'Name'}>
              <Bear bear={me.bear} size="m" busy={!!work} />
              <span className="chats-name">{me.name} <i aria-hidden="true">›</i></span>
            </button>
          </header>
          <NeedsBar onJob={onJob} />
          <div className="chats-thread">
            {messages.map((m, i) => {
              const prev = messages[i - 1];
              const next = messages[i + 1];
              const showStamp = !prev || m.at - prev.at > GAP;
              const mine = m.from === 'me';
              const tail = next ? next.from !== m.from || next.at - m.at > GAP : !(typing && !mine);
              return (
                <div key={m.id} className="chats-msg-wrap">
                  {showStamp && <div className="chats-stamp">{stamp(m.at)}</div>}
                  <div id={`msg-${m.id}`} className="chats-bubble" data-from={mine ? 'me' : 'them'} data-tail={tail || undefined} data-flash={flash === m.id || undefined}>
                    <Tagged text={m.text} names={names} />
                    {m.clip && <video className="chats-clip" src={m.clip} controls preload="metadata" playsInline />}
                  </div>
                  {m.ran && (
                    <div className="chats-ran" data-error={m.ran.error ? true : undefined}>
                      {m.ran.error ? `⚠︎ Couldn't: ${m.ran.error}` : `▶︎ ${m.ran.done}`}
                    </div>
                  )}
                </div>
              );
            })}
            {pinned && (
              <div className="chats-msg-wrap">
                <div className="chats-stamp">About this clip</div>
                <div className="chats-bubble" data-from="them" data-tail data-flash={flash === 'pinned' || undefined}>
                  ⚠️ <b className="chats-tag">@you</b>, need your call on {pinned.title ? `"${pinned.title}"` : 'this clip'}
                  {pinned.note && <>{'\n'}{pinned.note}</>}
                  <video className="chats-clip" src={pinned.clip} controls preload="metadata" playsInline />
                </div>
              </div>
            )}
            {typing && (
              <div className="chats-msg-wrap">
                <div className="chats-bubble chats-typing" data-from="them" data-tail aria-label={`${me.name} is typing`}>
                  <i /><i /><i />
                </div>
              </div>
            )}
            {state && !messages.length && !typing && (
              <div className="chats-empty t-caption">{me.name} posts his work here. Text him and he answers.</div>
            )}
            <div ref={bottom} />
          </div>

          {error && <p className="form-error chats-error">{error}</p>}
          <form className="chats-compose" onSubmit={send}>
            <button type="button" className="chats-plus" aria-label="Add"><PlusIcon /></button>
            <input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={`Message ${me.name}`} />
          </form>
        </section>
      )}

      {info && state && (
        <Info member={info} rules={state.rules} onClose={() => setInfo(null)} onSaved={(s) => setState({ ...state, ...s })} />
      )}
    </main>
  );
}
