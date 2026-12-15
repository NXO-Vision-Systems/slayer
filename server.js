/**
 * ============================================================
 *  SERVER — Slayer web app backend
 * ============================================================
 *
 * Runs pipeline.js exactly like bot_telegram.js does, one job at a time
 * (the pipeline reuses WORK_DIR/input.mp4, so two jobs would clobber each other).
 *
 * Usage:
 *   node server.js            → http://localhost:3000 (serves web/dist)
 *   cd web && npm run dev     → http://localhost:5190 (UI dev server, proxies here)
 */

require('dotenv').config();
const express = require('express');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync, execFile } = require('child_process');
const { promisify } = require('util');
const crypto = require('crypto');
const { z } = require('zod');
const brain = require('./nxo_clip/modules/brain'); // nothing connected: AI checks take their no-AI path
const { generateJSON } = brain;
const { reviewClips, cleanTitle, passes, POST_IT } = require('./nxo_clip/modules/clip_review');
const { crowdFor, cutShort, median } = require('./nxo_clip/modules/crowd');
const { readCrew, saveCrew } = require('./nxo_clip/modules/crew');
const openaiUsage = require('./nxo_clip/modules/openai_usage');
const { createPoster } = require('./nxo_clip/modules/poster');

const PORT = Number(process.env.PORT) || 3000;
const DOWNLOADS_DIR = path.join(os.homedir(), 'Downloads', 'SaaS_Slayer_Clips');
const RESULT_JSON = path.join(DOWNLOADS_DIR, 'result.json');
const WORK_DIR = process.env.WORK_DIR || path.join(os.tmpdir(), 'slayer');
const UPLOAD_DIR = path.join(WORK_DIR, 'uploads');
const WEB_DIST = path.join(__dirname, 'web', 'dist');
const FACE_WEIGHTS = path.join(__dirname, 'vendor_lightasd', 'model', 'faceDetector', 's3fd', 'sfd_face.pth');
const FACE_WEIGHTS_GDRIVE_ID = '1KafnHz7ccT-3IyddBsL5yi2xGtxAKypt'; // same file Light-ASD's S3FD fetches
const CLIP_INDEX = path.join(DOWNLOADS_DIR, '.slayer-clips.json');
// Each member's desk in Chats: the pictures the pipeline drops as it works (nxo_clip/modules/live.js),
// and whose run they're from (one run at a time, so one set).
const LIVE_DIR = path.join(WORK_DIR, 'live');
const LIVE_OWNER = path.join(LIVE_DIR, 'account.txt');
// The video or stream each clip came from, and its thumbnail, so My clips can group by source.
const SOURCE_INDEX = path.join(DOWNLOADS_DIR, '.slayer-sources.json');
const SOURCE_THUMB_DIR = path.join(DOWNLOADS_DIR, '.slayer-sources');
const CHECKED_INDEX = path.join(DOWNLOADS_DIR, '.slayer-checked.json');
const CHATS_FILE = path.join(DOWNLOADS_DIR, '.slayer-chats.json');
const ACCOUNTS_FILE = path.join(DOWNLOADS_DIR, '.slayer-accounts.json');
const THUMB_DIR = path.join(WORK_DIR, 'thumbs');

const RATIOS = ['9:16_auto', '9:16', '9:16_wide', '9:16_blur', '9:16_gaming'];
const CLIP_COUNTS = [1, 5, 10];

for (const dir of [DOWNLOADS_DIR, UPLOAD_DIR, THUMB_DIR]) fs.mkdirSync(dir, { recursive: true });

// ─── PYTHON ─────────────────────────────────────────────────
// pipeline.js defaults PYTHON_311 to a Windows path. On Mac/Linux, point it at
// whatever python is on PATH so yt-dlp and the reframe scripts can run.
function which(cmd) {
    const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { encoding: 'utf8' });
    return r.status === 0 ? r.stdout.split('\n')[0].trim() : null;
}
const PYTHON = process.env.PYTHON_311 || which('python3.11') || which('python3') || which('python');

// ─── SETUP CHECK ────────────────────────────────────────────
function run(cmd, args) {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 20000 });
    return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}`.trim() };
}

function healthChecks() {
    const ffmpeg = run('ffmpeg', ['-version']);
    const py = PYTHON ? run(PYTHON, ['--version']) : { ok: false, out: '' };
    const pyVersion = py.out.match(/(\d+)\.(\d+)/);
    const pyModern = pyVersion && (Number(pyVersion[1]) > 3 || Number(pyVersion[2]) >= 10);
    const ytdlp = PYTHON ? run(PYTHON, ['-c', 'import yt_dlp']) : { ok: false };
    const reframe = PYTHON ? run(PYTHON, ['-c', 'import torch, cv2, scenedetect']) : { ok: false };
    // autoframe also needs the S3FD face detector weights, which aren't in the repo.
    const faceWeights = fs.existsSync(FACE_WEIGHTS);

    return [
        {
            id: 'ffmpeg', name: 'FFmpeg', tone: ffmpeg.ok ? 'good' : 'bad',
            detail: ffmpeg.ok ? ffmpeg.out.split('\n')[0] : 'Not installed. Nothing can render without it.',
            fix: ffmpeg.ok ? '' : 'brew install ffmpeg',
        },
        {
            id: 'python', name: 'Python', tone: !py.ok ? 'bad' : pyModern ? 'good' : 'warn',
            detail: !py.ok ? 'Not found.' : `${py.out} at ${PYTHON}${pyModern ? '' : '. The reframe scripts were built on 3.11.'}`,
            fix: py.ok && pyModern ? '' : 'brew install python@3.11, then set PYTHON_311 in .env',
        },
        {
            id: 'ytdlp', name: 'YouTube downloader (yt-dlp)', tone: ytdlp.ok ? 'good' : 'bad',
            detail: ytdlp.ok ? 'Installed for this Python.' : 'Missing, so YouTube links fail. Uploads still work.',
            fix: ytdlp.ok ? '' : `${PYTHON || 'python3'} -m pip install -U yt-dlp`,
        },
        {
            id: 'reframe', name: 'Speaker tracking (torch, OpenCV)', tone: reframe.ok && faceWeights ? 'good' : 'warn',
            detail: !reframe.ok ? 'Missing, so clips fall back to a plain center crop.'
                : !faceWeights ? 'Face detector weights not downloaded, so clips fall back to a plain center crop.'
                : 'Auto-crop follows whoever is talking.',
            fix: !reframe.ok ? `${PYTHON || 'python3'} -m pip install torch torchvision opencv-python scenedetect python_speech_features scipy pandas gdown`
                : !faceWeights ? `${PYTHON} -m gdown ${FACE_WEIGHTS_GDRIVE_ID} -O "${FACE_WEIGHTS}"`
                : '',
        },
        {
            id: 'assembly', name: 'AssemblyAI key', tone: process.env.ASSEMBLY_AI_API_KEY ? 'good' : 'bad',
            detail: process.env.ASSEMBLY_AI_API_KEY ? 'Set. Used for transcripts.' : 'Missing from .env. Transcripts will fail.',
            fix: process.env.ASSEMBLY_AI_API_KEY ? '' : 'Add ASSEMBLY_AI_API_KEY to .env',
        },
        {
            id: 'brain', name: 'AI brain (Antigravity CLI)', tone: brain.KEY ? 'good' : 'bad',
            detail: brain.KEY ? 'Installed. Picks moments and checks clips.' : 'Not installed, so long videos make no clips and nothing gets a viral check.',
            fix: brain.KEY ? '' : 'Install the Antigravity CLI to ~/.local/bin/agy (or set SLAYER_AGY in .env), then sign in once',
        },
        {
            id: 'openai', name: 'OpenAI key', tone: process.env.OPENAI_API_KEY ? 'good' : 'warn',
            detail: process.env.OPENAI_API_KEY ? 'Set. Only used for Hype edits.' : 'Missing, so Hype edits are off. Clips still work.',
            fix: process.env.OPENAI_API_KEY ? '' : 'Add OPENAI_API_KEY to .env',
        },
    ];
}

// ─── JOB STATE ──────────────────────────────────────────────
// Stage names match the steps in web/src/Job.tsx.
const STAGE_RULES = [
    [/Downloading video|LOCAL VIDEO MODE|YOUTUBE MODE|Smart extend: grabbing/, 'video'],
    [/Transcribing audio/, 'transcript'],
    [/Transcription complete|\[BRAIN|Viral check/, 'moments'],
    [/Stream captions|Editor cut|AutoFrame|Auto layout|Full shot \+ blur|Blurred Fill|Gaming Adaptive|Skipping crop/, 'crop'],
    [/Hype edit|Speaker colours|Sound tags|TikTok title|Generating ASS captions|Burning captions/, 'captions'],
];

// Which crew member a log line means is working, and what on (the line under his name in Chats).
const CREW_RULES = [
    [/Downloading video|LOCAL VIDEO MODE|YOUTUBE MODE|clip footage/, 'scout', 'Grabbing the clip'],
    [/Smart extend: grabbing/, 'scout', 'Grabbing the stream around the clip'],
    [/Got \d+s of stream/, 'scout', 'Finding where the moment really starts and ends'],
    [/Transcribing audio/, 'scout', 'Listening to every word'],
    [/Viral check/, 'scout', 'Watching it for the viral check'],
    [/\[BRAIN/, 'scout', 'Hunting for the best moments'],
    [/Stream captions|Editor cut|recutting/, 'editor', 'Cutting the clip'],
    [/Auto layout|AutoFrame|Full shot \+ blur|Gaming Adaptive|Blurred Fill/, 'editor', 'Framing the shot'],
    [/Speaker colours|Sound tags|Generating ASS captions|Burning captions/, 'editor', 'Burning in the captions'],
    [/TikTok title|title rewrite/, 'writer', 'Writing the title'],
    [/Boss check/, 'boss', 'Watching the finished clip'],
];
const STAGE_ORDER = ['video', 'transcript', 'moments', 'crop', 'captions'];

let job = null;
let child = null;

function newJob(options, sourceLabel) {
    return {
        id: Date.now().toString(36),
        status: 'running',
        stage: 'video',
        options,
        source: sourceLabel,
        clipsExpected: null,
        clipsDone: 0,
        log: [],
        startedAt: Date.now(),
        endedAt: null,
        error: null,
        result: null,
    };
}

function onPipelineLine(line) {
    const clean = line.replace(/\s+$/, '');
    if (!clean.trim()) return;
    job.log.push(clean);
    if (job.log.length > 200) job.log.shift();

    for (const [re, stage] of STAGE_RULES) if (re.test(clean)) job.stage = stage;
    for (const [re, who, text] of CREW_RULES) if (re.test(clean)) job.crew = { who, text };
    const approved = clean.match(/Returning (\d+) approved/);
    if (approved) job.clipsExpected = Math.min(Number(approved[1]), job.options.clips);
    if (/Video rendered/.test(clean)) job.clipsDone++;
}

function readResult() {
    try { return JSON.parse(fs.readFileSync(RESULT_JSON, 'utf8')); } catch (_) { return null; }
}

function mediaUrl(file) {
    return `/media/${encodeURIComponent(path.basename(file))}`;
}

// The scorer's notes read "[STORY HOOK [story strategy for x]] The real reason. | Niche: … | 4D Breakdown: …".
// People only need the real reason.
function cleanNote(note) {
    return String(note || '')
        .replace(/^\s*\[[^\[\]]*(?:\[[^\]]*\][^\[\]]*)*\]\s*/, '')
        .split(' | ')[0]
        .trim();
}

// The pipeline writes absolute paths; the browser only gets /media URLs.
function publicResult(result) {
    if (!result) return null;
    const clips = result.clips?.length ? result.clips : [result.clip].filter(Boolean);
    return {
        status: result.status,
        clips: clips.map((file, i) => {
            const segment = result.segments?.[i] || {};
            return { url: mediaUrl(file), file: path.basename(file), ...segment, hook: cleanNote(segment.hook) };
        }),
        rejected: (result.rejected_segments || []).map(s => ({
            start_seconds: s.start_time, end_seconds: s.end_time, virality_score: s.virality_score || 0, reason: cleanNote(s.hook_explanation),
        })),
        best_rejected_score: result.best_rejected_score,
        best_rejected_reason: cleanNote(result.best_rejected_reason),
        whole_clip: result.whole_clip || false,
        unchecked: result.unchecked || false,
        killed: result.killed || false,
        killed_rounds: (result.killed_segments || []).flatMap(k => k.boss?.rounds || []),
        killed_title: result.killed_segments?.[0]?.boss?.title || null, // the title it had when it was killed
        error: result.error,
    };
}

// result.json is wiped at the start of every run, so each clip's hook and score also live here.
function readClipIndex() {
    try { return JSON.parse(fs.readFileSync(CLIP_INDEX, 'utf8')); } catch (_) { return {}; }
}

// The creator's 👍/👎 on an account's clips, for the scout's viral check and the boss (the newest
// few of each): what this account actually wants, in their own ratings.
const TASTE_EACH = 8;
function tasteFor(account) {
    const rated = Object.values(readClipIndex()).filter(c => c.account === account && c.rating?.value)
        .sort((a, b) => b.rating.at - a.rating.at);
    const line = c => `- ${c.title ? `"${c.title}"` : 'a clip'}${c.hook ? `: ${String(c.hook).slice(0, 160)}` : ''}`;
    const up = rated.filter(c => c.rating.value === 'up').slice(0, TASTE_EACH).map(line);
    const down = rated.filter(c => c.rating.value === 'down').slice(0, TASTE_EACH).map(line);
    return [up.length && `They LIKED:\n${up.join('\n')}`, down.length && `They HATED:\n${down.join('\n')}`].filter(Boolean).join('\n');
}

function rememberClips(result, sourceId, account) {
    if (!result?.clips?.length) return;
    const index = readClipIndex();
    const before = JSON.stringify(index);
    for (const c of result.clips) {
        const { start_seconds, end_seconds, virality_score, hook, text_preview, title } = c;
        const source = sourceId || index[c.file]?.source; // a later call without a source keeps the one saved
        const boss = c.boss ? { status: c.boss.status, note: c.boss.note } : index[c.file]?.boss;
        const owner = account || index[c.file]?.account; // whose library it's in
        const rating = index[c.file]?.rating;             // your 👍/👎 stays
        index[c.file] = { start_seconds, end_seconds, virality_score, hook, text_preview, ...(title ? { title } : {}), ...(boss ? { boss } : {}), ...(source ? { source } : {}), ...(owner ? { account: owner } : {}), ...(rating ? { rating } : {}) };
    }
    if (JSON.stringify(index) !== before) fs.writeFileSync(CLIP_INDEX, JSON.stringify(index, null, 2));
}

function readSourceIndex() {
    try { return JSON.parse(fs.readFileSync(SOURCE_INDEX, 'utf8')); } catch (_) { return {}; }
}

// Which site a link is from, plus a stable id so every clip from one video lands in one group
// (youtu.be/X, watch?v=X and /shorts/X are the same video).
function sourceOf(url) {
    let u;
    try { u = new URL(url); } catch (_) { return null; }
    const host = u.hostname.replace(/^(www|m)\./, '');
    let platform = 'web';
    let key = `${host}${u.pathname}`.replace(/\/$/, '');
    if (host === 'youtu.be' || host.endsWith('youtube.com')) {
        platform = 'youtube';
        const id = host === 'youtu.be' ? u.pathname.slice(1) : u.searchParams.get('v') || u.pathname.match(/\/(?:shorts|live|embed)\/([^/?]+)/)?.[1];
        if (id) key = `youtube:${id}`;
    } else if (host.endsWith('twitch.tv')) platform = 'twitch';
    else if (host.endsWith('kick.com')) platform = 'kick';
    return { id: crypto.createHash('sha1').update(key).digest('hex').slice(0, 12), platform, url };
}

// The streamer a Twitch/Kick clip link belongs to: twitch.tv/<name>/clip/…, kick.com/<name>/clips/…
function streamerOf(url) {
    const m = String(url || '').match(/(?:twitch\.tv|kick\.com)\/([^/?#]+)\/clips?\//i);
    return m ? m[1] : null;
}

// The stream a Twitch/Kick clip was cut from: its id (so the library groups clips by the real
// broadcast), its title ("RETURNING TO JAPAN W/ RAY🇯🇵") and the streamer's name and photo.
// Twitch: its public GraphQL with the web player's client id (the same one yt-dlp uses).
// Kick: the clip, then the stream's VOD. Cached per link.
const TWITCH_WEB_CLIENT = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const streamInfos = new Map();
function streamInfo(url) {
    if (!streamInfos.has(url)) streamInfos.set(url, fetchStreamInfo(url).catch((e) => { streamInfos.delete(url); throw e; }));
    return streamInfos.get(url);
}
// "5 hours ago", "3 days ago"
function hoursAgo(at) {
    const h = Math.max(1, Math.round((Date.now() - at) / 3600000));
    return h < 48 ? `${h} hour${h === 1 ? '' : 's'} ago` : `${Math.round(h / 24)} days ago`;
}

// Kick writes times as "2026-10-24 17:15:43" (UTC) or with an offset.
const kickTime = t => (t ? Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t.replace(' ', 'T') : `${t.replace(' ', 'T')}Z`) || null : null);

async function fetchStreamInfo(url) {
    const twitch = String(url).match(/twitch\.tv\/[^/]+\/clip\/([\w-]+)|clips\.twitch\.tv\/([\w-]+)/i);
    if (twitch) {
        const slug = twitch[1] || twitch[2];
        const r = await fetch('https://gql.twitch.tv/gql', {
            method: 'POST', headers: { 'Client-ID': TWITCH_WEB_CLIENT, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10000),
            body: JSON.stringify({ query: `{ clip(slug: ${JSON.stringify(slug)}) { createdAt broadcaster { displayName profileImageURL(width: 150) } broadcast { id title } video { id title createdAt lengthSeconds } } }` }),
        });
        const c = (await r.json())?.data?.clip;
        if (!c) return null;
        return {
            streamId: c.broadcast?.id ? `twitch:${c.broadcast.id}` : c.video?.id ? `twitch-vod:${c.video.id}` : null,
            streamTitle: c.video?.title || c.broadcast?.title || null,
            streamer: c.broadcaster?.displayName || null, avatar: c.broadcaster?.profileImageURL || null,
            clippedAt: Date.parse(c.createdAt) || null,
            // No VOD means it was clipped live, so the stream was on when the clip was made.
            streamStart: Date.parse(c.video?.createdAt) || null,
            streamEnd: c.video?.createdAt ? Date.parse(c.video.createdAt) + (c.video.lengthSeconds || 0) * 1000 : Date.parse(c.createdAt) || null,
        };
    }
    const kick = String(url).match(/kick\.com\/[^/]+\/clips\/(clip_\w+)/i);
    if (kick) {
        const get = u => fetch(u, { headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' }, signal: AbortSignal.timeout(10000) }).then(r => r.ok ? r.json() : null);
        const c = (await get(`https://kick.com/api/v2/clips/${kick[1]}`))?.clip;
        if (!c) return null;
        const live = c.vod?.id ? (await get(`https://kick.com/api/v1/video/${c.vod.id}`).catch(() => null))?.livestream : null;
        return {
            streamId: c.livestream_id ? `kick:${c.livestream_id}` : null,
            streamTitle: live?.session_title || null,
            streamer: live?.channel?.user?.username || c.channel?.username || null,
            avatar: live?.channel?.user?.profilepic || null,
            clippedAt: Date.parse(c.created_at) || null,
            streamStart: kickTime(live?.start_time),
            streamEnd: kickTime(live?.start_time) && live?.duration ? kickTime(live.start_time) + live.duration : Date.parse(c.created_at) || null,
        };
    }
    return null;
}

