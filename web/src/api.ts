// Talks to server.js. Shapes mirror what it sends.

export type Ratio = '9:16_auto' | '9:16' | '9:16_wide' | '9:16_blur' | '9:16_gaming';
export type Options = {
  ratio: Ratio; quality: 720 | 1080; clips: 1 | 5 | 10; topic: string; hype: boolean;
  cutCaptions: boolean;   // trim off the streamer's own burned-in captions, when there are any
  editorCut: boolean;     // AI keeps the lines that matter, cuts between sentences, drops dead air
  speakerColors: boolean; // caption colour per person
  soundTags: boolean;     // *LAUGHS* / *SCREAMS* / *GASPS* in the quiet gaps
  title: boolean;         // AI-written TikTok title box on top
  force?: boolean;        // make a clip the viral check skipped
};
export type Stage = 'video' | 'transcript' | 'moments' | 'crop' | 'captions';

export type Clip = {
  url: string;
  file: string;
  thumb?: string;
  source?: string; // id into the sources map from /api/clips
  size?: number;
  createdAt?: number;
  start_seconds?: number;
  end_seconds?: number;
  virality_score?: number;
  hook?: string;
  text_preview?: string;
  title?: string;              // the TikTok title on it
  boss?: { status: BossStatus; note: string };
  post?: { id: string; status: PostStatus; postedAt: number | null }; // its spot in Jay's line
  rating?: { value: 'up' | 'down'; at: number };  // your 👍/👎: the scout and the boss learn from it
};
// The boss's call on a finished clip (a killed one never reaches your clips).
// kept: you chose to keep it ("Fix it anyway"); he fixed it but would have killed it.
export type BossStatus = 'approved' | 'needs_you' | 'unchecked' | 'killed' | 'kept';

export type Rejected = { start_seconds: number; end_seconds: number; virality_score: number; reason: string };

export type RunResult = {
  status: 'success' | 'no_clip' | 'error';
  clips: Clip[];
  rejected: Rejected[];
  best_rejected_score?: number;
  best_rejected_reason?: string;
  whole_clip?: boolean;   // a picked clip that failed the viral check (not a long video with no good moment)
  killed?: boolean;       // the boss watched the finished clip and killed it
  error?: string;
};

export type Job = {
  id: string;
  status: 'running' | 'done' | 'no_clip' | 'error' | 'canceled';
  stage: Stage;
  options: Options;
  source: string;
  clipsExpected: number | null;
  clipsDone: number;
  log: string[];
  startedAt: number;
  endedAt: number | null;
  error: string | null;
  result: RunResult | null;
  batch?: Batch;          // an auto-pick run: many clips, one job
};

// Auto-pick: a streamer's top clips, each viral-checked, only the ones that clear the bar made.
export type BatchStatus = 'waiting' | 'running' | 'made' | 'skipped' | 'killed' | 'unchecked' | 'failed' | 'made_before' | 'checked_before';
export type BatchItem = {
  url: string; title: string; views: number; thumb: string | null; duration: number | null; status: BatchStatus;
  score?: number; reason?: string; clip?: string; file?: string; boss?: BossStatus; streamer?: string;
};
// platform: null when an account's run mixes Twitch and Kick streamers.
export type Batch = { streamer: string; platform: Platform | null; streamers?: string[]; range: ClipRange; count: number; items: BatchItem[] };
export const AUTO_PICK_COUNTS = [5, 10, 20] as const;
// What an auto-pick makes the clips with: the same defaults as setup.
export const AUTO_PICK_OPTIONS: Options = {
  ratio: '9:16_auto', quality: 1080, clips: 1, topic: '', hype: false,
  cutCaptions: true, editorCut: true, speakerColors: true, soundTags: true, title: true,
};

// The crew (nxo_clip/modules/crew.js): one chat each, and each one answers.
export type CrewRole = 'boss' | 'scout' | 'editor' | 'writer' | 'poster';
export type CrewMember = { id: string; role: CrewRole; name: string; job: string; bear: 'boss' | 'pix' | 'cap' | 'dex' | 'flo' };
// A post in a member's chat: from you ('me') or from him (his id).
// ran: what the member started from his chat (done), or why it couldn't start (error).
export type ChatMessage = { id: string; from: string; text: string; at: number; clip?: string; ran?: { job: string; done?: string; error?: string } };
export type Thread = { messages: ChatMessage[]; read: number };
// threads: by crew id. typing: who's answering you. working: who's busy right now, on what, and
// how far the run is (0-1, null when there's no telling).
export type Working = { text: string; progress: number | null };
export type ChatState = {
  crew: CrewMember[]; rules: string; threads: Record<string, Thread>; typing: string[];
  working: Record<string, Working>;
};