// Clips saved before Slayer kept their stream: look each one up once, in the background, so
// the library can put it in its stream.
async function backfillSources() {
    const missing = Object.values(readSourceIndex()).filter(s => (s.platform === 'twitch' || s.platform === 'kick') && !s.streamId && s.url);
    for (const s of missing) {
        const info = await streamInfo(s.url).catch(() => null);
        if (!info) continue;
        const index = readSourceIndex();
        index[s.id] = { ...index[s.id], ...Object.fromEntries(Object.entries(info).filter(([, v]) => v != null)) };
        fs.writeFileSync(SOURCE_INDEX, JSON.stringify(index, null, 2));
    }
}

// Saves the source's title and thumbnail once; later runs on the same video reuse them.
async function rememberSource(src, preview) {
    const index = readSourceIndex();
    const saved = index[src.id] || {};
    let thumb = saved.thumb || null;
    if (!thumb && preview?.thumb) {
        fs.mkdirSync(SOURCE_THUMB_DIR, { recursive: true });
        const out = path.join(SOURCE_THUMB_DIR, `${src.id}.jpg`);
        try {
            await execFileP('ffmpeg', ['-v', 'error', '-y', '-i', preview.thumb, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '3', out], { timeout: 30000 });
            thumb = path.basename(out);
        } catch (_) { } // no thumbnail: the UI falls back to a frame from the best clip
    }
    index[src.id] = {
        ...saved, id: src.id, platform: src.platform, url: src.url,
        title: preview?.title || saved.title || src.title || null,
        channel: preview?.channel || saved.channel || null,
        streamer: preview?.streamer || saved.streamer || streamerOf(src.url),
        clippedAt: preview?.at || saved.clippedAt || null,
        ...(saved.streamId ? {} : Object.fromEntries(Object.entries(await streamInfo(src.url).catch(() => null) || {}).filter(([, v]) => v != null))),
        thumb, createdAt: saved.createdAt || Date.now(),
    };
    fs.writeFileSync(SOURCE_INDEX, JSON.stringify(index, null, 2));
}

// A still from 30% into the clip: past the wide opening shot, onto the speaker.
const execFileP = promisify(execFile);
const thumbJobs = new Map();

async function makeThumb(src, out) {
    if (fs.existsSync(out)) return;
    const { stdout } = await execFileP('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', src]);
    const at = ((Number(stdout) || 0) * 0.3).toFixed(2);
    const tmp = `${out}.tmp.jpg`;
    await execFileP('ffmpeg', ['-v', 'error', '-y', '-ss', at, '-i', src, '-frames:v', '1', '-vf', 'scale=360:-2', '-q:v', '4', tmp]);
    fs.renameSync(tmp, out);
}

function thumbUrl(file, mtimeMs) {
    return `/api/clips/${encodeURIComponent(file)}/thumb.jpg?v=${Math.round(mtimeMs)}`;
}

// Runs pipeline.js once for `current` (the job its log lines go to) and resolves with
// { code, result, error } when it exits. Saves the clips it made and their source.
function runPipeline(current, sourceArgs, options, sourceLabel, sourceTitle = '', extraArgs = []) {
    try { fs.unlinkSync(RESULT_JSON); } catch (_) { } // a crash must not show the last run's clips

    // Read the source's title and thumbnail while the pipeline runs, ready to save with its clips.
    const local = sourceArgs[0] === '--local';
    const src = local
        ? { id: crypto.createHash('sha1').update(`upload:${sourceLabel}`).digest('hex').slice(0, 12), platform: 'upload', url: null, title: sourceLabel }
        : sourceOf(sourceArgs[0]);
    const sourcePreview = local || !src ? Promise.resolve(null) : getPreview(src.url).catch(() => null);

    const args = [path.join(__dirname, 'pipeline.js'), ...sourceArgs,
        '--template', 'tiktok', '--ratio', options.ratio, '--quality', String(options.quality),
        '--remove-silence', '--clips', String(options.clips), ...extraArgs];
    if (options.topic) args.push('--topic', options.topic);
    if (options.hype) args.push('--hype');
    if (options.cutCaptions) args.push('--cut-stream-captions');
    if (options.speakerColors) args.push('--speaker-colors');
    if (options.editorCut) args.push('--editor-cut');
    if (options.soundTags) args.push('--sound-tags');
    if (options.title) args.push('--title', ...(sourceTitle ? ['--source-title', sourceTitle] : []));
    if (options.force) args.push('--force');
    const acct = readAccounts().find(a => a.id === options.account)?.settings;
    if (acct) args.push('--bar', String(acct.bar), ...(acct.rules ? ['--account-rules', acct.rules] : []));
    const taste = tasteFor(options.account || '');
    if (taste) {
        const file = path.join(WORK_DIR, 'taste.txt');
        fs.mkdirSync(WORK_DIR, { recursive: true });
        fs.writeFileSync(file, taste);
        args.push('--taste-file', file);
    }

    fs.mkdirSync(LIVE_DIR, { recursive: true });
    fs.writeFileSync(LIVE_OWNER, options.account || '');
    child = spawn(process.execPath, args, {
        cwd: __dirname,
        env: { ...process.env, ...(PYTHON ? { PYTHON_311: PYTHON } : {}), PYTHONUTF8: '1', SLAYER_LIVE_DIR: LIVE_DIR },
        stdio: ['ignore', 'pipe', 'pipe'],
    });

    let buffer = '';
    const onData = (data) => {
        process.stdout.write('[Pipeline] ' + data);
        buffer += data.toString();
        const lines = buffer.split(/\r?\n|\r/);
        buffer = lines.pop();
        if (job === current) lines.forEach(onPipelineLine);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);

    // Same budget as the Telegram bot: each extra clip is another CPU reframe.
    const timeoutMinutes = Math.min(45, Math.max(20, 15 + options.clips * 3));
    const timer = setTimeout(() => {
        current.error = `Timed out after ${timeoutMinutes} minutes.`;
        child?.kill('SIGTERM');
    }, timeoutMinutes * 60 * 1000);

    const proc = child;
    return new Promise((resolve) => {
        // 'close' can still fire after 'error'; by then an auto-pick may have started the next clip.
        let settled = false;
        proc.on('close', (code) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            child = null;
            if (buffer && job === current) onPipelineLine(buffer);
            if (local) fs.rm(sourceArgs[1], { force: true }, () => { });
            if (current.status === 'canceled') return resolve({ code, result: null });

            const result = publicResult(readResult());
            rememberClips(result, src?.id, options.account);
            if (src && result?.clips?.length) {
                sourcePreview.then((preview) => rememberSource(src, preview))
                    .catch((e) => console.error(`Could not save the clip source: ${e.message}`));
            }
            if (src && result?.status === 'no_clip' && result.whole_clip && !result.unchecked) {
                rememberCheck(src.id, result.best_rejected_score, result.best_rejected_reason);
            }
            resolve({ code, result });
        });
        proc.on('error', (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            child = null;
            resolve({ code: -1, result: null, error: err.message });
        });
    });
}

function startPipeline(sourceArgs, options, sourceLabel, sourceTitle = '', extraArgs = []) {
    job = newJob(options, sourceLabel);
    const current = job;
    runPipeline(current, sourceArgs, options, sourceLabel, sourceTitle, extraArgs).then(({ code, result, error }) => {
        current.endedAt = Date.now();
        if (current.status === 'canceled') return;
        current.result = result;
        postCrewNews(result, sourceTitle || sourceLabel, { account: options.account });
        if (code === 0 && result?.status === 'success') current.status = 'done';
        else if (code === 0 && result?.status === 'no_clip') current.status = 'no_clip';
        else {
            current.status = 'error';
            current.error = error || current.error || result?.error || current.log.filter(l => /error|failed|❌/i.test(l)).pop() || `Pipeline exited with code ${code}.`;
        }
    });
}

// What the viral check said about clips it skipped, by source id, so auto-pick doesn't
// spend a Gemini request on the same clip every day. A clip doesn't change.
function readChecked() {
    try { return JSON.parse(fs.readFileSync(CHECKED_INDEX, 'utf8')); } catch (_) { return {}; }
}

function rememberCheck(sourceId, score, reason) {
    const index = readChecked();
    index[sourceId] = { score, reason, at: Date.now() };
    fs.writeFileSync(CHECKED_INDEX, JSON.stringify(index, null, 2));
}

// Source ids that still have a clip in the output folder.
function madeSourceIds() {
    return new Set(Object.entries(readClipIndex())
        .filter(([file, c]) => c.source && fs.existsSync(path.join(DOWNLOADS_DIR, file)))
        .map(([, c]) => c.source));
}

// ─── CHATS ──────────────────────────────────────────────────
// A chat with each crew member (nxo_clip/modules/crew.js), per TikTok account, like the Automation
// app: each one posts what he did (and @tags who's next) in his own chat, and answers when you text
// him (Gemini, the same brain that watches the clips). The crew is the same for every account, the
// work they talk about isn't.
//   .slayer-chats.json   { accounts: { <account id>: { threads: { <crew id>: { messages: [{ id, from: 'me' | <crew id>, text, at, clip? }], read } } } } }
// Older shapes are split into threads the first time they're read: one group chat
// ({ group: { messages, read } }, where the boss answered you) and, before that, a chat each
// ({ <crew id>: { messages: [{ from: 'me' | 'them' }] } }).
const MAX_CHAT_MESSAGES = 300;
const typing = new Set(); // '<account id>:<crew id>' answering right now (the dots)

function readAllChats() {
    try { return JSON.parse(fs.readFileSync(CHATS_FILE, 'utf8')); } catch (_) { return { accounts: {} }; }
}

function readChats(account) {
    const chats = readAllChats().accounts?.[account || ''] || {};
    if (chats.threads) return chats;
    const threads = {};
    const put = (id, m, read) => {
        const t = threads[id] || (threads[id] = { messages: [], read: 0 });
        t.messages.push(m);
        if (read) t.read++;
    };
    if (chats.group) chats.group.messages.forEach((m, i) => put(m.from === 'me' ? m.to || 'boss' : m.from, m, i < chats.group.read));
    else for (const [id, chat] of Object.entries(chats)) for (const m of chat.messages || []) put(id, { ...m, from: m.from === 'me' ? 'me' : id }, true);
    return { threads };
}
const thread = (account, id) => readChats(account).threads[id] || { messages: [], read: 0 };

function writeChats(account, chats) {
    const all = readAllChats();
    all.accounts = { ...all.accounts, [account || '']: chats };
    fs.writeFileSync(CHATS_FILE, JSON.stringify(all, null, 2));
}

// A post in a member's chat: from you ('me') or from him (from 'them').
function addMessage(account, crewId, from, text, extra = {}) {
    const { threads } = readChats(account);
    const t = threads[crewId] || { messages: [], read: 0 };
    t.messages = [...t.messages, { id: crypto.randomBytes(5).toString('hex'), from: from === 'me' ? 'me' : crewId, text, at: Date.now(), ...extra }].slice(-MAX_CHAT_MESSAGES);
    if (from === 'me') t.read = t.messages.length;
    writeChats(account, { threads: { ...threads, [crewId]: t } });
}

// Before chats and clips were per account they were one pile: it all belonged to the first
// account. Runs on start; does nothing once everything has an owner.
function moveToAccounts() {
    const first = readAccounts().filter(a => a.settings || a.createdAt).sort((a, b) => a.createdAt - b.createdAt)[0];
    if (!first) return;
    let raw = {};
    try { raw = JSON.parse(fs.readFileSync(CHATS_FILE, 'utf8')); } catch (_) { }
    if (!raw.accounts && Object.keys(raw).length) {
        // Messages from Slayer's own test runs aren't anyone's history.
        for (const chat of Object.values(raw)) chat.messages = (chat.messages || []).filter(m => !/LiveTest/.test(m.text));
        fs.writeFileSync(CHATS_FILE, JSON.stringify({ accounts: { [first.id]: raw } }, null, 2));
    }
    const index = readClipIndex();
    const orphans = Object.values(index).filter(c => !c.account);
    if (orphans.length) {
        for (const c of orphans) c.account = first.id;
        fs.writeFileSync(CLIP_INDEX, JSON.stringify(index, null, 2));
    }
}

const quoted = t => `"${String(t).replace(/\s+/g, ' ').trim()}"`;
// One readable line out of an AI's paragraph: its first sentence, cut short at a word.
function brief(text, max = 110) {
    const first = String(text || '').replace(/\s+/g, ' ').trim().match(/^.*?[.!?](\s|$)/)?.[0].trim() || String(text || '').trim();
    return first.length <= max ? first : `${first.slice(0, max).replace(/\s+\S*$/, '')}…`;
}
// Why something was sent back, in a few words (the boss's short version; older checks had none).
const why = issue => brief(issue.short || issue.problem, 70).replace(/\.$/, '');