// A member's desk (server.js deskOf): what he's doing, as pictures. Every role has steps (a picture
// per thing he did, oldest first); the rest is his own.
export type DeskStep = { label: string; url: string; at: number };
export type Desk = {
  role: CrewRole; working: Working | null; label: string | null; at: number | null; steps: DeskStep[];
  live?: { url: string; label: string };                                    // editor: face boxes as he frames
  title?: string | null; history?: { title: string; by: string | null }[];  // writer
  score?: number | null; verdict?: string | null;                           // scout (verdict: boss too)
  batch?: { title: string; thumb: string | null; views: number; status: BatchStatus; score: number | null; streamer: string | null }[] | null;
  video?: string | null; clipTitle?: string | null; outcome?: BossStatus | null; // boss
  notes?: { verdict: 'approve' | 'redo' | 'kill'; note: string; issues: { who: string; text: string }[] }[];
  screen?: boolean; blocked?: JayState['blocked']; who?: JayState['who'];     // poster
  next?: { caption: string; thumb: string }[]; last?: PostItem | null;
};

// Jay's line of clips going to TikTok (nxo_clip/modules/poster.js), per account.
export type PostStatus = 'queued' | 'posting' | 'posted' | 'failed';
export type PostItem = { id: string; file: string; caption: string; status: PostStatus; by: 'you' | 'auto'; addedAt: number; postedAt?: number; error?: string };
export type JayState = {
  handle: string | null;                 // the account's TikTok @, the only one he posts to
  settings: { auto: boolean; gap: number; perDay: number }; // gap: minutes between posts
  who: { signedIn: boolean; handle: string | null; at: number } | null; // the last sign-in check
  blocked: { reason: string; at: number } | null; // waiting on you (a sign-in or a TikTok check)
  nextAt: number | null; postedToday: number;
  busy: { id: string; step: string } | null;
  items: PostItem[];
};

export type Check = { id: string; name: string; tone: 'good' | 'warn' | 'bad'; detail: string; fix: string };

export type Account = {
  id: string; handle: string; name: string; niche: string; color: string; createdAt: number;
  tiktokName?: string | null; // display name TikTok reported when the account was added
  verified?: boolean;          // false when TikTok couldn't be reached to check it
  avatar?: string | null;      // TikTok profile photo saved when the account was added
  settings?: AccountSettings;  // set up the first time it's opened
  setupAt?: number;
  lastDailyRun?: string;       // 'YYYY-MM-DD'
};

// An account's own rules: whose clips, how picky, what the boss kills, when it runs by itself.
export type AccountStreamer = { platform: Platform; handle: string; name: string; avatar: string | null };
export type AccountSettings = {
  streamers: AccountStreamer[];
  range: ClipRange;
  count: 5 | 10 | 20;   // top clips checked per streamer, per run
  bar: number;          // score a clip needs, chat + AI after 3 checks (30-80)
  barScale?: number;    // 2: the bar on that scale (server.js readAccounts)
  rules: string;        // extra rules for the boss on this account
  daily: { on: boolean; time: string }; // 'HH:MM': the backup run, skipped on days they went live
  live: { on: boolean; budget: number }; // the live run: clips it may check per day
};

// The video, stream or upload a set of clips was cut from.
export type SourcePlatform = 'youtube' | 'twitch' | 'kick' | 'upload' | 'web';
export type ClipSource = {
  id: string; platform: SourcePlatform; url: string | null; title: string | null; channel: string | null; thumb: string | null;
  streamer?: string | null;   // Twitch/Kick: whose stream it is (channel is whoever cut the clip)
  clippedAt?: number | null;  // Twitch/Kick: when the clip was cut
  streamId?: string | null;   // Twitch/Kick: the broadcast it was cut from
  streamTitle?: string | null; // that broadcast's own title
  avatar?: string | null;     // the streamer's profile photo
};