// What happened to a clip, told as the handoffs it went through, each in his own chat: the editor cuts it
// and tags the boss; the boss sends it back to whoever has to fix something (tagged, with why in
// a few words); they fix it and tag him back; he approves it, kills it, or tags you. what: the
// clip's own title or link.
function postCrewNews(result, what, { scoutSkips = true, account = '' } = {}) {
    if (!result) return;
    const crew = readCrew(DOWNLOADS_DIR);
    const at = role => `@${crew.byRole[role].name}`;
    const say = (role, text, extra) => addMessage(account, role, 'them', text, extra);
    // Each post names the clip by the title it had at that point (the writer may change it).
    const story = (rounds, name) => {
        let now = rounds?.find(r => r.writer)?.writer.before ? quoted(rounds.find(r => r.writer).writer.before) : name;
        say('editor', `✂️ Cut ${now}. ${at('boss')}, it's yours.`);
        for (const r of rounds || []) {
            const asks = [r.writer && `${at('writer')} ${r.writer.issues.map(why).join(', ')}`, r.editor && `${at('editor')} ${r.editor.issues.map(why).join(', ')}`].filter(Boolean);
            say('boss', `↩️ Sending ${now} back.\n${asks.join('\n')}`);
            if (r.writer) now = quoted(r.writer.after);
            if (r.writer) say('writer', `✍️ New title, ${at('boss')}:\n${quoted(r.writer.after)}\n(was ${quoted(r.writer.before)})`);
            if (r.editor) say('editor', `✂️ Recut it, ${at('boss')}.`);
        }
    };
    // A killed clip was still cut and checked: its handoffs come first.
    // A clip is named by its title; a link is no name ("that clip" reads better than a Twitch URL).
    const named = /^https?:\/\//.test(String(what)) ? 'that clip' : quoted(what);
    const killedName = result.killed_title ? quoted(result.killed_title) : named;
    if (result.status === 'no_clip' && result.killed) story(result.killed_rounds, killedName);
    for (const c of result.clips || []) {
        const name = c.title ? quoted(c.title) : named;
        story(c.boss?.rounds, name);
        const status = c.boss?.status;
        if (status === 'approved') say('boss', `✅ Approved ${name} · ${c.virality_score}/100\n${brief(c.boss.note, 160)}`, { clip: c.url });
        if (status === 'approved' && jay.isAuto(account)) {
            jay.add(account, c.file, captionFor(c.file), 'auto');
            say('poster', `📥 Got ${name}, ${at('boss')}. It's in line for TikTok.`);
        }
        else if (status === 'needs_you') say('boss', `⚠️ @you, need your call on ${name}\n${brief(c.boss.note)}${c.boss.issues?.length ? `\n${c.boss.issues.map(i => `• ${crew.byRole[i.who]?.name}: ${why(i)}`).join('\n')}` : ''}`, { clip: c.url });
        else if (status === 'kept') say('boss', `📌 Kept ${name} on your call\n${brief(c.boss.note, 160)}`, { clip: c.url });
        else if (status === 'unchecked') say('boss', `👀 Couldn't watch ${name}. No AI is connected, so it's in the library unchecked.`, { clip: c.url });
    }
    if (result.status === 'no_clip' && result.killed) {
        say('boss', `❌ Killed ${killedName}\n${brief(result.best_rejected_reason)}`);
    } else if (result.status === 'no_clip' && result.whole_clip && scoutSkips) {
        say('scout', result.unchecked
            ? `👀 Couldn't check ${named}. No AI is connected.`
            : `🗑️ Skipped ${named} · ${result.best_rejected_score}/100\n${brief(result.best_rejected_reason)}`);
    }
}

// Each member can do his own job from his chat, like the Automation app's crew: he says what he's
// starting in one line and sets action.job; Slayer starts it, or he says why it couldn't. Anything
// outside his job, he names who to ask. The boss runs the crew: he can start any of them.
//   clip      (scout) a streamer's top community clips, checked, the best made until there are N
//   stop      (boss) stop the run going now
//   recut     (editor) make a clip again, fixing instead of killing ("Fix it anyway")
//   retitle   (writer) a new title for a clip (it goes in the TikTok caption)
//   post      (poster) put a clip in line for TikTok;  post_now: the next one now;  auto: auto-post on/off
const JOBS = {
    boss: ['clip', 'stop', 'recut', 'retitle', 'post', 'post_now', 'auto'],
    scout: ['clip'], editor: ['recut'], writer: ['retitle'], poster: ['post', 'post_now', 'auto'],
};
const JOB_LINES = {
    clip: 'clip: get clips made. streamer (one of the account\'s streamers), clips (how many to make, 1-10), range ("24h", "7d" or "30d": how far back to look at their most-viewed community clips), latest (true = only their most recent stream). The scout checks those clips and the best are made until there are that many, each checked by the boss.',
    stop: 'stop: stop the run going now.',
    recut: 'recut: make one of the clips below again (clip = its id, like c2), the boss fixing what\'s wrong instead of killing it.',
    retitle: 'retitle: give one of the clips below a new title (clip = its id, title = the new title). It goes in the TikTok caption.',
    post: 'post: put one of the clips below in line for TikTok (clip = its id).',
    post_now: 'post_now: post the next clip in line right now.',
    auto: 'auto: turn auto-posting of approved clips on or off (on = true/false).',
};
const replySchema = jobs => z.object({
    reply: z.string(),
    action: z.object({
        job: z.enum(['none', ...jobs]),
        streamer: z.string(), clips: z.number(), range: z.enum(['24h', '7d', '30d']), latest: z.boolean(),
        clip: z.string(), title: z.string(), on: z.boolean(),
    }),
});

// Starts a clip run: the streamer's top community clips, checked by the scout, the best made until
// there are `clips` of them. Returns null, or why it couldn't.
function startClipRun(account, action) {
    if (job?.status === 'running') return 'something is already running';
    if (!PYTHON) return 'Python is missing, so clips can\'t be listed';
    const acct = readAccounts().find(a => a.id === account);
    const plain = t => String(t || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const want = plain(action.streamer);
    const all = acct?.settings?.streamers || [];
    const s = all.find(x => plain(x.name) === want || plain(x.handle) === want)
        || all.find(x => want && (plain(x.name).includes(want) || want.includes(plain(x.handle))));
    if (!s) return `${action.streamer || 'that streamer'} isn't one of this account's streamers${all.length ? ` (${all.map(x => x.name).join(', ')})` : ''}`;
    const clips = Math.max(1, Math.min(10, Math.round(action.clips) || 1));
    startAutoPick({
        streamers: [{ platform: s.platform, handle: s.handle, name: s.name }], label: s.name, range: action.range,
        count: Math.min(40, Math.max(10, clips * 5)), options: { ...AUTO_PICK_DEFAULTS, account },
        freshHours: action.latest ? 72 : null, want: clips,
        title: `${s.name} · ${clips} clip${clips > 1 ? 's' : ''}${action.latest ? ' from the latest stream' : ''} (asked in chat)`,
    });
    return null;
}

// Does what a member said he'd do. Returns { job, done } (what started, in a few words) or { job, error }.
function runChatJob(account, action, clipIds) {
    const file = clipIds.get(String(action.clip || '').trim().toLowerCase());
    const needClip = () => { if (!file) throw new Error(`no clip "${action.clip}" in the list`); };
    const title = file ? readClipIndex()[file]?.title : null;
    const name = title ? quoted(title) : 'that clip';
    try {
        switch (action.job) {
            case 'clip': {
                const why = startClipRun(account, action);
                if (why) throw new Error(why);
                return { job: 'clip', done: `Started: ${Math.max(1, Math.min(10, Math.round(action.clips) || 1))} clip${action.clips > 1 ? 's' : ''} from ${action.streamer}${action.latest ? '\'s latest stream' : ''}` };
            }
            case 'stop':
                if (job?.status !== 'running') throw new Error('nothing is running');
                job.status = 'canceled'; job.endedAt = Date.now(); child?.kill('SIGTERM');
                return { job: 'stop', done: 'Stopped the run' };
            case 'recut':
                needClip(); fixClip(file);
                return { job: 'recut', done: `Making ${name} again` };
            case 'retitle': {
                needClip();
                const fresh = cleanTitle(action.title);
                if (!fresh) throw new Error('no title given');
                const index = readClipIndex();
                index[file].title = fresh;
                fs.writeFileSync(CLIP_INDEX, JSON.stringify(index, null, 2));
                const queued = jay.state(account).items.find(i => i.file === file && i.status === 'queued');
                if (queued) jay.edit(queued.id, captionFor(file));
                return { job: 'retitle', done: `Retitled: ${quoted(fresh)}` };
            }
            case 'post':
                needClip(); jay.add(account, file, captionFor(file));
                return { job: 'post', done: `In line for TikTok: ${name}` };
            case 'post_now':
                if (jay.busy()) throw new Error('already posting one');
                jay.unblock(account);
                if (!jay.state(account).items.some(i => i.status === 'queued')) throw new Error('nothing in line');
                jay.postNext(account).catch(() => { });
                return { job: 'post_now', done: 'Posting the next clip now' };
            case 'auto':
                jay.setSettings(account, { auto: !!action.on });
                return { job: 'auto', done: `Auto-post ${action.on ? 'on' : 'off'}` };
            default:
                return null;
        }
    } catch (e) {
        return { job: action.job, error: e.message.split('\n')[0].slice(0, 160) };
    }
}

// What a member knows when you text him: who he is, the crew, the latest clips, the run going now,
// Jay's line, and his own chat. The boss also has his rules (his custom instructions).
async function memberReply(account, id) {
    typing.add(`${account}:${id}`);
    const crew = readCrew(DOWNLOADS_DIR);
    const me = crew.members.find(m => m.id === id);
    try {
        const acct = readAccounts().find(a => a.id === account);
        const history = thread(account, id).messages.slice(-30).map(m => `${m.from === 'me' ? 'Creator' : me.name}: ${m.text}`).join('\n');
        // The latest clips, each with a short id (c1, c2...) a member can act on.
        const recent = Object.entries(readClipIndex())
            .filter(([file, c]) => c.account === account && fs.existsSync(path.join(DOWNLOADS_DIR, file)))
            .sort(([a], [b]) => b.localeCompare(a)).slice(0, 15);
        const clipIds = new Map(recent.map(([file], i) => [`c${i + 1}`, file]));
        const posted = jay.files(account);
        const clips = recent.map(([file, c], i) => `- c${i + 1}: ${c.title ? quoted(c.title) : file}: viral ${c.virality_score || '?'}/100, boss: ${c.boss?.status || 'not checked'}${c.boss?.note ? ` (${c.boss.note})` : ''}${posted[file] ? `, TikTok: ${posted[file].status}` : ''}`);
        const running = job?.status === 'running' && job.options.account === account;
        const now = running
            ? `Running now: ${job.batch ? `auto-pick on ${job.batch.streamer}, ${job.batch.items.filter(i => i.status === 'made').length} made so far` : job.source}${job.crew ? ` (${crew.members.find(m => m.id === job.crew.who)?.name}: ${job.crew.text})` : ''}`
            : 'Nothing running right now.';
        const posts = jay.state(account);
        const posting = `${crew.byRole.poster.name} (TikTok posting): ${posts.items.filter(i => i.status === 'queued').length} in line, ${posts.postedToday} posted today (max ${posts.settings.perDay}), auto-post ${posts.settings.auto ? 'on' : 'off'}${posts.blocked ? `, stuck: ${posts.blocked.reason}` : ''}.`;
        const who = me.role === 'boss'
            ? `${crew.rules}\n\nYou are ${me.name}, the boss. Your crew: ${crew.members.filter(m => m.role !== 'boss').map(m => `${m.name} (${m.role}: ${m.job})`).join('; ')}.`
            : `You are ${me.name}, the ${me.role} on a TikTok clipping crew. Your job: ${me.job} Your boss is ${crew.byRole.boss.name}; the rest of the crew: ${crew.members.filter(m => m.id !== id && m.role !== 'boss').map(m => `${m.name} (${m.role})`).join(', ')}.
Be honest and straight; say what you did and what went wrong, never pretend. Questions that are another member's job: say whose, by name.`;
        const jobs = JOBS[me.role] || [];
        const owner = job => crew.members.find(m => m.role !== 'boss' && (JOBS[m.role] || []).includes(job))?.name;
        const can = `
What you can actually DO from this chat (your job; the app starts it when you set action.job):
${jobs.map(j => `- ${JOB_LINES[j]}`).join('\n')}
When the creator clearly tells you to do one of these (not when they only ask about it), say in one short line what you're
starting and set action.job; otherwise action.job is "none" (fill the other fields anyway). Never say you started, did, or
will do something unless action.job is set in this same answer. ${me.role === 'boss' ? 'You run the crew: you can start any of these yourself.' : `Anything else isn't your job: say in one line who to ask (${Object.keys(JOBS).filter(r => r !== 'boss' && r !== me.role).map(r => `${owner(JOBS[r][0])}: ${JOBS[r].join('/')}`).join('; ')}; ${crew.byRole.boss.name} runs the crew).`}
If something is already running, say so instead of starting another run.`;
        const { data } = await generateJSON({
            apiKey: brain.KEY, label: `${me.role} chat`, schema: replySchema(jobs), timeoutMs: 20000,
            parts: [{ text: `${who}
This is your own chat with the creator, about the TikTok account ${acct ? `@${acct.handle} (${acct.name})` : '(none picked)'}${acct?.settings ? `: it clips ${acct.settings.streamers.map(x => x.name).join(' and ')}, makes clips that pass 3 checks (safe, something happens, makes sense with no context) and score ${acct.settings.bar}+ out of 100 (chat proof up to 50 + the AI up to 50)${acct.settings.rules ? `, and its own rules are:\n${acct.settings.rules}` : ''}` : ''}.
Above, you posted your work; the creator texts you here. Answer like a text: short, plain words, no markdown. Only talk about the work;
if they want small talk, steer back to the clips. Don't make up clips or numbers that aren't below.${can}

Latest clips ("not checked" = made before the boss started checking clips):
${clips.join('\n') || '(none yet)'}
${now}
${posting}

The chat so far:
${history}

Write ${me.name}'s next text.` }],
        });
        // He said he'd do it: it starts (noted on his message), or the message says why it didn't.
        const ran = jobs.includes(data.action?.job) ? runChatJob(account, data.action, clipIds) : null;
        addMessage(account, id, 'them', data.reply.trim(), ran ? { ran } : {});
    } catch (e) {
        addMessage(account, id, 'them', `Can't answer right now: ${/quota|429|free requests/i.test(e.message) ? 'the AI is out of requests.' : e.message.split('\n')[0].slice(0, 120)}`);
    } finally {
        typing.delete(`${account}:${id}`);
    }
}

// ─── AUTO-PICK ──────────────────────────────────────────────
// A streamer's top clips by views, one at a time through the pipeline: each gets the viral
// check (3 gates + crowd proof + the AI, clip_review.js) and only the ones that clear the bar are made. Clips already made or already skipped are
// passed over without spending anything. The batch is one job; job.batch.items is the list.
const AUTO_PICK_MAX = 90; // seconds: the pipeline's whole-clip cutoff (ViralityScorer.MAX_DURATION)

// streamers: [{ platform, handle, name }], each one's top `count` clips. label: who it's for
// ("KaiCenat" from the Streamers page, "ManiacClipz" for an account's run). Account runs add:
//   freshHours  only clips from a stream that's live or ended this long ago (a clip made today of a
//               2-month-old VOD is dead on arrival)
//   newest      the streamers' newest clips, newest first (live: a clip cut 2 minutes ago with 3
//               views never makes a top-40-by-views list)
//   streamIds   only clips from these streams (a live run: the stream that's on)
//   hot         (with latestStream) the moments the MOST VIEWERS clipped first: clips made within
//               90 s of each other are one moment, and 6 people clipping the same thing is the crowd
//               shouting "this one" (views don't decide, the scout still judges every pick)
//   latestStream  only the streamer's most recent stream, its newest clips first, views don't matter:
//               the scout judges every one (people clip old streams all day; "top by views" picked
//               those, the creator's rule 2026-11-26)
//   limit       at most this many get checked
//   want        stop once this many are made (the boss starting a run from his chat: "3 clips")
//   onDone      gets the items when the run ends
// Clips as small, low-res copies just for the check (the pipeline downloads the real one).
async function downloadForCheck(url, outBase) {
    await execFileP(PYTHON, ['-m', 'yt_dlp', '--force-ipv4', '--retries', '3', '-f', 'best[height<=?480]/best',
        '--merge-output-format', 'mp4', '-o', `${outBase}.%(ext)s`, url], { timeout: 120000 });
    const dir = path.dirname(outBase);
    const file = fs.readdirSync(dir).find(f => f.startsWith(`${path.basename(outBase)}.`) && !/\.(part|ytdl)$/.test(f));
    if (!file) throw new Error('yt-dlp wrote no file');
    return path.join(dir, file);
}

// A stretch of a Twitch VOD (seconds), small, for the check: a clip cut before its payoff is judged
// with the seconds after it (crowd.js cutShort).
async function downloadVodWindow(vod, from, to, outBase) {
    await execFileP(PYTHON, ['-m', 'yt_dlp', '--force-ipv4', '--retries', '3', '-f', 'best[height<=?480]/best',
        '--download-sections', `*${from}-${to}`, '--merge-output-format', 'mp4', '-o', `${outBase}.%(ext)s`,
        `https://www.twitch.tv/videos/${vod}`], { timeout: 120000 });
    const dir = path.dirname(outBase);
    const file = fs.readdirSync(dir).find(f => f.startsWith(`${path.basename(outBase)}.`) && !/\.(part|ytdl)$/.test(f));
    if (!file) throw new Error('yt-dlp wrote no file');
    return path.join(dir, file);
}

/**
 * The scout's viral check on every new clip of a run, in batches (clip_review.js reviewClips).
 * A clip under the account's bar is marked skipped right here. Returns item -> review file for
 * the ones that passed; a clip that couldn't be downloaded or checked isn't in it, and its
 * pipeline checks it the old way.
 */
async function batchViralCheck(current, items, streams, options) {
    const verdicts = new Map();
    if (!items.length || !PYTHON || !brain.KEY) return verdicts;
    const dir = path.join(WORK_DIR, 'precheck');
    fs.mkdirSync(dir, { recursive: true });
    const bar = readAccounts().find(a => a.id === options.account)?.settings?.bar ?? POST_IT;
    const scout = readCrew(DOWNLOADS_DIR).byRole.scout.name;
    current.crew = { who: 'scout', text: `${scout} is grabbing ${items.length} new clip${items.length > 1 ? 's' : ''}` };
    const files = await Promise.all(items.map((item, i) => downloadForCheck(item.url, path.join(dir, `${Date.now()}_${i}`))
        .catch((e) => { console.error(`Precheck download failed for ${item.url}: ${e.message.split('\n')[0]}`); return null; })));
    try {
        if (current.status === 'canceled') return verdicts;
        const ready = items.map((item, i) => ({ item, file: files[i] })).filter(x => x.file);
        // The crowd proof first (no AI): the chat at each clip's moment, or its views against the
        // streamer's typical clip. A few at a time: each is two chat-replay downloads.
        current.crew = { who: 'scout', text: `${scout} is reading chat on ${ready.length} clip${ready.length > 1 ? 's' : ''}` };
        const crowds = new Array(ready.length).fill(null);
        let nextCrowd = 0;
        await Promise.all(Array.from({ length: Math.min(3, ready.length) }, async () => {
            while (nextCrowd < ready.length) {
                const i = nextCrowd++;
                const { item } = ready[i];
                crowds[i] = await crowdFor({ url: item.url, views: item.views, typicalViews: item.typicalViews, workDir: dir }).catch(() => null);
            }
        }));
        // A clip that stops right where chat peaks was cut before its payoff: judge it with the 20
        // seconds after it from the VOD (the pipeline's smart extend then cuts the real moment).
        const videos = await Promise.all(ready.map(async ({ file }, i) => {
            const short = cutShort(crowds[i]);
            if (!short) return { file, crowd: crowds[i] };
            try {
                const longer = await downloadVodWindow(short.vod, short.from, short.to, path.join(dir, `${Date.now()}_${i}_longer`));
                files.push(longer);
                console.log(`   ${ready[i].item.title || ready[i].item.url}: chat peaks at its last second, judging it with the ${short.to - short.from - crowds[i].chat.length}s around it`);
                return { file: longer, crowd: { ...crowds[i], chat: { ...crowds[i].chat, peakAt: crowds[i].chat.peakAt + short.shift } } };
            } catch (_) {
                return { file, crowd: crowds[i] };
            }
        }));
        current.crew = { who: 'scout', text: `${scout} is watching ${ready.length} clip${ready.length > 1 ? 's' : ''}` };
        const reviews = await reviewClips({
            apiKey: brain.KEY, workDir: dir, taste: tasteFor(options.account || ''),
            clips: ready.map(({ item }, i) => ({ videoPath: videos[i].file, sourceTitle: item.title, streamTitle: streams.get(item)?.streamTitle, sourceUrl: item.url, crowd: videos[i].crowd })),
        });
        ready.forEach(({ item }, i) => {
            const review = reviews[i];
            if (!review) return;
            review.postIt = passes(review, bar);
            if (!review.postIt) {
                Object.assign(item, { status: 'skipped', score: review.score, reason: review.verdict });
                const id = sourceOf(item.url)?.id;
                if (id) rememberCheck(id, review.score, review.verdict);
                return;
            }
            const file = path.join(dir, `review_${crypto.randomBytes(5).toString('hex')}.json`);
            fs.writeFileSync(file, JSON.stringify(review));
            verdicts.set(item, file);
        });
    } finally {
        for (const f of files) if (f) fs.rm(f, { force: true }, () => { });
    }
    return verdicts;
}

// His most recent stream among clips listed with their stream: stream ids only go up (Twitch's broadcast
// ids, Kick's livestream ids), so the highest one is the latest. Its clips, newest first.
function fromLatestStream(list) {
    const num = id => { try { return BigInt(String(id).split(':').pop()); } catch (_) { return -1n; } };
    const latest = list.map(c => c.streamId).filter(Boolean).reduce((a, b) => (a === null || num(b) > num(a) ? b : a), null);
    return latest ? list.filter(c => c.streamId === latest).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)) : [];
}

// The moments the most viewers clipped, biggest first: clips made within 90 s of each other are one
// moment; its most watched clip stands in for it (clippers: how many clips it got).
function hotMoments(list) {
    const moments = [];
    for (const c of list.filter(c => c.createdAt).sort((a, b) => a.createdAt - b.createdAt)) {
        const m = moments[moments.length - 1];
        if (m && c.createdAt - m.start <= 90000) m.clips.push(c);
        else moments.push({ start: c.createdAt, clips: [c] });
    }
    const views = m => m.clips.reduce((n, c) => n + (c.views || 0), 0);
    moments.sort((a, b) => b.clips.length - a.clips.length || views(b) - views(a));
    console.log(`🔥 ${list.length} clips -> ${moments.length} moments; most clipped: ${moments.slice(0, 8).map(m => `${m.clips.length} (${new Date(m.start).toISOString().slice(11, 16)})`).join(', ')}`);
    return moments.map(m => ({ ...m.clips.reduce((best, c) => ((c.views || 0) > (best.views || 0) ? c : best)), clippers: m.clips.length }));
}