export type Preview = { title: string; duration: number | null; thumb: string | null; channel?: string; site?: string };

export type Platform = 'twitch' | 'kick';
export type ClipRange = '24h' | '7d' | '30d';
export type Streamer = {
  platform: Platform; handle: string; name: string; avatar: string | null; url: string;
  followers?: number; verified?: boolean; // Kick only (suggestions: Twitch too)
  live?: boolean;
};
// The details card: everything public about a streamer.
export type StreamerInfo = {
  platform: Platform; handle: string; name: string; avatar: string | null; banner: string | null; bio: string;
  followers: number | null; verified: boolean; badge: string | null; joined: number | null; url: string;
  live: { title: string; viewers: number; game: string | null; since: number | null } | null;
  last: { title: string; game: string | null; at: number | null } | null;
};
export type StreamClip = { id: string; url: string; title: string; views: number; duration: number | null; thumb: string | null; createdAt: number | null };

// pipeline.js takes sources this short whole instead of hunting for a moment (ViralityScorer.MAX_DURATION).
export const WHOLE_CLIP_MAX = 90;

// The account picked at the start: every run says whose settings apply (its bar, the boss's extra rules).
let currentAccount = '';
export const setCurrentAccount = (id: string) => { currentAccount = id; };

const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Server said ${res.status}. Is node server.js running?`);
  return body as T;
}

export const api = {
  health: () => call<{ checks: Check[]; outputDir: string }>('/api/health'),

  preview: (url: string) => call<Preview>(`/api/preview?url=${encodeURIComponent(url)}`),
  accounts: () => call<{ accounts: Account[] }>('/api/accounts'),
  // input: a profile link, a share short link, or a @handle (the server works out the handle)
  lookupTikTok: (input: string) => call<{ handle: string; name: string; avatar: string | null }>(`/api/tiktok/lookup?input=${encodeURIComponent(input)}`),
  addAccount: (a: { handle: string; name: string; niche: string }) =>
    call<{ account: Account }>('/api/accounts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(a) }),
  deleteAccount: (id: string) => call<{ ok: true }>(`/api/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  streamerInfo: (platform: Platform, handle: string) => call<{ info: StreamerInfo }>(`/api/streamers/${platform}/${encodeURIComponent(handle)}/info`),
  relatedStreamers: (platform: Platform, handle: string) =>
    call<{ results: (Streamer & { why: string })[] }>(`/api/streamers/${platform}/${encodeURIComponent(handle)}/related`),
  suggestStreamers: (q: string) => call<{ results: Streamer[] }>(`/api/streamers/suggest?q=${encodeURIComponent(q)}`),
  lookupStreamer: (name: string) =>
    call<{ name: string; results: Streamer[]; unreachable: string[] }>(`/api/streamers/lookup?name=${encodeURIComponent(name)}`),
  streamerClips: (s: Streamer, range: ClipRange) =>
    call<{ clips: StreamClip[] }>(`/api/streamers/${s.platform}/${encodeURIComponent(s.handle)}/clips?range=${range}`),
  current: () => call<{ job: Job | null }>('/api/jobs/current'),
  // "Fix it anyway": make a clip you're keeping again, the boss fixing (not killing) it.
  // Your 👍/👎 on a clip (null takes it back).
  rateClip: (file: string, value: 'up' | 'down' | null) =>
    call<{ rating: Clip['rating'] | null }>(`/api/clips/${encodeURIComponent(file)}/rate`, json('POST', { value })),
  // Your call on a clip the boss left to you: post (to Jay's line) or trash (out, counts as 👎).
  decideClip: (file: string, action: 'post' | 'trash') => call<{ ok: true }>(`/api/clips/${encodeURIComponent(file)}/decide`, json('POST', { action })),
  fixClip: (file: string) => call<{ job: Job }>(`/api/clips/${encodeURIComponent(file)}/fix`, { method: 'POST' }),
  // Chats and the library are per account: the picked one's.
  chats: () => call<ChatState>(`/api/chats?account=${encodeURIComponent(currentAccount)}`),
  sendChat: (id: string, text: string) => call<{ ok: true }>(`/api/chats/${id}/messages?account=${encodeURIComponent(currentAccount)}`, json('POST', { text })),
  clearChat: (id: string) => call<{ ok: true }>(`/api/chats/${id}?account=${encodeURIComponent(currentAccount)}`, { method: 'DELETE' }),
  readChat: (id: string) => call<{ ok: true }>(`/api/chats/${id}/read?account=${encodeURIComponent(currentAccount)}`, { method: 'POST' }),
  desk: (id: string) => call<Desk>(`/api/desk/${id}?account=${encodeURIComponent(currentAccount)}`),
  // Jay's Chrome right now (a fresh picture each time t changes).
  jayScreen: (t: number) => `/api/jay/screen.jpg?account=${encodeURIComponent(currentAccount)}&t=${t}`,
  saveCrew: (id: string, change: { name?: string; rules?: string; bear?: CrewMember['bear'] }) =>
    call<{ crew: CrewMember[]; rules: string }>(`/api/crew/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change) }),
  autoPick: (s: Streamer, range: ClipRange, count: number, o: Options) =>
    call<{ job: Job }>('/api/autopick', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: s.platform, handle: s.handle, name: s.name, range, count, ...o, account: currentAccount }) }),
  saveAccountSettings: (id: string, settings: AccountSettings) =>
    call<{ account: Account }>(`/api/accounts/${id}/settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(settings) }),
  runAccount: (id: string) => call<{ job: Job }>(`/api/accounts/${id}/run`, { method: 'POST' }),
  startLink: (url: string, o: Options) =>
    call<{ job: Job }>('/api/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url, ...o, account: currentAccount }) }),
  startFile: (file: File, o: Options) => {
    const q = new URLSearchParams({ name: file.name, ratio: o.ratio, quality: String(o.quality), clips: String(o.clips), topic: o.topic, hype: String(o.hype), cutCaptions: String(o.cutCaptions),
      editorCut: String(o.editorCut), speakerColors: String(o.speakerColors), soundTags: String(o.soundTags), title: String(o.title), account: currentAccount });
    return call<{ job: Job }>(`/api/jobs/upload?${q}`, { method: 'POST', body: file });
  },
  cancel: () => call<{ job: Job | null }>('/api/jobs/current/cancel', { method: 'POST' }),
  jay: {
    get: () => call<JayState>(`/api/jay?account=${encodeURIComponent(currentAccount)}`),
    queue: (file: string) => call<JayState>(`/api/jay/queue?account=${encodeURIComponent(currentAccount)}`, json('POST', { file })),
    edit: (id: string, caption: string) => call<JayState>(`/api/jay/items/${id}?account=${encodeURIComponent(currentAccount)}`, json('PATCH', { caption })),
    remove: (id: string) => call<JayState>(`/api/jay/items/${id}?account=${encodeURIComponent(currentAccount)}`, { method: 'DELETE' }),
    retry: (id: string) => call<JayState>(`/api/jay/items/${id}/retry?account=${encodeURIComponent(currentAccount)}`, { method: 'POST' }),
    settings: (patch: Partial<JayState['settings']>) => call<JayState>(`/api/jay/settings?account=${encodeURIComponent(currentAccount)}`, json('PUT', patch)),
    show: () => call<JayState>(`/api/jay/show?account=${encodeURIComponent(currentAccount)}`, { method: 'POST' }),
    check: () => call<JayState>(`/api/jay/check?account=${encodeURIComponent(currentAccount)}`, { method: 'POST' }),
    postNow: () => call<JayState>(`/api/jay/post-now?account=${encodeURIComponent(currentAccount)}`, { method: 'POST' }),
    wake: () => call<JayState>(`/api/jay/wake?account=${encodeURIComponent(currentAccount)}`, { method: 'POST' }),
  },
  clips: () => call<{ clips: Clip[]; sources: Record<string, ClipSource>; lastRun: RunResult | null; outputDir: string }>(`/api/clips?account=${encodeURIComponent(currentAccount)}`),
};

/** 83.4 → "1:23" */
export function clock(seconds = 0) {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** 113207 → "113K" */
export function compact(n: number) {
  return new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n);
}

/** A past timestamp → "3h ago" */
export function ago(ms: number) {
  const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
  if (m < 60) return `${m}m ago`;
  if (m < 60 * 24) return `${Math.round(m / 60)}h ago`;
  return `${Math.round(m / 1440)}d ago`;
}

/** 134000 → "2m 14s" */
export function elapsed(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
}