function startAutoPick({ streamers, label, title, range, count, options, freshHours = null, newest = false, streamIds = null, latestStream = false, hot = false, limit = Infinity, want = Infinity, onDone }) {
    const name = label;
    job = newJob(options, title || (latestStream
        ? `${label} · ${hot ? `${count} most clipped moments` : `newest ${count} clips`} from ${streamers.length > 1 ? 'each streamer\'s' : 'the'} latest stream`
        : `${label} · top ${count} clips${streamers.length > 1 ? ' from each streamer' : ''}, ${AUTO_PICK_RANGES[range]}`));
    const platforms = [...new Set(streamers.map(s => s.platform))];
    job.batch = { streamer: label, platform: platforms.length === 1 ? platforms[0] : null, streamers: streamers.map(s => s.name), range, count, items: [] };
    const current = job;

    current.crew = { who: 'scout', text: `Pulling ${streamers.map(s => s.name).join(' and ')}'s ${latestStream ? 'newest clips from the latest stream' : 'top clips'}` };
    (async () => {
        // One streamer's list failing (Kick down) doesn't sink the others.
        // typicalViews: the streamer's middle clip in the whole list, for the crowd proof (crowd.js).
        const lists = await Promise.all(streamers.map(s => (newest || latestStream ? listNewestClips(s.platform, s.handle) : listStreamerClips(s.platform, s.handle, range))
            .then((list) => {
                if (latestStream) list = fromLatestStream(list);
                const typicalViews = median(list.map(c => c.views || 0)) || null;
                if (hot) list = hotMoments(list);
                return list.filter(c => !c.duration || c.duration <= AUTO_PICK_MAX).slice(0, count).map(c => ({ ...c, streamer: s.name, typicalViews }));
            })
            .catch(() => null)));
        if (lists.every(l => l === null)) throw new Error(`${platforms.map(p => (p === 'twitch' ? 'Twitch' : 'Kick')).join(' and ')} didn't answer`);
        const made = madeSourceIds();
        const checked = readChecked();
        const candidates = lists.flat().filter(Boolean)
            .sort(hot ? (a, b) => b.clippers - a.clippers : newest || latestStream ? (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || b.views - a.views : (a, b) => b.views - a.views);
        current.batch.items = candidates.map((c) => {
            const id = sourceOf(c.url)?.id;
            const before = checked[id];
            const item = { url: c.url, title: c.title, views: c.views, typicalViews: c.typicalViews, thumb: c.thumb, duration: c.duration, streamer: c.streamer, streamId: c.streamId, ...(c.clippers ? { clippers: c.clippers } : {}), status: 'waiting' };
            if (made.has(id)) return { ...item, status: 'made_before' };
            if (before) return { ...item, status: 'checked_before', score: before.score, reason: before.reason };
            return item;
        });

        // Which stream each new clip is from (free lookups), then only fresh ones, only this stream.
        if (freshHours || streamIds) {
            current.crew = { who: 'scout', text: 'Checking which stream each clip is from' };
            const waiting = current.batch.items.filter(i => i.status === 'waiting');
            // The newest-clips lists already say which stream; the others need a (free) lookup.
            const infos = await Promise.all(waiting.map(i => (i.streamId && !freshHours ? { streamId: i.streamId } : streamInfo(i.url).catch(() => null))));
            waiting.forEach((item, i) => {
                const info = infos[i];
                if (streamIds && !streamIds.includes(info?.streamId)) item.status = 'other_stream';
                else if (freshHours && info?.streamEnd && Date.now() - info.streamEnd > freshHours * 3600 * 1000) {
                    item.status = 'old_stream';
                    item.reason = `From a stream that ended ${hoursAgo(info.streamEnd)}.`;
                }
            });
            // A live run only shows this stream's clips; the rest isn't news.
            if (streamIds) current.batch.items = current.batch.items.filter(i => i.status !== 'other_stream' && i.status !== 'made_before' && i.status !== 'checked_before');
        }
        let room = limit;
        for (const item of current.batch.items) if (item.status === 'waiting' && room-- <= 0) item.status = 'over_cap';
        current.batch.items = current.batch.items.filter(i => i.status !== 'over_cap');

        // Chris checks all the new clips first (crowd proof, then the AI watches each one); only the
        // ones that clear the bar get made, and their pipeline reuses his verdict instead of asking again.
        const usedBefore = 0;
        const todo = current.batch.items.filter(i => i.status === 'waiting');
        const streams = new Map(await Promise.all(todo.map(async i => [i, await streamInfo(i.url).catch(() => null)])));
        const verdicts = await batchViralCheck(current, todo, streams, options);
        // The scout's handoff in his chat: what's worth making, and the editor's tagged to start.
        if (todo.length && current.status !== 'canceled') {
            const crew = readCrew(DOWNLOADS_DIR);
            const make = todo.filter(i => i.status === 'waiting');
            const cut = t => { const x = String(t || 'untitled').replace(/\s+/g, ' ').trim(); return x.length > 42 ? `${x.slice(0, 42).trim()}…` : x; };
            addMessage(options.account, 'scout', 'them', make.length
                ? `🔎 Watched ${todo.length} new clip${todo.length > 1 ? 's' : ''} from ${name}. ${make.length} worth making:\n${make.map(i => `• ${cut(i.title)}`).join('\n')}\n@${crew.byRole.editor.name}, you're up.`
                : `🔎 Watched ${todo.length} new clip${todo.length > 1 ? 's' : ''} from ${name}. Nothing worth making.`);
        }

        for (const item of current.batch.items.filter(i => i.status === 'waiting')) {
            if (current.status === 'canceled') break;
            if (current.batch.items.filter(i => i.status === 'made').length >= want) break;   // asked for this many
            item.status = 'running';
            current.stage = 'video';
            current.crew = { who: 'scout', text: 'Grabbing the clip' };
            const stream = streams.get(item);
            const { code, result, error } = await runPipeline(current, [item.url], options, item.url, item.title,
                ['--require-check', ...(stream?.streamTitle ? ['--stream-title', stream.streamTitle] : []),
                    ...(verdicts.has(item) ? ['--review-file', verdicts.get(item)] : [])]);
            if (current.status === 'canceled') { item.status = 'waiting'; break; }
            const clip = result?.clips?.[0];
            postCrewNews(result, item.title || item.url, { scoutSkips: false, account: options.account });
            if (code === 0 && result?.status === 'success' && clip) {
                Object.assign(item, { status: 'made', score: clip.virality_score, clip: clip.url, file: clip.file, boss: clip.boss?.status, reason: clip.boss?.status === 'approved' ? undefined : clip.boss?.note });
            } else if (code === 0 && result?.status === 'no_clip') {
                Object.assign(item, { status: result.killed ? 'killed' : result.unchecked ? 'unchecked' : 'skipped', score: result.best_rejected_score, reason: result.best_rejected_reason });
                // He'd called it worth making; his second look (the full moment, after smart extend) says
                // no. Say so, or it looks like the clip was dropped on the way to the editor.
                if (item.status === 'skipped' || item.status === 'unchecked') {
                    addMessage(options.account, 'scout', 'them', item.status === 'unchecked'
                        ? `👀 Couldn't take a second look at "${String(item.title || '').slice(0, 42)}" (no AI answered), so it isn't made.`
                        : `🔁 Second look at "${String(item.title || '').slice(0, 42)}" with the whole moment: ${item.score}/100. Not worth making after all.\n${brief(item.reason)}`);
                }
            } else {
                Object.assign(item, { status: 'failed', reason: error || result?.error || `Pipeline exited with code ${code}.` });
            }
        }
        if (current.status !== 'canceled') {
            current.status = 'done';
            const count = st => current.batch.items.filter(i => i.status === st).length;
            const checked = current.batch.items.filter(i => !['waiting', 'made_before', 'checked_before', 'old_stream'].includes(i.status)).length;
            // One line per clip a stranger could read: what happened to it, its score, its title.
            const ICON = { made: '✅', skipped: '🗑️', killed: '❌', unchecked: '👀', failed: '⚠️' };
            const WORD = { made: 'made', skipped: 'skipped', killed: `killed by ${readCrew(DOWNLOADS_DIR).byRole.boss.name}`, unchecked: "couldn't check", failed: 'failed' };
            const short = t => { const x = String(t || '').replace(/\s+/g, ' ').trim(); return x.length > 42 ? `${x.slice(0, 42).trim()}…` : x; };
            const lines = current.batch.items.filter(i => ICON[i.status])
                .map(i => `${ICON[i.status]} ${i.score != null ? `${i.score} · ` : ''}${short(i.title) || 'untitled'}`);
            const tally = ['made', 'skipped', 'killed', 'unchecked', 'failed'].filter(st => count(st)).map(st => `${count(st)} ${WORD[st]}`).join(' · ');
            const used = 0;
            addMessage(options.account, 'scout', 'them', `📋 Done: checked ${checked} of ${streamers.length > 1 ? `${name}'s streamers'` : `${name}'s`} clips (${AUTO_PICK_RANGES[range]})`
                + `${tally ? `\n${tally}` : ''}${lines.length ? `\n\n${lines.join('\n')}` : ''}`
                + `${count('old_stream') ? `\n\n${count('old_stream')} more were from old streams, left alone.` : ''}`
                + `${checked ? `\n\nUsed ${used} AI request${used === 1 ? '' : 's'}.` : ''}`);
        }
        for (const file of verdicts.values()) fs.rm(file, { force: true }, () => { });
        try { onDone?.(current.batch.items); } catch (e) { console.error(`After the run: ${e.message}`); }
        current.endedAt = Date.now();
    })().catch((e) => {
        current.status = 'error';
        current.error = `Couldn't get the clips: ${e.message.split('\n')[0]}`;
        current.endedAt = Date.now();
    });
}

function parseOptions(input) {
    return {
        ratio: RATIOS.includes(input.ratio) ? input.ratio : '9:16_auto',
        quality: Number(input.quality) === 720 ? 720 : 1080,
        clips: CLIP_COUNTS.includes(Number(input.clips)) ? Number(input.clips) : 1,
        topic: String(input.topic || '').trim().slice(0, 200),
        hype: input.hype === true || input.hype === 'true',   // JSON body or upload query string
        cutCaptions: input.cutCaptions === true || input.cutCaptions === 'true',
        speakerColors: input.speakerColors === true || input.speakerColors === 'true',
        editorCut: input.editorCut === true || input.editorCut === 'true',
        soundTags: input.soundTags === true || input.soundTags === 'true',
        title: input.title === true || input.title === 'true',
        force: input.force === true || input.force === 'true',   // "Make it anyway" on a skipped clip
        account: String(input.account || '').slice(0, 40),         // whose settings apply (its bar, Mike's extra rules)
    };
}

// ─── HTTP ───────────────────────────────────────────────────
const app = express();

app.get('/api/health', (req, res) => {
    res.json({ checks: healthChecks(), outputDir: DOWNLOADS_DIR });
});

// Title, length and thumbnail for a link, so setup can show the real video before
// anything is downloaded. yt-dlp reads YouTube and Twitch alike; results are cached.
const previews = new Map();
function getPreview(url) {
    if (!PYTHON) return Promise.reject(new Error('Python not found'));
    if (!previews.has(url)) {
        previews.set(url, execFileP(PYTHON, ['-m', 'yt_dlp', '--no-warnings', '--no-playlist', '--skip-download',
            '--no-js-runtimes', '--js-runtimes', 'node',
            '--print', '%(title)s\t%(duration)s\t%(thumbnail)s\t%(uploader)s\t%(extractor_key)s\t%(channel)s\t%(timestamp)s', url],
            { timeout: 45000, maxBuffer: 1024 * 1024 })
            .then(({ stdout }) => {
                const [title, duration, thumb, channel, site, streamer, at] = stdout.trim().split('\n').pop().split('\t');
                // On a Twitch/Kick clip "uploader" is whoever cut it; "channel" is the streamer.
                const known = v => (v && v !== 'NA' ? v : null);
                return { title, duration: Number(duration) || null, thumb: /^https?:/.test(thumb) ? thumb : null, channel, site,
                    streamer: known(streamer), at: Number(at) ? Number(at) * 1000 : null };
            })
            .catch((e) => { previews.delete(url); throw e; }));
    }
    return previews.get(url);
}

app.get('/api/preview', async (req, res) => {
    const url = String(req.query.url || '').trim();
    if (!/^https?:\/\/\S+$/.test(url)) return res.status(400).json({ error: 'That is not a link. Paste a full YouTube or Twitch URL.' });
    if (!PYTHON) return res.status(500).json({ error: 'Python not found, so links cannot be read.' });
    try {
        res.json(await getPreview(url));
    } catch (e) {
        res.status(422).json({ error: 'Could not read that link. Is it a public YouTube or Twitch video?' });
    }
});

app.get('/api/jobs/current', (req, res) => res.json({ job }));

app.post('/api/jobs', express.json(), async (req, res) => {
    if (job?.status === 'running') return res.status(409).json({ error: 'A video is already being clipped. Wait for it to finish.' });
    const url = String(req.body?.url || '').trim();
    if (!/^https?:\/\/\S+$/.test(url)) return res.status(400).json({ error: 'That is not a link. Paste a full YouTube or Twitch URL.' });
    // The link's own title (a community clip's "Kai wingmans for Ray 😂"), if setup already
    // read it: context for the TikTok title.
    const sourceTitle = previews.has(url) ? (await previews.get(url).catch(() => null))?.title || '' : '';
    if (job?.status === 'running') return res.status(409).json({ error: 'A video is already being clipped. Wait for it to finish.' });
    const stream = await Promise.race([streamInfo(url).catch(() => null), new Promise(r => setTimeout(r, 8000, null))]);
    if (job?.status === 'running') return res.status(409).json({ error: 'A video is already being clipped. Wait for it to finish.' });
    startPipeline([url], parseOptions(req.body || {}), url, sourceTitle, stream?.streamTitle ? ['--stream-title', stream.streamTitle] : []);
    res.json({ job });
});

// "Fix it anyway": a clip you're keeping is made again from its source with the boss on fix-only
// (pipeline.js --keep: he fixes the title, captions and cut but can't kill it, except for safety).
// When the new one comes out, it takes the old one's place; the old one goes to .rejected/.
// Your 👍/👎 on a clip ({ value: 'up' | 'down' | null }): the scout and the boss judge new clips by them.
app.post('/api/clips/:file/rate', express.json(), (req, res) => {
    const file = path.basename(req.params.file);
    const index = readClipIndex();
    if (!index[file]) return res.status(404).json({ error: 'No such clip.' });
    const value = ['up', 'down'].includes(req.body?.value) ? req.body.value : null;
    if (value) index[file].rating = { value, at: Date.now() };
    else delete index[file].rating;
    fs.writeFileSync(CLIP_INDEX, JSON.stringify(index, null, 2));
    res.json({ rating: index[file].rating || null });
});

// Your call on a clip the boss left to you ("needs you"): post sends it to Jay's line and it
// counts as kept; trash takes it out of the library (into .rejected) and counts as a 👎, so the
// scout and the boss learn from it. "Fix it anyway" is /fix below.
app.post('/api/clips/:file/decide', express.json(), (req, res) => {
    const file = path.basename(req.params.file);
    const action = req.body?.action;
    const index = readClipIndex();
    const clip = index[file];
    if (!clip || !fs.existsSync(path.join(DOWNLOADS_DIR, file))) return res.status(404).json({ error: 'That clip isn\'t in the library anymore.' });
    if (action === 'post') {
        jay.add(clip.account || '', file, captionFor(file));
        clip.boss = { ...clip.boss, status: 'kept', note: `Posted on your call. ${clip.boss?.note || ''}`.trim() };
    } else if (action === 'trash') {
        clip.rating = { value: 'down', at: Date.now() };
        clip.trashed = Date.now();
        const dir = path.join(DOWNLOADS_DIR, '.rejected');
        fs.mkdirSync(dir, { recursive: true });
        try { fs.renameSync(path.join(DOWNLOADS_DIR, file), path.join(dir, file)); } catch (_) { }
    } else return res.status(400).json({ error: 'Post or trash?' });
    fs.writeFileSync(CLIP_INDEX, JSON.stringify(index, null, 2));
    // The pipeline's last result.json still carries the old call; /api/clips mixes it back in.
    const result = readResult();
    const seg = result?.segments?.find((_, i) => path.basename((result.clips || [])[i] || '') === file);
    if (seg?.boss && action === 'post') { seg.boss.status = 'kept'; fs.writeFileSync(RESULT_JSON, JSON.stringify(result, null, 2)); }
    res.json({ ok: true });
});

// "Fix it anyway": the clip made again from its link, the boss fixing (not killing) it. Throws why not.
function fixClip(file) {
    if (job?.status === 'running') throw new Error('A video is already being clipped. Wait for it to finish.');
    file = path.basename(file);
    const old = readClipIndex()[file];
    if (!old || !fs.existsSync(path.join(DOWNLOADS_DIR, file))) throw new Error('That clip isn\'t in the library anymore.');
    const src = old.source && readSourceIndex()[old.source];
    if (!src?.url) throw new Error('Slayer doesn\'t know which link this clip came from, so it can\'t make it again.');
    const options = { ...AUTO_PICK_DEFAULTS, account: old.account || '' };
    job = newJob(options, `Fixing ${old.title ? `"${old.title}"` : file}`);
    const current = job;
    runPipeline(current, [src.url], options, src.url, src.title || '', ['--keep', ...(src.streamTitle ? ['--stream-title', src.streamTitle] : [])])
        .then(({ code, result, error }) => {
            current.endedAt = Date.now();
            if (current.status === 'canceled') return;
            current.result = result;
            postCrewNews(result, src.title || src.url, { account: options.account });
            const made = code === 0 && result?.status === 'success' && result.clips?.[0];
            if (made && made.file !== file) {
                const dir = path.join(DOWNLOADS_DIR, '.rejected');
                fs.mkdirSync(dir, { recursive: true });
                try { fs.renameSync(path.join(DOWNLOADS_DIR, file), path.join(dir, file)); } catch (_) { }
                const index = readClipIndex();
                delete index[file];
                fs.writeFileSync(CLIP_INDEX, JSON.stringify(index, null, 2));
            }
            if (made) current.status = 'done';
            else if (code === 0 && result?.status === 'no_clip') current.status = 'no_clip';
            else { current.status = 'error'; current.error = error || result?.error || `Pipeline exited with code ${code}.`; }
        });
    return job;
}
app.post('/api/clips/:file/fix', (req, res) => {
    try { res.json({ job: fixClip(req.params.file) }); } catch (e) { res.status(409).json({ error: e.message }); }
});

// Raw upload: the body is the file itself, options ride in the query string.
app.post('/api/jobs/upload', (req, res) => {
    if (job?.status === 'running') return res.status(409).json({ error: 'A video is already being clipped. Wait for it to finish.' });
    const name = path.basename(String(req.query.name || 'upload.mp4'));
    const ext = path.extname(name).toLowerCase() || '.mp4';
    const file = path.join(UPLOAD_DIR, `upload_${Date.now()}${ext}`);
    const out = fs.createWriteStream(file);
    req.pipe(out);
    out.on('finish', () => {
        if (job?.status === 'running') { fs.rm(file, { force: true }, () => { }); return res.status(409).json({ error: 'Another video started first.' }); }
        startPipeline(['--local', file], parseOptions(req.query), name);
        res.json({ job });
    });
    out.on('error', (err) => res.status(500).json({ error: `Upload failed: ${err.message}` }));
});

app.post('/api/jobs/current/cancel', (req, res) => {
    if (job?.status === 'running') {   // an auto-pick between clips has no child running
        job.status = 'canceled';
        job.endedAt = Date.now();
        child?.kill('SIGTERM');
    }
    res.json({ job });
});

// Every clip in the output folder, newest first, with the hook and score saved when it was made.
// ─── ACCOUNTS ───────────────────────────────────────────────
// The TikTok accounts clips are made for, picked Netflix-style when the app opens.
// Just labels kept on this machine: Slayer never logs in to TikTok.
const ACCOUNT_COLORS = ['#2962ff', '#d500f9', '#089981', '#ff9800', '#f23645', '#5b9cf6'];

function readAccounts() {
    let accounts;
    try { accounts = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8')); } catch (_) { return []; }
    // The bar moved to a new scale on 2026-11-24 (gates + crowd 0-50 + AI 0-50, made at 50): an old
    // bar (65-90 on the 4-box scale) means nothing on it, so each account starts on the new default once.
    let moved = false;
    for (const a of accounts) {
        if (a.settings && a.settings.barScale !== 2) { a.settings.bar = POST_IT; a.settings.barScale = 2; moved = true; }
    }
    if (moved) writeAccounts(accounts);
    return accounts;
}

function writeAccounts(accounts) {
    fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(accounts, null, 2));
}

app.get('/api/accounts', (req, res) => res.json({ accounts: readAccounts() }));

// Is there a TikTok account with this handle? TikTok's official oEmbed endpoint, no login:
// 200 with the display name if it exists, 400 if it doesn't. null = TikTok couldn't be reached.
const tiktokLookups = new Map();
async function lookupTikTok(handle) {
    const key = handle.toLowerCase();
    const hit = tiktokLookups.get(key);
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.result;
    let result = null;
    try {
        const profile = `https://www.tiktok.com/@${handle}`;
        const r = await fetch(`https://www.tiktok.com/oembed?url=${encodeURIComponent(profile)}`, { signal: AbortSignal.timeout(10000) });
        if (r.status === 400 || r.status === 404) result = { exists: false };
        else if (r.ok) result = { exists: true, name: String((await r.json()).author_name || handle) };
    } catch (_) { /* offline or blocked: result stays null */ }
    if (result) tiktokLookups.set(key, { at: Date.now(), result });
    return result;
}

// The account's profile photo, read from TikTok's official creator embed page (the same page
// the "Is it this one?" card loads) and saved on this machine when the account is added.
// TikTok only puts a 100px copy there. null = no photo found.
const AVATAR_DIR = path.join(DOWNLOADS_DIR, '.slayer-avatars');
const avatarFile = id => path.join(AVATAR_DIR, `${id}.jpg`);

async function fetchTikTokPhoto(handle) {
    try {
        const page = await fetch(`https://www.tiktok.com/embed/@${handle}`, { signal: AbortSignal.timeout(10000) });
        if (!page.ok) return null;
        const html = await page.text();
        // Make sure the page is about this account before taking its photo.
        if (!html.toLowerCase().includes(`"uniqueid":"${handle.toLowerCase()}"`)) return null;
        const m = html.match(/"avatarThumbUrl":"([^"]+)"/);
        if (!m) return null;
        const url = JSON.parse(`"${m[1]}"`);
        if (!/^https:\/\/[\w.-]+\.tiktokcdn(-us)?\.com\//.test(url)) return null;
        const img = await fetch(url, { signal: AbortSignal.timeout(10000) });
        const type = img.headers.get('content-type') || '';
        if (!img.ok || !/^image\//.test(type)) return null;
        return { type, buf: Buffer.from(await img.arrayBuffer()) };
    } catch (_) { return null; }
}

// Cached so the lookup and the save that follows it ask TikTok once.
const tiktokPhotos = new Map();
async function tiktokPhoto(handle) {
    const key = handle.toLowerCase();
    const hit = tiktokPhotos.get(key);
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.photo;
    const photo = await fetchTikTokPhoto(handle);
    if (photo) tiktokPhotos.set(key, { at: Date.now(), photo });
    return photo;
}

function storeAvatar(id, photo) {
    fs.mkdirSync(AVATAR_DIR, { recursive: true });
    fs.writeFileSync(avatarFile(id), photo.buf);
    return `/api/accounts/${id}/avatar.jpg?v=${Date.now()}`;
}

// What people paste: a profile link (tiktok.com/@handle?_t=...), a share short link
// (vm.tiktok.com/..., tiktok.com/t/...), or a plain @handle. Short links are followed one
// redirect to see whose account they point at. Returns the handle, or null.
async function handleFromInput(input) {
    const text = String(input || '').trim();
    const inLink = text.match(/tiktok\.com\/@([A-Za-z0-9._]{2,24})/i);
    if (inLink) return inLink[1];
    if (/^@?[A-Za-z0-9._]{2,24}$/.test(text)) return text.replace(/^@/, '');
    if (/^(https?:\/\/)?((vm|vt)\.tiktok\.com\/|(www\.)?tiktok\.com\/t\/)\w+/i.test(text)) {
        try {
            const url = /^https?:/i.test(text) ? text : `https://${text}`;
            const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
            const target = (r.headers.get('location') || '').match(/tiktok\.com\/@([A-Za-z0-9._]{2,24})/i);
            if (target) return target[1];
        } catch (_) { /* unreachable: treated as not a TikTok link */ }
    }
    return null;
}

app.get('/api/tiktok/lookup', async (req, res) => {
    const handle = await handleFromInput(req.query.input);
    if (!handle) {
        return res.status(400).json({ error: "That isn't a TikTok profile link or @handle. On TikTok: Profile → Share → Copy link." });
    }
    const found = await lookupTikTok(handle);
    if (!found) return res.status(502).json({ error: "Couldn't reach TikTok to check that handle." });
    if (!found.exists) return res.status(404).json({ error: `No TikTok account called @${handle}. Check the spelling.` });
    const photo = await tiktokPhoto(handle);
    res.json({ handle, name: found.name, avatar: photo ? `data:${photo.type};base64,${photo.buf.toString('base64')}` : null });
});

app.post('/api/accounts', express.json(), async (req, res) => {
    const handle = String(req.body?.handle || '').trim().replace(/^@/, '');
    if (!/^[A-Za-z0-9._]{2,24}$/.test(handle)) {
        return res.status(400).json({ error: 'TikTok handles are 2-24 letters, numbers, dots or underscores.' });
    }
    if (readAccounts().some(a => a.handle.toLowerCase() === handle.toLowerCase())) {
        return res.status(409).json({ error: `@${handle} is already added.` });
    }
    // Never save a handle TikTok says doesn't exist. If TikTok can't be reached, save it unverified.
    const found = await lookupTikTok(handle);
    if (found && !found.exists) return res.status(404).json({ error: `No TikTok account called @${handle}. Check the spelling.` });
    const id = Date.now().toString(36);
    const photo = found ? await tiktokPhoto(handle) : null;
    const accounts = readAccounts();
    const account = {
        id,
        handle,
        avatar: photo ? storeAvatar(id, photo) : null,
        name: String(req.body?.name || '').trim().slice(0, 40) || found?.name || handle,
        tiktokName: found?.name || null,
        verified: Boolean(found),
        niche: String(req.body?.niche || '').trim().slice(0, 30),
        color: ACCOUNT_COLORS[accounts.length % ACCOUNT_COLORS.length],
        createdAt: Date.now(),
    };
    writeAccounts([...accounts, account]);
    res.json({ account });
});

// ─── ACCOUNT SETTINGS ───────────────────────────────────────
// Each TikTok account's own rules, set up the first time you open it:
//   settings: { streamers: [{ platform, handle, name, avatar }], range, count, bar, barScale, rules, daily: { on, time } }
//   lastDailyRun: 'YYYY-MM-DD' (so the daily run happens once a day)
// Slayer's own settings, nothing from TikTok: it never logs in to TikTok.
const BAR_MIN = 30, BAR_MAX = 80;   // the bar's scale: gates + crowd 0-50 + AI 0-50 (clip_review.js)
const LIVE_BUDGETS = [10, 20, 30, 50]; // clips the live run may check per account per day
const today = () => new Date().toLocaleDateString('en-CA');
const clockNow = () => new Date().toTimeString().slice(0, 5);

function cleanSettings(input) {
    const streamers = (Array.isArray(input?.streamers) ? input.streamers : [])
        .filter(s => STREAM_RANGES[s?.platform] && streamerName(String(s.handle || '')))
        .slice(0, 6)
        .map(s => ({ platform: s.platform, handle: streamerName(String(s.handle)), name: String(s.name || s.handle).slice(0, 60), avatar: /^https:\/\//.test(s.avatar || '') ? s.avatar : null }));
    if (!streamers.length) throw new Error('Pick at least one streamer.');
    const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(input?.daily?.time) ? input.daily.time : '09:00';
    return {
        streamers,
        range: AUTO_PICK_RANGES[input?.range] ? input.range : '24h',
        count: AUTO_PICK_COUNTS.includes(Number(input?.count)) ? Number(input.count) : 10,
        bar: Math.min(BAR_MAX, Math.max(BAR_MIN, Math.round(Number(input?.bar) || POST_IT))),
        barScale: 2,
        rules: String(input?.rules || '').trim().slice(0, 2000),
        daily: { on: input?.daily?.on === true, time },
        live: {
            on: input?.live?.on !== false,
            budget: LIVE_BUDGETS.includes(Number(input?.live?.budget)) ? Number(input.live.budget) : 30,
        },
    };
}

app.put('/api/accounts/:id/settings', express.json(), (req, res) => {
    const accounts = readAccounts();
    const account = accounts.find(a => a.id === req.params.id);
    if (!account) return res.status(404).json({ error: 'No such account.' });
    try {
        account.settings = cleanSettings(req.body);
    } catch (e) {
        return res.status(400).json({ error: e.message });
    }
    account.setupAt = account.setupAt || Date.now();
    // Saved after today's time already went by: the first daily run is tomorrow, not this second.
    if (account.settings.daily.on && clockNow() >= account.settings.daily.time) account.lastDailyRun = today();
    writeAccounts(accounts);
    res.json({ account });
});

// An account's run: its streamers' top clips, its bar, Mike with its extra rules.
function startAccountRun(account) {
    const s = account.settings;
    startAutoPick({ streamers: s.streamers, label: account.name, range: s.range, count: s.count, latestStream: true, options: { ...AUTO_PICK_DEFAULTS, account: account.id } });
}

app.post('/api/accounts/:id/run', (req, res) => {
    if (job?.status === 'running') return res.status(409).json({ error: 'A video is already being clipped. Wait for it to finish.' });
    const account = readAccounts().find(a => a.id === req.params.id);
    if (!account?.settings) return res.status(400).json({ error: 'Set this account up first.' });
    if (!PYTHON) return res.status(500).json({ error: 'Python not found, so clips cannot be listed.' });
    startAccountRun(account);
    res.json({ job });
});

// ─── THE LIVE RUN ───────────────────────────────────────────
// Clips are worth the most while the stream is still on. Every 5 minutes: is each account's
// streamer live? (free: Twitch's and Kick's own pages, no Gemini). While they are, every 15
// minutes: the 2 newest clips cut from THAT stream that haven't been checked. Views don't
// decide anything (a live clip has a handful); the viral check does. When the stream ends, one
// catch-up pass over its most viewed clips. All of it counts against the account's daily
// budget of checks. The 9 AM run is the backup for days nobody went live.
// Busy with another run: everything waits its turn.
//   .slayer-live.json  { 'twitch:kaicenat': { streamId, live, since, endedAt, lastCheck, lastPull, caughtUp } }
//   account.liveChecks { day: 'YYYY-MM-DD', used }
const LIVE_FILE = path.join(DOWNLOADS_DIR, '.slayer-live.json');
const LIVE_CHECK_MS = 5 * 60 * 1000;
const LIVE_PULL_MS = 15 * 60 * 1000;
const CATCH_UP_WITHIN_MS = 6 * 60 * 60 * 1000;
const readLive = () => { try { return JSON.parse(fs.readFileSync(LIVE_FILE, 'utf8')); } catch (_) { return {}; } };
const writeLive = (state) => fs.writeFileSync(LIVE_FILE, JSON.stringify(state, null, 2));
const liveKey = s => `${s.platform}:${s.handle.toLowerCase()}`;
const RAN = ['made', 'skipped', 'killed', 'unchecked', 'failed'];
const LIVE_PER_PULL = 2;
const CATCH_UP_CHECKS = 5;
const budgetLeft = a => a.settings.live.budget - (a.liveChecks?.day === today() ? a.liveChecks.used : 0);

async function checkWhoIsLive(accounts, state) {
    const streamers = [...new Map(accounts.flatMap(a => a.settings.streamers).map(s => [liveKey(s), s])).values()];
    for (const s of streamers) {
        const st = state[liveKey(s)] || (state[liveKey(s)] = {});
        if (Date.now() - (st.lastCheck || 0) < LIVE_CHECK_MS) continue;
        st.lastCheck = Date.now();
        const info = await streamerInfo(s.platform, s.handle).catch(() => null);
        if (!info) continue;
        if (info.live?.streamId) {
            if (st.streamId !== info.live.streamId) {
                console.log(`🔴 ${s.name} went live: ${info.live.title}`);
                Object.assign(st, { streamId: info.live.streamId, live: true, since: info.live.since || Date.now(), endedAt: null, lastPull: 0, caughtUp: false });
            } else st.live = true;
        } else if (st.live) {
            console.log(`⚫ ${s.name}'s stream ended`);
            Object.assign(st, { live: false, endedAt: Date.now() });
        }
    }
}

// The next live or catch-up pull that's due, if any: { account, streamer, st, catchUp }.
function duePull(accounts, state) {
    for (const account of accounts) {
        for (const s of account.settings.streamers) {
            const st = state[liveKey(s)];
            if (!st?.streamId || budgetLeft(account) <= 0) continue;
            if (st.live && Date.now() - (st.lastPull || 0) >= LIVE_PULL_MS) return { account, streamer: s, st, catchUp: false };
            if (!st.live && st.endedAt && !st.caughtUp && Date.now() - st.endedAt < CATCH_UP_WITHIN_MS) return { account, streamer: s, st, catchUp: true };
        }
    }
    return null;
}

function startLivePull({ account, streamer, st, catchUp }) {
    const key = liveKey(streamer);
    const state = readLive();
    Object.assign(state[key], { lastPull: Date.now(), ...(catchUp ? { caughtUp: true } : {}) });
    writeLive(state);
    const accounts = readAccounts();
    const a = accounts.find(x => x.id === account.id);
    if (a) { a.lastLiveRun = today(); writeAccounts(accounts); }
    console.log(`${catchUp ? '🧹 Catch-up' : '🔴 Live'} run for ${account.name}: ${streamer.name}`);
    startAutoPick({
        streamers: [streamer], label: account.name, range: '24h', count: 40,
        title: `${account.name} · ${streamer.name} ${catchUp ? 'just ended, catch-up' : 'is live'}`,
        // Live: the newest clips. Catch-up: by then the views mean something, so the most viewed.
        newest: !catchUp, streamIds: [st.streamId],
        limit: Math.min(catchUp ? CATCH_UP_CHECKS : LIVE_PER_PULL, budgetLeft(account)),
        options: { ...AUTO_PICK_DEFAULTS, account: account.id },
        onDone: (items) => {
            const used = items.filter(i => RAN.includes(i.status)).length;
            const all = readAccounts();
            const a = all.find(x => x.id === account.id);
            if (!a || !used) return;
            a.liveChecks = { day: today(), used: (a.liveChecks?.day === today() ? a.liveChecks.used : 0) + used };
            writeAccounts(all);
        },
    });
}

let ticking = false;

setInterval(async () => {
    if (ticking || !PYTHON) return;
    ticking = true;
    try {
        const all = readAccounts().filter(a => a.settings);
        const liveOnes = all.filter(a => a.settings.live?.on);
        const state = readLive();
        if (liveOnes.length) {
            await checkWhoIsLive(liveOnes, state);
            writeLive(state);
        }
        if (job?.status === 'running') return;
        const pull = duePull(liveOnes, state);
        if (pull) return startLivePull(pull);
        // The 9 AM backup, once a day, only if nobody went live for that account today.
        const accounts = readAccounts();
        const due = accounts.find(a => a.settings?.daily?.on && a.lastDailyRun !== today() && clockNow() >= a.settings.daily.time);
        if (!due) return;
        due.lastDailyRun = today();
        writeAccounts(accounts);
        if (due.settings.live?.on && due.lastLiveRun === today()) return console.log(`⏰ ${due.name} already ran live today: no 9 AM backup needed`);
        console.log(`⏰ Daily run for ${due.name}`);
        startAccountRun(due);
    } catch (e) {
        console.error(`Live run check: ${e.message}`);
    } finally {
        ticking = false;
    }
}, 30 * 1000);

app.delete('/api/accounts/:id', (req, res) => {
    const accounts = readAccounts();
    const next = accounts.filter(a => a.id !== req.params.id);
    if (next.length === accounts.length) return res.status(404).json({ error: 'No such account.' });
    writeAccounts(next);
    fs.rmSync(avatarFile(req.params.id), { force: true });
    res.json({ ok: true });
});

app.get('/api/accounts/:id/avatar.jpg', (req, res) => {
    const file = avatarFile(req.params.id);
    if (!/^[a-z0-9]+$/.test(req.params.id) || !fs.existsSync(file)) return res.status(404).end();
    res.set('Cache-Control', 'max-age=31536000, immutable').sendFile(file);
});

// Get the photo again: accounts added before photos were saved, or a new photo on TikTok.
app.post('/api/accounts/:id/avatar', async (req, res) => {
    const account = readAccounts().find(a => a.id === req.params.id);
    if (!account) return res.status(404).json({ error: 'No such account.' });
    const photo = await fetchTikTokPhoto(account.handle);
    if (!photo) return res.status(502).json({ error: "Couldn't get the photo from TikTok." });
    const accounts = readAccounts();
    const saved = accounts.find(a => a.id === account.id);
    if (!saved) return res.status(404).json({ error: 'No such account.' });
    saved.avatar = storeAvatar(saved.id, photo);
    writeAccounts(accounts);
    res.json({ account: saved });
});

// ─── STREAMERS ──────────────────────────────────────────────
// Clips the streamer's own community already cut, on Twitch and Kick, top viewed first.
// No keys: a channel's public page / Kick's channel endpoint for who it is, yt-dlp for
// the clip lists (the same tool that downloads them). Exact names only for now.
const STREAM_RANGES = {
    twitch: { '24h': '24hr', '7d': '7d', '30d': '30d' },
    kick: { '24h': 'day', '7d': 'week', '30d': 'month' },
};
const AUTO_PICK_RANGES = { '24h': 'last 24 hours', '7d': 'last 7 days', '30d': 'last 30 days' };
const AUTO_PICK_COUNTS = [5, 10, 20];
// How an account's runs make clips: the same defaults setup starts with.
const AUTO_PICK_DEFAULTS = { ratio: '9:16_auto', quality: 1080, clips: 1, topic: '', hype: false,
    cutCaptions: true, editorCut: true, speakerColors: true, soundTags: true, title: true, force: false };
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
const htmlText = s => s.replace(/&amp;/g, '&').replace(/&#39;|&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>');

// What people type: a name, @name, or a twitch.tv / kick.com channel link.
function streamerName(input) {
    const text = String(input || '').trim();
    const link = text.match(/(?:twitch\.tv|kick\.com)\/([A-Za-z0-9_-]{2,30})/i);
    const name = link ? link[1] : text.replace(/^@/, '');
    return /^[A-Za-z0-9_-]{2,30}$/.test(name) ? name.toLowerCase() : null;
}

// twitch.tv/<name> has the display name and profile picture in its og tags; a channel
// that doesn't exist gets the generic "Twitch" ones. null = no such channel.
async function twitchChannel(name) {
    if (!/^\w{2,25}$/.test(name)) return null;   // Twitch names have no hyphens
    const r = await fetch(`https://www.twitch.tv/${name}`, { headers: { 'User-Agent': BROWSER_UA }, signal: AbortSignal.timeout(10000) });
    const html = await r.text();
    // Twitch writes some tags property-first and some content-first (og:title flipped in Oct 2026).
    const og = prop => htmlText((html.match(new RegExp(`property=["']og:${prop}["'] content=["']([^"']*)["']`))
        || html.match(new RegExp(`content=["']([^"']*)["'] property=["']og:${prop}["']`)) || [])[1] || '');
    const title = og('title');
    if (!/ - Twitch$/.test(title)) return null;
    return { platform: 'twitch', handle: name, name: title.replace(/ - Twitch$/, ''), avatar: og('image') || null, url: `https://www.twitch.tv/${name}` };
}

// Kick's channel endpoint (the one kick.com and yt-dlp use). Followers and the verified tick
// matter: the same name on Kick is often someone else (kaicenat there has ~900 followers).
async function kickChannel(name) {
    const r = await fetch(`https://kick.com/api/v2/channels/${name}`, {
        headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' }, signal: AbortSignal.timeout(10000),
    });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`Kick said ${r.status}`);
    const c = await r.json();
    return {
        platform: 'kick', handle: c.slug || name, name: c.user?.username || c.slug || name, avatar: c.user?.profile_pic || null,
        followers: Number(c.followers_count) || 0, verified: Boolean(c.verified), url: `https://kick.com/${c.slug || name}`,
    };
}

// Suggestions while you type: Twitch's and Kick's own search, biggest channels first.
const suggestCache = new Map();
async function suggestStreamers(q) {
    const twitch = fetch('https://gql.twitch.tv/gql', {
        method: 'POST', headers: { 'Client-ID': TWITCH_WEB_CLIENT, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(6000),
        body: JSON.stringify({ query: `{ searchUsers(userQuery: ${JSON.stringify(q)}, first: 8) { edges { node { login displayName profileImageURL(width: 70) followers { totalCount } stream { id } } } } }` }),
    }).then(r => r.json()).then(d => (d?.data?.searchUsers?.edges || []).map(({ node: n }) => ({
        platform: 'twitch', handle: n.login, name: n.displayName || n.login, avatar: n.profileImageURL || null,
        followers: n.followers?.totalCount ?? 0, verified: false, live: !!n.stream, url: `https://www.twitch.tv/${n.login}`,
    })));
    const kick = fetch(`https://kick.com/api/search?searched_word=${encodeURIComponent(q)}`, {
        headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' }, signal: AbortSignal.timeout(6000),
    }).then(r => (r.ok ? r.json() : { channels: [] })).then(d => (d?.channels || []).filter(c => !c.is_banned).slice(0, 8).map(c => ({
        platform: 'kick', handle: c.slug, name: c.user?.username || c.slug, avatar: c.user?.profilePic || null,
        followers: Number(c.followers_count ?? c.followersCount) || 0, verified: !!c.verified, live: !!c.isLive, url: `https://kick.com/${c.slug}`,
    })));
    const [t, k] = await Promise.allSettled([twitch, kick]);
    return [...(t.status === 'fulfilled' ? t.value : []), ...(k.status === 'fulfilled' ? k.value : [])]
        .sort((a, b) => b.followers - a.followers).slice(0, 8);
}

app.get('/api/streamers/suggest', async (req, res) => {
    const q = String(req.query.q || '').trim().slice(0, 40);
    if (q.length < 2) return res.json({ results: [] });
    const key = q.toLowerCase();
    const hit = suggestCache.get(key);
    if (hit && Date.now() - hit.at < 60 * 1000) return res.json({ results: hit.results });
    const results = await suggestStreamers(q).catch(() => []);
    suggestCache.set(key, { at: Date.now(), results });
    if (suggestCache.size > 200) suggestCache.delete(suggestCache.keys().next().value);
    res.json({ results });
});

// Everything public about a streamer for the details card: bio, followers, live now (title,
// viewers, game) or their last stream. Twitch: its GraphQL; Kick: its channel endpoint.
async function streamerInfo(platform, handle) {
    if (platform === 'twitch') {
        const r = await fetch('https://gql.twitch.tv/gql', {
            method: 'POST', headers: { 'Client-ID': TWITCH_WEB_CLIENT, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
            body: JSON.stringify({ query: `{ user(login: ${JSON.stringify(handle)}) { login displayName description createdAt bannerImageURL profileImageURL(width: 300) followers { totalCount } roles { isPartner } stream { id title viewersCount createdAt game { name } } lastBroadcast { title startedAt game { name } } } }` }),
        });
        const u = (await r.json())?.data?.user;
        if (!u) return null;
        return {
            platform, handle: u.login, name: u.displayName, avatar: u.profileImageURL, banner: u.bannerImageURL || null,
            bio: u.description || '', followers: u.followers?.totalCount ?? null, verified: !!u.roles?.isPartner, badge: u.roles?.isPartner ? 'Partner' : null,
            joined: Date.parse(u.createdAt) || null, url: `https://www.twitch.tv/${u.login}`,
            live: u.stream ? { streamId: `twitch:${u.stream.id}`, title: u.stream.title || '', viewers: u.stream.viewersCount ?? 0, game: u.stream.game?.name || null, since: Date.parse(u.stream.createdAt) || null } : null,
            last: u.lastBroadcast?.startedAt ? { title: u.lastBroadcast.title || '', game: u.lastBroadcast.game?.name || null, at: Date.parse(u.lastBroadcast.startedAt) || null } : null,
        };
    }
    const r = await fetch(`https://kick.com/api/v2/channels/${encodeURIComponent(handle)}`, {
        headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' }, signal: AbortSignal.timeout(8000),
    });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`Kick said ${r.status}`);
    const c = await r.json();
    const ls = c.livestream;
    return {
        platform, handle: c.slug, name: c.user?.username || c.slug, avatar: c.user?.profile_pic || null, banner: c.banner_image?.url || null,
        bio: c.user?.bio || '', followers: Number(c.followers_count) || null, verified: !!c.verified, badge: c.verified ? 'Verified' : null,
        joined: null, url: `https://kick.com/${c.slug}`,
        live: ls ? { streamId: `kick:${ls.id}`, title: ls.session_title || '', viewers: ls.viewer_count ?? 0, game: ls.categories?.[0]?.name || null, since: kickTime(ls.start_time || ls.created_at) } : null,
        last: !ls && c.recent_categories?.length ? { title: '', game: c.recent_categories[0].name, at: null } : null,
    };
}

app.get('/api/streamers/:platform/:handle/info', async (req, res) => {
    const { platform } = req.params;
    const handle = streamerName(req.params.handle);
    if (!STREAM_RANGES[platform] || !handle) return res.status(400).json({ error: 'Unknown streamer.' });
    try {
        const info = await streamerInfo(platform, handle);
        if (!info) return res.status(404).json({ error: 'That channel doesn’t exist.' });
        res.json({ info });
    } catch (e) {
        res.status(502).json({ error: `Couldn't reach ${platform === 'twitch' ? 'Twitch' : 'Kick'} right now.` });
    }
});

// Who else to clip, if you clip this streamer: the people in their stream and clip titles
// ("RETURNING TO JAPAN W/ RAY", "KAI X SPEED"), picked out by Gemini, then each one checked
// against Twitch and Kick so only real channels come back. Cached for 6 hours.
const RELATED_TTL = 6 * 60 * 60 * 1000;
const relatedCache = new Map();
// name: what fans call them ("Ray"); channel: their Twitch/Kick channel name ("rayasianboy").
const RelatedSchema = z.object({ streamers: z.array(z.object({ name: z.string(), channel: z.string(), why: z.string() })) });

async function streamTitles(platform, handle) {
    const clips = await listStreamerClips(platform, handle, '30d').catch(() => []);
    let streams = [];
    if (platform === 'twitch') {
        const r = await fetch('https://gql.twitch.tv/gql', {
            method: 'POST', headers: { 'Client-ID': TWITCH_WEB_CLIENT, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
            body: JSON.stringify({ query: `{ user(login: ${JSON.stringify(handle)}) { videos(first: 40, sort: TIME, type: ARCHIVE) { edges { node { title } } } } }` }),
        }).catch(() => null);
        streams = ((await r?.json().catch(() => null))?.data?.user?.videos?.edges || []).map(e => e.node.title);
    } else {
        const live = await streamerInfo(platform, handle).catch(() => null);
        if (live?.live?.title) streams = [live.live.title];
    }
    return { streams: streams.filter(Boolean), clips: clips.slice(0, 40).map(c => c.title).filter(Boolean) };
}

// A name Gemini gave -> the real channel, or null: the biggest channel whose name matches it
// (an exact-name nobody with 0 followers loses to the real one), and never a tiny one.
const RELATED_MIN_FOLLOWERS = 10000;
async function realChannel(name, channel) {
    const norm = s => s.toLowerCase().replace(/[^a-z0-9_]/g, '');
    // Their channel name says exactly who; the nickname ("Ray") is only a fallback.
    if (norm(channel || '').length >= 2 && norm(channel) !== norm(name)) {
        const exact = await realChannel(channel);
        if (exact) return exact;
    }
    const key = norm(name);
    if (key.length < 2) return null;
    const found = await suggestStreamers(name).catch(() => []);
    const names = s => [norm(s.handle), norm(s.name)];
    // The exact name first; a name that only starts the same ("dukedennis_waitingparty") has to be
    // huge to count, or it's a fan account.
    const big = s => s.followers >= RELATED_MIN_FOLLOWERS;
    const byFollowers = (a, b) => b.followers - a.followers;
    return found.filter(s => big(s) && names(s).includes(key)).sort(byFollowers)[0]
        || found.filter(s => s.followers >= 500000 && names(s).some(n => n.startsWith(key) || key.startsWith(n))).sort(byFollowers)[0]
        || null;
}

async function relatedStreamers(platform, handle) {
    const who = await streamerInfo(platform, handle).catch(() => null);
    const { streams, clips } = await streamTitles(platform, handle);
    const { data } = await generateJSON({
        apiKey: brain.KEY, label: 'related streamers', schema: RelatedSchema, timeoutMs: 60000,
        parts: [{ text: `A TikTok clip account posts clips of the streamer ${who?.name || handle} (${platform}).
Suggest up to 8 OTHER streamers it should also clip: people who keep appearing with them on stream, collab with
them, or whose fans are the same fans. Put the ones who show up in their stream and clip titles below first.
Everyone named in their stream or clip titles who is a streamer MUST be on the list (like "W/ RAY" means Ray).
Only real streamers who stream on Twitch or Kick. name: what fans call them. channel: their exact channel name on
Twitch or Kick (the one in their link), which is often not their name. Never ${who?.name || handle} themselves.
Give at least 6 if you can.
why: a few plain words, like "on stream with him all the time" or "his Minecraft collab partner".

Their recent stream titles:
${streams.slice(0, 40).join('\n') || '(none)'}

Their top clip titles this month:
${clips.join('\n') || '(none)'}` }],
    });
    const self = handle.toLowerCase();
    const seen = new Set([`${platform}:${self}`]);
    // All the checks at once (one by one took over a minute), kept in Gemini's order.
    const channels = await Promise.all(data.streamers.slice(0, 10).map(r => realChannel(r.name, r.channel)));
    const out = [];
    channels.forEach((ch, i) => {
        if (!ch || seen.has(`${ch.platform}:${ch.handle.toLowerCase()}`) || ch.handle.toLowerCase() === self) return;
        seen.add(`${ch.platform}:${ch.handle.toLowerCase()}`);
        out.push({ ...ch, why: data.streamers[i].why.trim() });
    });
    return out;
}

app.get('/api/streamers/:platform/:handle/related', async (req, res) => {
    const { platform } = req.params;
    const handle = streamerName(req.params.handle);
    if (!STREAM_RANGES[platform] || !handle) return res.status(400).json({ error: 'Unknown streamer.' });
    const key = `${platform}:${handle}`;
    const hit = relatedCache.get(key);
    if (hit && Date.now() - hit.at < RELATED_TTL) return res.json({ results: hit.results });
    try {
        const results = await relatedStreamers(platform, handle);
        relatedCache.set(key, { at: Date.now(), results });
        res.json({ results });
    } catch (e) {
        res.status(502).json({ error: /quota|429|free requests/i.test(e.message) ? 'The AI is out of requests, so no recommendations right now.' : 'Couldn’t get recommendations right now. Try again in a minute.' });
    }
});

app.get('/api/streamers/lookup', async (req, res) => {
    const name = streamerName(req.query.name);
    if (!name) return res.status(400).json({ error: "Type a streamer's exact name, like kaicenat, or paste their Twitch or Kick link." });
    const checks = await Promise.allSettled([twitchChannel(name), kickChannel(name)]);
    const results = checks.filter(c => c.status === 'fulfilled' && c.value).map(c => c.value);
    const unreachable = ['Twitch', 'Kick'].filter((_, i) => checks[i].status === 'rejected');
    res.json({ name, results, unreachable });
});

// Top clips for one range, most viewed first. Cached for a few minutes: the lists move
// slowly and each one is a yt-dlp run.
const clipLists = new Map();
const CLIP_LIST_TTL = 5 * 60 * 1000;
function listStreamerClips(platform, handle, range) {
    const key = `${platform}/${handle}/${range}`;
    const hit = clipLists.get(key);
    if (hit && Date.now() - hit.at < CLIP_LIST_TTL) return hit.list;
    const url = platform === 'twitch'
        ? `https://www.twitch.tv/${handle}/clips?filter=clips&range=${STREAM_RANGES.twitch[range]}`
        : `https://kick.com/${handle}/clips?sort=view&range=${STREAM_RANGES.kick[range]}`;
    const list = execFileP(PYTHON, ['-m', 'yt_dlp', '--no-warnings', '--flat-playlist', '--playlist-end', '40', '--dump-json',
        '--no-js-runtimes', '--js-runtimes', 'node', url], { timeout: 60000, maxBuffer: 32 * 1024 * 1024 })
        .then(({ stdout }) => stdout.split('\n').filter(Boolean).map(line => JSON.parse(line)).map(e => ({
            id: String(e.id),
            url: e.webpage_url || e.url,
            title: String(e.title || '').trim(),
            views: Number(e.view_count) || 0,
            duration: Number(e.duration) || null,
            thumb: /^https?:/.test(e.thumbnail || '') ? e.thumbnail : null,
            createdAt: Number(e.timestamp) ? Number(e.timestamp) * 1000 : null,
        })).filter(c => /^https?:/.test(c.url)).sort((a, b) => b.views - a.views));
    clipLists.set(key, { at: Date.now(), list });
    list.catch(() => clipLists.delete(key));
    return list;
}

// Every clip of the last 24 hours, newest first, each with the stream it's from. Twitch only
// sorts by views, so its pages are walked and sorted here; Kick sorts by date itself.
async function listNewestClips(platform, handle) {
    if (platform === 'twitch') {
        const clips = [];
        let after = null;
        for (let page = 0; page < 5; page++) {
            const r = await fetch('https://gql.twitch.tv/gql', {
                method: 'POST', headers: { 'Client-ID': TWITCH_WEB_CLIENT, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10000),
                body: JSON.stringify({ query: `{ user(login: ${JSON.stringify(handle)}) { clips(first: 100${after ? `, after: ${JSON.stringify(after)}` : ''}, criteria: { period: LAST_DAY, sort: VIEWS_DESC }) { pageInfo { hasNextPage } edges { cursor node { slug title createdAt viewCount durationSeconds thumbnailURL broadcast { id } } } } } }` }),
            });
            const list = (await r.json())?.data?.user?.clips;
            if (!list) break;
            for (const { node: c } of list.edges) {
                clips.push({
                    id: c.slug, url: `https://www.twitch.tv/${handle}/clip/${c.slug}`, title: String(c.title || '').trim(), views: c.viewCount ?? 0,
                    duration: c.durationSeconds ?? null, thumb: c.thumbnailURL || null, createdAt: Date.parse(c.createdAt) || null,
                    streamId: c.broadcast?.id ? `twitch:${c.broadcast.id}` : null,
                });
            }
            after = list.edges[list.edges.length - 1]?.cursor;
            if (!list.pageInfo?.hasNextPage || !after) break;
        }
        return clips.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    }
    const r = await fetch(`https://kick.com/api/v2/channels/${encodeURIComponent(handle)}/clips?sort=date&time=day`, {
        headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' }, signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) throw new Error(`Kick said ${r.status}`);
    return ((await r.json())?.clips || []).map(c => ({
        id: c.id, url: `https://kick.com/${handle}/clips/${c.id}`, title: String(c.title || '').trim(), views: Number(c.view_count ?? c.views) || 0,
        duration: c.duration ?? null, thumb: c.thumbnail_url || null, createdAt: Date.parse(c.created_at) || null,
        streamId: c.livestream_id ? `kick:${c.livestream_id}` : null,
    }));
}

app.get('/api/streamers/:platform/:handle/clips', async (req, res) => {
    const { platform } = req.params;
    const handle = streamerName(req.params.handle);
    const range = String(req.query.range || '7d');
    if (!STREAM_RANGES[platform] || !handle || !STREAM_RANGES[platform][range]) return res.status(400).json({ error: 'Unknown streamer or range.' });
    if (!PYTHON) return res.status(500).json({ error: 'Python not found, so clips cannot be listed.' });
    try {
        res.json({ clips: await listStreamerClips(platform, handle, range) });
    } catch (e) {
        res.status(502).json({ error: `Couldn't get ${platform === 'twitch' ? 'Twitch' : 'Kick'} clips right now. Try again in a minute.` });
    }
});

// Who's working right now, on what, and how far the run is (0-1).
function crewWorking(account) {
    const working = {};
    if (job?.status === 'running' && job.crew && (job.options.account || '') === account) {
        const stage = (STAGE_ORDER.indexOf(job.stage) + 0.5) / STAGE_ORDER.length;
        const step = job.crew.who === 'boss' ? 0.95 : stage;
        const items = job.batch?.items || [];
        const done = items.filter(i => !['waiting', 'running'].includes(i.status)).length;
        const progress = items.length ? (done + (items.some(i => i.status === 'running') ? step : 0)) / items.length : step;
        working[job.crew.who] = { text: job.crew.text, progress: Math.min(1, progress) };
    }
    if (typing.has(`${account}:boss`)) working.boss = { text: 'Texting you back', progress: null };
    if (jay.busy()?.account === account) working.poster = { text: jay.busy().step, progress: null };
    return working;
}

const accountOf = req => String(req.query.account || req.body?.account || '').slice(0, 40);

app.get('/api/chats', (req, res) => {
    const crew = readCrew(DOWNLOADS_DIR);
    const account = accountOf(req);
    const typingHere = [...typing].filter(k => k.startsWith(`${account}:`)).map(k => k.slice(account.length + 1));
    res.json({ crew: crew.members, rules: crew.rules, threads: readChats(account).threads, typing: typingHere, working: crewWorking(account) });
});

const isMember = id => readCrew(DOWNLOADS_DIR).members.some(m => m.id === id);

// You text a member; he answers.
app.post('/api/chats/:id/messages', express.json(), (req, res) => {
    const text = String(req.body?.text || '').trim().slice(0, 2000);
    const { id } = req.params;
    if (!isMember(id)) return res.status(404).json({ error: 'No such crew member.' });
    if (!text) return res.status(400).json({ error: 'Empty message.' });
    const account = accountOf(req);
    if (typing.has(`${account}:${id}`)) return res.status(409).json({ error: 'Hold on, he’s still answering.' });
    addMessage(account, id, 'me', text);
    memberReply(account, id);
    res.json({ ok: true });
});

// ─── JAY: POSTING TO TIKTOK ─────────────────────────────────
// poster.js drives tiktok.com's upload page in his own Chrome; here: what he says in his chat,
// the caption a clip goes up with, and the routes for his line.

// Ryan's title, then hashtags for whose clip it is and where it streamed: "title #kaicenat #twitch #clips".
function captionFor(file) {
    const clip = readClipIndex()[file] || {};
    const src = clip.source ? readSourceIndex()[clip.source] : null;
    const streamer = String(src?.streamer || '').toLowerCase().replace(/[^a-z0-9_]/g, '');
    const site = ['twitch', 'kick'].includes(src?.platform) ? src.platform : '';
    const tags = [streamer, site, 'clips'].filter(Boolean).map(t => `#${t}`);
    return [String(clip.title || '').trim(), ...tags].filter(Boolean).join(' ');
}

const jay = createPoster({
    dir: DOWNLOADS_DIR,
    handleOf: id => readAccounts().find(a => a.id === id)?.handle || null,
    onNews: (account, what, item, reason) => {
        const title = readClipIndex()[item.file]?.title;
        const name = title ? quoted(title) : 'the clip';
        const handle = readAccounts().find(a => a.id === account)?.handle;
        if (what === 'posted') addMessage(account, 'poster', 'them', `📤 Posted ${name} to TikTok${handle ? ` (@${handle})` : ''}.`, { clip: mediaUrl(item.file) });
        else if (what === 'needs_you') addMessage(account, 'poster', 'them', `⚠️ @you, I'm stuck before posting ${name}.\n${reason}\nThen hit Try again in Settings → TikTok posting.`);
        else addMessage(account, 'poster', 'them', `❌ Couldn't post ${name}.\n${reason}`);
    },
});

const jayState = account => ({ ...jay.state(account), handle: readAccounts().find(a => a.id === account)?.handle || null });
const jaySays = fn => async (req, res) => {
    try {
        await fn(req, res);
        if (!res.headersSent) res.json(jayState(accountOf(req)));
    } catch (e) {
        res.status(400).json({ error: e.message.split('\n')[0] });
    }
};

app.get('/api/jay', (req, res) => res.json(jayState(accountOf(req))));
// Puts a clip in line (it goes up when the gap since the last post has passed).
app.post('/api/jay/queue', express.json(), jaySays((req) => {
    const file = path.basename(String(req.body?.file || ''));
    if (!/\.mp4$/i.test(file) || !fs.existsSync(path.join(DOWNLOADS_DIR, file))) throw new Error('No such clip.');
    const account = accountOf(req);
    if (!account) throw new Error('Pick a TikTok account first.');
    jay.add(account, file, captionFor(file));
}));
app.patch('/api/jay/items/:id', express.json(), jaySays((req) => jay.edit(req.params.id, String(req.body?.caption || ''))));
app.delete('/api/jay/items/:id', jaySays((req) => jay.remove(req.params.id)));
app.post('/api/jay/items/:id/retry', jaySays((req) => jay.retry(req.params.id)));
app.put('/api/jay/settings', express.json(), jaySays((req) => jay.setSettings(accountOf(req), req.body || {})));
// His Chrome in front of you (to sign in or clear a check), then "I'm signed in" checks it.
app.post('/api/jay/show', jaySays((req) => jay.show(accountOf(req))));
app.post('/api/jay/check', jaySays(async (req) => {
    const account = accountOf(req);
    jay.unblock(account);
    await jay.check(account);
}));
// The next clip in line, now (skips the wait, still one at a time).
app.post('/api/jay/post-now', jaySays((req) => {
    const account = accountOf(req);
    jay.unblock(account);
    if (jay.busy()) throw new Error('Jay is already posting one.');
    jay.postNext(account).catch(e => console.error(`Jay: ${e.message}`));
}));

// ─── DESKS ──────────────────────────────────────────────────
// What a member is doing, as pictures, for the big box in his chat (web/src/Desk.tsx):
//   editor  a frame from each step (raw, cut, framed, rendered), and autoframe's face boxes live
//   writer  each title card he made     boss  the clip he's watching and his notes on it
//   scout   the clip he grabbed and its score, and an auto-pick's whole list
//   poster  his Chrome, live (only while it's open on this account)
// Pictures from another account's run aren't shown here.
function deskData(role) {
    try { return JSON.parse(fs.readFileSync(path.join(LIVE_DIR, `${role}.json`), 'utf8')); } catch (_) { return null; }
}
const liveUrl = f => `/api/live/${encodeURIComponent(f)}`;

function deskOf(account, id) {
    const crew = readCrew(DOWNLOADS_DIR);
    const role = crew.members.find(m => m.id === id)?.role;
    let owner = null;
    try { owner = fs.readFileSync(LIVE_OWNER, 'utf8'); } catch (_) { }
    const working = crewWorking(account)[id] || null;
    const data = owner === account ? deskData(role) : null;
    const desk = {
        role, working, label: data?.label || null, at: data?.at || null,
        steps: (data?.steps || []).filter(st => fs.existsSync(path.join(LIVE_DIR, st.img))).map(st => ({ label: st.label, url: liveUrl(st.img), at: st.at })),
    };
    if (role === 'editor' && data && working) {
        // autoframe.py's look while it works, when it's newer than his last step.
        try {
            const at = fs.statSync(path.join(LIVE_DIR, 'editor-live.jpg')).mtimeMs;
            if (at > (desk.steps.at(-1)?.at || 0) && at > data.at - 1000) {
                desk.live = { url: `${liveUrl('editor-live.jpg')}?t=${Math.round(at)}`, label: fs.readFileSync(path.join(LIVE_DIR, 'editor-live.txt'), 'utf8') };
            }
        } catch (_) { }
    }
    if (role === 'writer') Object.assign(desk, { title: data?.title || null, history: data?.history || [] });
    if (role === 'scout') {
        const batch = job?.batch && (job.options.account || '') === account ? job.batch : null;
        Object.assign(desk, {
            title: data?.title || null, score: data?.score ?? null, verdict: data?.verdict || null,
            batch: batch && batch.items.map(i => ({ title: i.title, thumb: i.thumb, views: i.views, status: i.status, score: i.score ?? null, streamer: i.streamer || null })),
        });
    }
    if (role === 'boss') {
        let video = data?.video && fs.existsSync(path.join(DOWNLOADS_DIR, data.video)) ? data.video : null;
        let { notes = [], outcome = null, verdict = null } = data || {};
        if (!video) {
            // Nothing from a run here: the last clip he judged on this account.
            const [file, c] = Object.entries(readClipIndex())
                .filter(([f, x]) => x.account === account && x.boss && fs.existsSync(path.join(DOWNLOADS_DIR, f)))
                .sort(([a], [b]) => b.localeCompare(a))[0] || [];
            if (file) {
                desk.label = desk.label || 'Last clip he judged';
                video = file;
                outcome = c.boss.status;
                verdict = c.boss.note;
                notes = [];
            }
        }
        const title = video ? readClipIndex()[video]?.title || null : null;
        Object.assign(desk, { video: video && mediaUrl(video), clipTitle: title, notes, outcome, verdict });
    }
    if (role === 'poster') {
        const st = jay.state(account);
        Object.assign(desk, {
            label: st.busy?.step || (st.blocked ? 'Stuck' : null), screen: jay.chromeOpen(account), blocked: st.blocked, who: st.who,
            next: st.items.filter(i => i.status === 'queued').slice(0, 4).map(i => ({ caption: i.caption, thumb: `/api/clips/${encodeURIComponent(i.file)}/thumb.jpg` })),
            last: st.items.find(i => i.status === 'posted') || null,
        });
    }
    return desk;
}

app.get('/api/desk/:id', (req, res) => {
    if (!isMember(req.params.id)) return res.status(404).json({ error: 'No such crew member.' });
    res.json(deskOf(accountOf(req), req.params.id));
});
app.get('/api/live/:file', (req, res) => {
    const file = path.basename(req.params.file);
    if (!/^[\w.-]+\.(jpg|png)$/.test(file) || !fs.existsSync(path.join(LIVE_DIR, file))) return res.status(404).end();
    res.set('Cache-Control', 'no-store').sendFile(path.join(LIVE_DIR, file));
});
// Jay's Chrome as it looks right now (never opens it: "Show his screen" does).
app.get('/api/jay/screen.jpg', async (req, res) => {
    const img = await jay.screen(accountOf(req));
    if (!img) return res.status(404).end();
    res.type('jpeg').set('Cache-Control', 'no-store').send(img);
});
app.post('/api/jay/wake', jaySays((req) => jay.wake(accountOf(req))));


// Clears one member's chat for this account (clips and the library stay; he forgets what was said).
app.delete('/api/chats/:id', (req, res) => {
    const account = accountOf(req);
    const { id } = req.params;
    if (typing.has(`${account}:${id}`)) return res.status(409).json({ error: 'Hold on, he’s still answering.' });
    const { threads } = readChats(account);
    writeChats(account, { threads: { ...threads, [id]: { messages: [], read: 0 } } });
    res.json({ ok: true });
});

app.post('/api/chats/:id/read', (req, res) => {
    const account = accountOf(req);
    const { threads } = readChats(account);
    const t = threads[req.params.id];
    if (t) writeChats(account, { threads: { ...threads, [req.params.id]: { ...t, read: t.messages.length } } });
    res.json({ ok: true });
});

// A crew member's name, or the boss's rules (his custom instructions).
app.put('/api/crew/:id', express.json(), (req, res) => {
    const { name, bear, rules } = req.body || {};
    const crew = saveCrew(DOWNLOADS_DIR, { id: req.params.id, name, bear, rules: req.params.id === 'boss' ? rules : undefined });
    res.json({ crew: crew.members, rules: crew.rules });
});

app.post('/api/autopick', express.json(), (req, res) => {
    if (job?.status === 'running') return res.status(409).json({ error: 'A video is already being clipped. Wait for it to finish.' });
    const { platform, range } = req.body || {};
    const handle = streamerName(String(req.body?.handle || ''));
    const count = Number(req.body?.count);
    if (!STREAM_RANGES[platform] || !handle || !AUTO_PICK_RANGES[range] || !AUTO_PICK_COUNTS.includes(count)) {
        return res.status(400).json({ error: 'Unknown streamer, range or count.' });
    }
    if (!PYTHON) return res.status(500).json({ error: 'Python not found, so clips cannot be listed.' });
    const name = String(req.body?.name || handle).slice(0, 60);
    startAutoPick({ streamers: [{ platform, handle, name }], label: name, range, count, latestStream: true, hot: req.body?.pick === 'hot', options: parseOptions(req.body || {}) });
    res.json({ job });
});

app.get('/api/clips', (req, res) => {
    const last = publicResult(readResult());
    rememberClips(last); // picks up a run that finished before the index existed
    const index = readClipIndex();
    const byFile = new Map((last?.clips || []).map(c => [c.file, c]));
    // Only the picked account's library.
    const account = accountOf(req);
    const files = fs.readdirSync(DOWNLOADS_DIR)
        .filter(f => f.toLowerCase().endsWith('.mp4') && (index[f]?.account || '') === account)
        .map(f => {
            const stat = fs.statSync(path.join(DOWNLOADS_DIR, f));
            return {
                file: f, url: mediaUrl(f), thumb: thumbUrl(f, stat.mtimeMs), size: stat.size, createdAt: stat.mtimeMs,
                ...(index[f] || {}), ...(byFile.get(f) || {}),
            };
        })
        .sort((a, b) => b.createdAt - a.createdAt);
    const sources = Object.fromEntries(Object.values(readSourceIndex()).map(s => [s.id, {
        id: s.id, platform: s.platform, url: s.url, title: s.title, channel: s.channel,
        streamer: s.streamer || streamerOf(s.url), clippedAt: s.clippedAt || null,
        streamId: s.streamId || null, streamTitle: s.streamTitle || null, avatar: s.avatar || null,
        thumb: s.thumb ? `/api/sources/${s.id}/thumb.jpg` : null,
    }]));
    const posts = jay.files(account);
    for (const c of files) if (posts[c.file]) c.post = posts[c.file];
    res.json({ clips: files, sources, lastRun: last, outputDir: DOWNLOADS_DIR });
});

app.get('/api/sources/:id/thumb.jpg', (req, res) => {
    const thumb = readSourceIndex()[req.params.id]?.thumb;
    if (!thumb) return res.status(404).end();
    res.set('Cache-Control', 'max-age=86400').sendFile(path.join(SOURCE_THUMB_DIR, path.basename(thumb)));
});

app.get('/api/clips/:file/thumb.jpg', async (req, res) => {
    const file = req.params.file;
    const src = path.join(DOWNLOADS_DIR, file);
    if (file !== path.basename(file) || !/\.mp4$/i.test(file) || !fs.existsSync(src)) return res.status(404).end();
    const out = path.join(THUMB_DIR, `${file}.${Math.round(fs.statSync(src).mtimeMs)}.jpg`);
    let pending = thumbJobs.get(out);
    if (!pending) {
        pending = makeThumb(src, out).finally(() => thumbJobs.delete(out));
        thumbJobs.set(out, pending);
    }
    try {
        await pending;
        res.set('Cache-Control', 'max-age=31536000, immutable').sendFile(out);
    } catch (e) {
        console.error(`thumb failed for ${file}: ${e.message}`);
        res.status(500).end();
    }
});

app.use('/media', express.static(DOWNLOADS_DIR));

if (fs.existsSync(WEB_DIST)) {
    app.use(express.static(WEB_DIST));
    app.get(/^(?!\/api|\/media).*/, (req, res) => res.sendFile(path.join(WEB_DIST, 'index.html')));
}

app.listen(PORT, () => {
    console.log(`Slayer web app on http://localhost:${PORT}`);
    console.log(`   Python: ${PYTHON || 'not found'}  |  Clips: ${DOWNLOADS_DIR}`);
    try { moveToAccounts(); } catch (e) { console.error(`Couldn't give old chats and clips an account: ${e.message}`); }
    if (PYTHON) backfillSources().catch((e) => console.error(`Source backfill stopped: ${e.message}`));
});
